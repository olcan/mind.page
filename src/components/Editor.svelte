<script context="module" lang="ts">
  // the textarea state of an editor destroyed mid-edit, by id_suffix, for the editor created in its place
  // (resume, below): the page renders its items per column (index.svelte: a keyed each over the items inside
  // a block per column), and a keyed each cannot move a component between two blocks, so a layout that moves
  // an item to another column destroys its Item and Editor in one block and creates them in the other, the
  // new textarea seeded from the SAVED text prop while the draft lived on in editorText, bound to the item
  // model (the owner, 2026-10-13: unsaved edits reverted at a layout, recoverable by the close button's
  // Cancel, which assigns the draft back to item.text); an item hidden past the shown count and shown again
  // is the same. the entry is written at every destroy (an edit's end too) and removed by the next mount of
  // the id: consumed by the editor that resumes it, dropped by one that does not (the next session's: the
  // Item asks for the resume only until the session it was created in ends, so an edit's end leaves nothing
  // for the next edit; the MindBox never asks). it
  // holds the exact value (not editorText: a url typed since the last augmentation is off by its ZWSPs
  // there), the selection with its direction, and the editor's own `focused` at the destroy: true on a
  // browser that fires no blur for a removal (and on Chromium while the page has no system focus, where it
  // dispatches none), false on Chromium, whose removal blur ran before the teardown (svelte removes the DOM
  // before it destroys the effects), settled true a microtask later by the blur handler once the removal
  // shows (Chromium blurs a removed textarea while it is still connected, so the handler cannot tell a
  // removal from a click elsewhere before that). the entry also holds the model's draft (editorText, bound
  // to the item) as a second check: a mount resumes the entry only when its own editorText equals the
  // entry's with the ZWSPs removed (the same model field at a remount, read in one flush: the entry a
  // remount meets is the one the Item destroyed in the same flush wrote, so the check refuses nothing in
  // the reachable paths). it tells no session's end from a remount: the binding reads the draft live at
  // the destroy, so a discard's entry carries the saved text the next session starts with, its value the
  // discarded draft (review 1), which is why the Item withdraws the resume at the session's end
  type EditorState = {
    value: string
    selectionStart: number
    selectionEnd: number
    selectionDirection: 'forward' | 'backward' | 'none'
    focused: boolean
    editorText: string
  }
  const editorStates = new Map<string, EditorState>()
</script>

<script lang="ts">
  export let id_suffix = 'editor'
  export let text = ''
  export let editorText = ''
  export let focused = false
  export let editable = true
  export let showButtons = false
  export let touchButtons = false
  export let cancelOnDelete = false
  export let createOnAnyModifiers = false
  export let clearOnShiftBackspace = false
  export let allowCommandCtrlBracket = false
  export let propagateArrowUpDownAtEdges = false
  // we standardize initial position as 0; can be value.length (e.g. on android)
  // 0 works better for longer items since top of item provides much better context
  export let selectionStart = 0
  export let selectionEnd = 0
  export let onFocused = (focused: boolean) => {}
  export let onEditorKeyDown = (e: KeyboardEvent) => {}
  export let onEdited = text => {}
  export let onEscape = e => true // false means handled/ignore
  export let onPastedImage = (url: string, file: File, size_handler = null) => {}
  export let onDone = (text: string, e: any, cancelled: boolean = false, run: boolean = false) => {}
  export let onRun = () => {}
  export let onSave = () => {}
  export let onPrev = () => {}
  export let onNext = () => {}
  // Cmd/Ctrl+arrows ask the page to scroll to the top first when it is scrolled away from it (the MindBox);
  // true means it did and the key is done. Item editors keep their edge jumps wherever the page is
  export let onScrollTop = () => false
  // created in the place of an editor destroyed mid-edit (an Item created while editing passes it): resume
  // its textarea's state from editorStates (see the module script above)
  export let resume = false
  // MindBox keeps `syncText = true` so external writes to `text` (tag clicks, select, history
  // restore) update textarea.value. Item editors pass `syncText = false` so a remote update to
  // `item.text` never overwrites unsaved typing, a merged draft, the caret, or an active IME
  // composition on Svelte's next flush
  export let syncText = true
  export let onCompositionChange = (composing: boolean, value?: string) => {}

  const _ = globalThis['_'] // imported in client.ts

  // import he from "he";
  import {
    highlight,
    urlRegExp,
    replaceTags,
    parseTags,
    numberWithCommas,
    skipEscaped,
    blockRegExp,
    exclusionRegExp,
    skipExclusions,
  } from '../util.js'
  import { insertZWSP, removeZWSP, zwspOffset } from '../zwsp'
  import { eventKey } from '../event_key'
  import { collectLinkDefs, highlightLinks } from '../editor_links'
  import { inertCandidateSpan, scanInert } from '../inert'
  import { isRecentDownKey, isRecentPageDownKey, isRecentPageUpKey, isRecentUpKey } from '../recent_descendant'
  import { createMindboxButtonTouchController } from '../mindbox_button_touch'

  const placeholder = ' '
  let spellcheck = false
  // enable spellcheck iff item contains no blocks (```), macros(<<>>),or #_nospell OR contains #_spell
  $: spellcheck =
    (!text.match(/(?:^|\n)\s*```\S*(?:$|\n)/) /* no blocks */ &&
      !text.match(/(?:^|[^\\])<<.*?>>/) /* no macros */ &&
      !text.match(/(?:^|\s|\()#_nospell\b/)) ||
    !!text.match(/(?:^|\s|\()#_spell\b/)

  let editor: HTMLDivElement
  let backdrop: HTMLDivElement
  let highlights: HTMLDivElement
  let textarea: HTMLTextAreaElement

  // set of languages w/ particular comment begin syntax
  const languages_by_comment_begin = begins => {
    begins = [begins].flat().map(String)
    return new Set(
      window['hljs']
        .listLanguages()
        .map(
          lang => (
            (lang = window['hljs'].getLanguage(lang)),
            lang.contains.find(
              c =>
                (c.scope == 'comment' && begins.includes(String(c.begin))) ||
                // note variants may or may not have been flattened out based on language highlighting on page
                c.variants?.find(c => c.scope == 'comment' && begins.includes(String(c.begin)))
            )
              ? [...lang.name.split(/[\s,]+/), ...(lang.aliases ?? [])]
              : []
          )
        )
        .flat()
        .map(s => s.toLowerCase())
    )
  }

  // languages that support // comments (e.g. javascript)
  const double_slash_comment_languages = languages_by_comment_begin('//')
  // languages that support # comments (e.g. python)
  const hash_comment_languages = languages_by_comment_begin('#')
  // aliases for markdown, to be treated as (embedded) html for comment syntax
  const markdown_aliases = new Set(['markdown', ...window['hljs'].getLanguage('markdown').aliases])
  // languages that support html-like <!-- comments -->
  const html_comment_languages = new Set([...languages_by_comment_begin('/\x3C!--/'), ...markdown_aliases])
  // languages that support mathematica-like (* comments *)
  const mathematica_comment_languages = languages_by_comment_begin(/\(\*/)
  // languages that support c-like /* comments */
  const c_comment_languages = languages_by_comment_begin('/\\*')
  // languages that support % comments (e.g. tex)
  const percent_comment_languages = languages_by_comment_begin('%')
  // languages that support -- comments (e.g. sql)
  const double_dash_comment_languages = languages_by_comment_begin(['--', /--/])

  // NOTE: Highlighting functions are only applied outside of blocks, and only in the order defined here. Ordering matters and conflicts (esp. of misinterpreted delimiters) must be avoided carefully. Tags are matched using a specialized regex that only matches a pre-determined set returned by parseTags that excludes blocks, tags, math, etc. Also we generally can not highlight across lines due to line-by-line parsing of markdown.
  function highlightTags(text, tags) {
    if (tags.length == 0) return text
    const regexTags = tags.map(_.escapeRegExp).sort((a, b) => b.length - a.length)
    const tagRegex = `(^|\\s|\\()(${regexTags.join('|')})`
    // NOTE: this replacement IGNORES the careful exclusions performed by parseTags (see util.js) other than blocks (e.g. will highlight tags inside html tags that also occur outside of html tags). We fix this below by undoing the replacement in highlightOther.
    return replaceTags(text, tagRegex, (m, pfx, tag) => pfx + `<mark>${tag}</mark>`, true /* use escaped exclusions */)
  }
  function highlightOther(text) {
    // NOTE: lack of negative lookbehind means we have to match the previous character, which means we require at least one character between an ending delimiter and the start of a new delimiter, e.g. <br><br> or <center></center> would not highlight the second tag; as a workaround, we do not match "><", so adjacent tags are highlighted together
    // NOTE: to prevent any nested highlights, we use a single regex w/ alternatives where each alternative contains exactly one capture group (content) that can be used to detect which alternative matched
    // NOTE: we match comments and macros separately later as they can be used as section delimiters
    // NOTE: this can match either a single html tag, e.g. <p> or a full range of open/close tags and this turns out to be fine since the whole range can highlighted as html either way
    const macro = /&lt;&lt;(.*?)&gt;&gt;/g
    const comment = /&lt;!--(.*?)--&gt;(?:(?!&gt;)|$)/g
    const html = /&lt;((?=[/\w]).*?(?:[/\w]|&#39;|&quot;))&gt;(?:(?!&gt;)|$)/g
    const math1 = /\$\$`(.*?)`\$\$/g
    const math2 = /\$`(.*?)`\$/g
    const code1 = /``(.*?)``/g
    const code2 = /`(.*?)`/g
    const combine = (...regexes) => regexes.map(r => r.source).join('|')
    return text.replace(
      new RegExp(combine(macro, comment, html, math1, math2, code1, code2), 'g'),
      skipEscaped((m, macro, comment, html, math1, math2, code1, code2) => {
        m = m.replace(/<mark>(.*?)<\/mark>/g, '$1') // undo any tag highlights
        // note we leave section-delimiting comments/macros untouched for highlightMacrosAndComments
        // see below for section-delimiter patterns
        // if (macro != undefined || comment != undefined) return m
        if (macro != undefined)
          if (/^ *_?(?:assistant|model|agent|system|user)(?: *\([^\n]*\))? *$/.test(macro)) return m
          else
            return (
              '<span class="macro"><span class="macro-delimiter">&lt;&lt;</span>' +
              highlight(_.unescape(macro), 'js') +
              '<span class="macro-delimiter">&gt;&gt;</span></span>'
            )
        if (comment != undefined)
          if (/^ *\/?(?:removed|hidden) *$/.test(comment)) return m
          else return highlight(_.unescape(m), 'html')
        if (html != undefined) return highlight(_.unescape(m), 'html')
        if (math1 != undefined || math2 != undefined)
          return `<span class="math">` + highlight(_.unescape(m), 'latex') + `</span>`
        if (code1 != undefined) return `<span class="code">\`\`${code1}\`\`</span>`
        if (code2 != undefined) return `<span class="code">\`${code2}\`</span>`
      })
    )
  }
  function highlightSectionDelimiters(text) {
    const comment = /&lt;!--( *\/?(?:removed|hidden) *)--&gt;(?:(?!&gt;)|$)/g
    const macro = /&lt;&lt;( *_?(?:assistant|model|agent|system|user)(?: *\([^\n]*\))? *)&gt;&gt;/g
    const combine = (...regexes) => regexes.map(r => r.source).join('|')
    return text.replace(
      new RegExp(combine(macro, comment), 'g'),
      skipEscaped((m, macro, comment) => {
        m = m.replace(/<mark>(.*?)<\/mark>/g, '$1') // undo any tag highlights
        // note we highlight as regular macro or comment for now
        if (macro != undefined)
          return (
            '<span class="macro"><span class="macro-delimiter">&lt;&lt;</span>' +
            highlight(_.unescape(macro), 'js') +
            '<span class="macro-delimiter">&gt;&gt;</span></span>'
          )
        if (comment != undefined) return highlight(_.unescape(m), 'html')
      })
    )
  }
  function highlightTitles(text) {
    return text.replace(/^(\s{0,3}#{1,6}\s+)(.+)$/, (_, pfx, title) => pfx + `<span class="title">${title}</span>`)
  }

  function getMatchingDelimiter(char) {
    switch (char) {
      case '(':
        return ')'
      case ')':
        return '('
      case '[':
        return ']'
      case ']':
        return '['
      case '{':
        return '}'
      case '}':
        return '{'
      default:
        throw new Error(`unknown delimiter: ${char}`)
    }
  }

  function findMatchingOpenDelimiter(text, pos) {
    let close = text[pos]
    let open = getMatchingDelimiter(close)
    let closed = 1
    while (closed > 0 && pos >= 0) {
      pos--
      if (text[pos] == open) closed--
      else if (text[pos] == close) closed++
    }
    return pos
  }

  function findMatchingCloseDelimiter(text, pos) {
    let open = text[pos]
    let close = getMatchingDelimiter(open)
    let opened = 1
    while (opened > 0 && pos < text.length) {
      pos++
      if (text[pos] == close) opened--
      else if (text[pos] == open) opened++
    }
    return pos
  }

  function updateTextDivs() {
    // the editor decoration scan (reviews 177-180) runs over the EXACT textarea value
    // -- the ZWSP-augmented editing domain -- so candidate markers align with this
    // input, never with raw item offsets. TWO coordinate domains, kept apart (180 §2):
    // the GRAMMAR view feeds the highlight transforms below (claimed bytes never meet
    // them; marker lines are emitted structurally as classed source spans in the line
    // loop, since post-hoc replacement over highlighted html cannot survive
    // highlight.js tokenization); RAW text feeds every caret/delimiter computation,
    // matching the reconstructed backdrop's textContent. an empty textarea shows the
    // placeholder in both domains (nothing is scanned).
    const inertScan = scanInert(textarea.value)
    const rawText = textarea.value || placeholder
    const markerSpans = new Map(inertScan.candidates.map(c => [c.marker, inertCandidateSpan(c)]))
    let text = textarea.value ? inertScan.grammarText : placeholder
    const linkDefs = collectLinkDefs(text)
    let insideBlock = false
    let language = ''
    let code = ''
    let html = ''
    const tags = parseTags(_.unescape(text)).raw
    text.split('\n').map(line => {
      // a candidate marker line becomes its classed source span DIRECTLY (180 §1.2):
      // inside an open block the accumulated code is flushed through the highlighter
      // first (the block visually continues after the region), so highlight.js never
      // sees the marker; the span's numeric-entity content is immune to the later
      // section/delimiter regex passes
      if (markerSpans.has(line)) {
        // emit the BARE marker (the collision-free marker carries no backticks and no
        // `&lt;`, so it survives every later block-delimiter and section regex pass
        // untouched; the classed source span is substituted AFTER those passes -- 180
        // §1.2). If the candidate sits INSIDE an open code block, flush the code
        // accumulated so far as a highlighted block but KEEP insideBlock/language so the
        // block CONTINUES after the region (181 §2): highlight.js never sees the marker,
        // and code before and after it stays highlighted in the block's language.
        if (insideBlock) {
          html += '<div class="block">' + highlight(code, language.replace(/^_+/, '')) + '</div>'
          code = ''
        }
        html += line + '\n'
        return
      }
      // note marked seems to allow anything after block delimiter, so we do the same
      if (!insideBlock && line.match(/^\s*```/)) {
        insideBlock = true
        language = line.match(/^\s*```(\S*)(?:_removed|_hidden|_tmp)?/).pop()
        // if language spec contains colon separators, take last part without a period
        if (language.includes(':')) language = _.findLast(language.split(':'), s => !s.includes('.')) ?? ''
        code = ''
        html += _.escape(line) + '\n' // leave block delimiter line as is (but ensure html-escaping of line)
      } else if (insideBlock && line.match(/^\s*```/)) {
        html += '<div class="block">'
        // drop any underscore (_+) prefix (treated as editor-only highlighting)
        language = language.replace(/^_+/, '')
        html += highlight(code, language)
        html += '</div>\n'
        insideBlock = false
        html += _.escape(line) + '\n' // leave block delimiter line as is (but ensure html-escaping of line)
      } else if (insideBlock) {
        code += line + '\n'
      } else {
        if (line.match(/^     *[^-*+ ]/)) html += _.escape(line) + '\n'
        else
          html += highlightLinks(highlightTitles(highlightOther(highlightTags(_.escape(line), tags))), linkDefs) + '\n'
      }
    })
    // append unclosed block as regular markdown
    if (insideBlock) html += highlightLinks(highlightTitles(highlightOther(highlightTags(_.escape(code), tags))))

    // apply special sections and delimiter highlights (delayed from highlightOther)
    // we have to apply exclusions for blocks to prevent messing with blocks (just like the loop above)
    // we also have to consider that closing div tags (from section delimiters) need to be treated as a line break
    const exclusions = [
      '(?:^|\\n) *```.*?\\n *```', // multi-line block
      '(?:^|\\n)     *[^-*+ ][^\\n]*(?:$|\\n)', // 4-space indented block
    ]
    // note section delimiter divs must consume a line break on both sides for the div (w/ block display) to align with the editor text, but that prevents repeat matches, so as a workaround we repeat replacements until nothing changes
    let prev_html
    do {
      prev_html = html
      html = html.replace(
        exclusionRegExp(exclusions, /(^|\n|<\/div>)( *&lt;!-- *hidden *--&gt;.+?&lt;!-- *\/hidden *--&gt;) *\n/gs),
        skipExclusions((m, pfx, body) => `${pfx}<div class="section hidden">${highlightSectionDelimiters(body)}</div>`)
      )
      html = html.replace(
        exclusionRegExp(exclusions, /(^|\n|<\/div>)( *&lt;!-- *removed *--&gt;.+?&lt;!-- *\/removed *--&gt;) *\n/gs),
        skipExclusions((m, pfx, body) => `${pfx}<div class="section removed">${highlightSectionDelimiters(body)}</div>`)
      )
    } while (html != prev_html)
    // highlight "agent" sections
    html = html.replace(
      exclusionRegExp(
        exclusions,
        /(^|\n|<\/div>)( *&lt;&lt; *_?(?:assistant|model|agent)(?: *\([^\n]*\))? *&gt;&gt;.+?\n?)( *&lt;&lt; *(?:system|user)(?: *\([^\n]*\))? *&gt;&gt;|$)/gs
      ),
      skipExclusions(
        (m, pfx, body, sfx) =>
          `${pfx}<div class="section agent">${highlightSectionDelimiters(body)}</div>${highlightSectionDelimiters(sfx)}`
      )
    )
    // highlight delimiter macros not used as "agent" section delimiters
    html = html.replace(
      exclusionRegExp(exclusions, /(^|\n|<\/div>)( *&lt;&lt; *_?(?:system|user)(?: *\([^\n]*\))? *&gt;&gt;)/gs),
      skipExclusions((m, pfx, body) => `${pfx}${highlightSectionDelimiters(body)}`)
    )

    // highlight block delimiters
    html = html.replace(
      /(^|\n|<\/div>)( *```[^\n]*)(.*?)(\n *```)/gs,
      (m, pfx, open, block, close) =>
        // note the \n before the closing delimiter was added after block div, so we drop it here
        `${pfx}<span class="block-delimiter">${open}</span>${block}<span class="block-delimiter">${close.substring(1)}</span>`
    )
    // substitute each surviving bare marker with its classed source span, now that the
    // block-delimiter and section passes are done (180 §1.2)
    for (const [marker, span] of markerSpans) html = html.split(marker).join(span)
    highlights.innerHTML = html
    shownValue = textarea.value
    shownEnds = [textarea.selectionStart, textarea.selectionEnd]

    // linkify urls & tags in comments (regexes from util.js)
    // we allow semi-colon in tail of url to avoid breaking html entities (which are ok for display in editor)
    // the last character excludes " like the default class does (never part of a url; the body class stops before one)
    // `escaped` is the rule for html-escaped text: an `&` matches only as a complete entity, so a
    // closing `&quot;` ends the url instead of riding into it letters-and-`;` first
    const link_urls = text =>
      text.replace(urlRegExp({ suffix: /[^\s)<>:,."]/, escaped: true }), (m, pfx, url) => `${pfx}<a>${url}</a>`)
    const link_tags = text => text.replace(/(^|\s|\()(#[^#\s<>&,.;:!"'`(){}\[\]]+)/g, '$1<a>$2</a>')
    highlights.querySelectorAll('.hljs-comment').forEach(comments => {
      comments.innerHTML = link_tags(link_urls(comments.innerHTML))
    })

    // determine matched/unmatched delimiter highlights based on caret position
    // we handle the most common delimiters used for extended blocks of code that would not be highlighted otherwise
    // we intentionally exclude <> (used for tags, comparisons, etc) and string quotes (already highlighted)
    // also watch out for ligatures (e.g. << or >> or [||]) that will change color _together_
    const matched_positions = []
    const unmatched_positions = []
    const clean_text = cleanTextForDelimiterMatching(rawText)
    if (textarea.selectionStart == textarea.selectionEnd && ')]}'.includes(clean_text[textarea.selectionStart])) {
      let matchpos = findMatchingOpenDelimiter(clean_text, textarea.selectionStart)
      if (matchpos >= 0) matched_positions.push(matchpos, textarea.selectionStart)
      else unmatched_positions.push(textarea.selectionStart)
    } else if (
      textarea.selectionStart == textarea.selectionEnd &&
      '([{'.includes(clean_text[textarea.selectionStart - 1])
    ) {
      let matchpos = findMatchingCloseDelimiter(clean_text, textarea.selectionStart - 1)
      if (matchpos < rawText.length) matched_positions.push(textarea.selectionStart - 1, matchpos)
      else unmatched_positions.push(textarea.selectionStart - 1)
    }

    highlightPositions(matched_positions, 'matched')
    highlightPositions(unmatched_positions, 'unmatched')

    syncHeight()
    if (ownCaretEl) scheduleOwnCaret()
  }
  // the textarea is as tall as the backdrop that shows its text (written only where it differs)
  function syncHeight() {
    const height = backdrop.scrollHeight + 'px'
    if (textarea.style.height != height) textarea.style.height = height
  }

  function cleanTextForDelimiterMatching(text) {
    // replace all escaped characters w/ spaces
    text = text.replace(/\\./g, m => ' '.repeat(m.length))
    // replace hljs-string and hljs-regexp spans w/ spaces
    const walker = document.createTreeWalker(highlights, NodeFilter.SHOW_TEXT)
    let node
    let offset = 0
    while ((node = walker.nextNode())) {
      if (['hljs-string', 'hljs-regexp'].includes(node.parentElement.className))
        text = text.slice(0, offset) + ' '.repeat(node.length) + text.slice(offset + node.length)
      offset += node.length
    }
    return text
  }

  function highlightPositions(pos, type) {
    const walker = document.createTreeWalker(highlights, NodeFilter.SHOW_TEXT)
    let node
    let offset = 0
    while (pos.length && (node = walker.nextNode())) {
      while (pos[0] >= offset && pos[0] < offset + node.length) {
        const range = document.createRange()
        range.setStart(node, pos[0] - offset)
        range.setEnd(node, pos[0] - offset + 1)
        const span = document.createElement('span')
        span.className = 'highlight ' + type
        range.surroundContents(span)
        pos.shift()
      }
      offset += node.length
    }
  }

  export function setSelection(start: number, end: number) {
    const wasFocused = document.activeElement.isSameNode(textarea)
    textarea.selectionStart = Math.max(start, 0)
    textarea.selectionEnd = Math.min(end, textarea.value.length)
    // on Safari, setting the selection can auto-focus so we have to blur
    if (!wasFocused) textarea.blur()
    else syncOwnCaretSelection(textarea.selectionStart, textarea.selectionEnd, false)
  }

  export function insertImages(create: boolean = false) {
    window['_modal']({
      content:
        window['_user'].uid == 'anonymous'
          ? 'Select images to insert. Since you are not signed in, images **will not be uploaded** and will be discarded when you close the page. Once you sign in, all uploads will be encrypted with your secret phrase, viewable **only by you, on your devices.**'
          : 'Select images to upload for insertion. Uploads are encrypted with your secret phrase, viewable **only by you, on your devices.**',
      images: true,
      confirm: 'Insert Images',
      cancel: 'Cancel',
      background: 'cancel',
      onCancel: () => {
        textarea.focus()
      },
      onConfirm: images => {
        // NOTE: devicePixelRatio is fixed in Safari but varies in Chrome based on page zoom level, which is not possible to detect reliably (e.g. the ratio outerWidth/innerWidth works only when console is not open)
        const zoom = Math.round(1000 / devicePixelRatio) / 1000
        const tags = images
          .map(image => {
            return zoom == 1.0 ? `<img src="${image.fname}">` : `<img src="${image.fname}" style="zoom:${zoom}">`
          })
          .join(' ')
        textarea.focus()
        document.execCommand('insertText', false, tags)
        onInput()
        if (create) onDone(editorText, { code: 'Enter' })
      },
    })
  }

  let enterStart = -1
  let enterIndentation = ''
  let lastKeyDown
  let lastKeyDownTime = 0
  let createClosure
  let createClosureModifierKeys

  // the caret moved to the text's start or end sits at the textarea's top or bottom edge (the textarea is
  // as tall as its text): that edge is brought into view when it lies outside the viewport, above OR below
  // it (an editor left entirely past either boundary, e.g. after a scroll to the top), as the browser does
  // for a native caret move; a plain scroll, no history entry (arrow_edges reviews 0-1, 2026-10-03)
  function revealEdge(top: boolean) {
    const rect = textarea.getBoundingClientRect()
    const edge = top ? rect.top : rect.bottom
    // At the MindBox's effective top with a top band, the textarea's top border/padding can sit
    // slightly above 0 while its first line of text is already visible: skip aligning the outer box
    // to 0 so Ctrl+Up does not pull the header off pageTop() or clear the Up history mark.
    if (top && id_suffix === 'mindbox' && edge < 0) {
      const scroller = window['_scroller']?.() ?? document.body
      const pageTop = window['_page_top']?.()
      const style = getComputedStyle(textarea)
      const scale = textarea.offsetHeight > 0 ? rect.height / textarea.offsetHeight : 1
      const firstLineTop = rect.top + ((parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0)) * scale
      if (typeof pageTop === 'number' && Math.abs(scroller.scrollTop - pageTop) <= 2 && firstLineTop >= 0) return
    }
    if (edge < 0 || edge > innerHeight) textarea.scrollIntoView({ block: top ? 'start' : 'end' })
  }

  function onKeyDown(e: any) {
    onEditorKeyDown(e)
    let key = eventKey(e) // physical code, except a character on a remapped keycode
    if (!key) return // can be empty for pencil input on ios
    // console.debug('Editor.onKeyDown:', e, key)

    if (navigator.userAgent.toLowerCase().includes('android')) {
      // generic workaround for Shift-Enter not working on android keyboards: Space-then-Return-within-250ms w/o modifiers deletes the space and behaves like Shift+Enter
      if (
        key == 'Enter' &&
        ((lastKeyDown == 'Space' && Date.now() - lastKeyDownTime < 250) ||
          (lastKeyDown == 'Unidentified' &&
            lastInputInsertText?.endsWith(' ') &&
            Date.now() - lastInputInsertTextTime < 250)) &&
        !(e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) &&
        textarea.selectionStart == textarea.selectionEnd &&
        textarea.value[textarea.selectionStart - 1] == ' '
      ) {
        // Object.defineProperty(e, "shiftKey", { value: true });
        const caretPos = textarea.selectionStart // to restore after deletion
        textarea.value = textarea.value.slice(0, caretPos - 1) + textarea.value.slice(caretPos)
        textarea.selectionStart = textarea.selectionEnd = caretPos - 1
        e.preventDefault()
        e.stopPropagation()
        onDone((editorText = textarea.value), e)
        return
      }
      // workaround for "Windows" key on Hacker's Keyboard on android
      if (lastKeyDown == 'Meta') Object.defineProperty(e, 'metaKey', { value: true })
      lastKeyDown = key
      lastKeyDownTime = Date.now()
    }

    // Up/Down with two or more of Ctrl, Alt and Cmd is the page's global scroll to the top (Up) or back to the
    // position it left (Down), from every editor (the owner, 2026-10-03): it propagates to the window handler untouched, and like any other
    // key it cancels a create/run deferred to the modifiers' release (review 0: with Ctrl held through
    // Enter and the arrow, the release would have run the item)
    if ((key == 'ArrowUp' || key == 'ArrowDown') && [e.ctrlKey, e.altKey, e.metaKey].filter(Boolean).length >= 2) {
      createClosure = createClosureModifierKeys = null
      return
    }

    // ignore modifier keys, and otherwise stop propagation outside of editor
    // only keys we propagate are unmodified ArrowUp/Down at start/end of editor, plus Option+Down /
    // Option+PageDown at end and Option+Up / Option+PageUp at start of editor (MindBox)
    const modified = e.metaKey || e.ctrlKey || e.altKey || e.shiftKey
    if (key.match(/^(Meta|Alt|Control|Shift)/)) return
    else if (propagateArrowUpDownAtEdges && key == 'ArrowUp' && !modified && textarea.selectionEnd == 0) return
    else if (
      propagateArrowUpDownAtEdges &&
      key == 'ArrowDown' &&
      !modified &&
      textarea.selectionStart == textarea.value.length
    ) {
      textarea.blur() // also remove focus to avoid confusion e.g. if there is a scroll down
      return
    } else if (
      propagateArrowUpDownAtEdges &&
      (((isRecentDownKey(key, e) || isRecentPageDownKey(key, e)) &&
        textarea.selectionStart == textarea.value.length) ||
        ((isRecentUpKey(key, e) || isRecentPageUpKey(key, e)) && textarea.selectionEnd == 0))
    ) {
      createClosure = createClosureModifierKeys = null
      return
    } else e.stopPropagation()

    // reset create closure (see setup below)
    createClosure = createClosureModifierKeys = null

    // optionally disable Cmd/Ctrl bracket (commonly used as forward/back shortcuts) inside editor
    // TODO: figure out an alternative to this (also for RightArrow/LeftArrow) for iOS15 if necessary
    //       (same issue on MacOS w/ Ctrl+RightArrow/LeftArrow being captured by system unless reconfigured)
    if (!allowCommandCtrlBracket && (key == 'BracketLeft' || key == 'BracketRight') && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      return
    }

    // disable Shift+Cmd+C which (usually accidentally) enables element targeting in Safari
    if (key == 'KeyC' && e.shiftKey && e.metaKey) {
      e.preventDefault()
      return
    }

    // disable Shift+Cmd/Ctrl+S, letting window handle it for "resume edit"
    if (key == 'KeyS' && (e.metaKey || e.ctrlKey) && e.shiftKey) {
      e.preventDefault()
      return
    }

    // indent/comment selection or current line
    // NOTE: tab key will indent at bullet heads or when there is a selection
    // NOTE: an alternative is to indent anywhere on a bullet line
    //       (requires taking full current line, not just from current position)
    // const tabShouldIndent =
    //   (textarea.selectionStart == textarea.selectionEnd &&
    //   textarea.value.substring(0, textarea.selectionStart).match(/[-*+] $/)) ||
    //   textarea.selectionEnd > textarea.selectionStart;
    const tabShouldIndent = true // always indent
    if ((key == 'Tab' && tabShouldIndent) || (key == 'Slash' && (e.metaKey || e.ctrlKey))) {
      e.preventDefault()
      const oldStart = textarea.selectionStart
      let oldEnd = textarea.selectionEnd
      let oldLength = textarea.value.length
      // move selection to line start
      let lineStart = textarea.value.substring(0, textarea.selectionStart).replace(/[^\n]*$/, '').length
      textarea.selectionStart = lineStart
      // expand selection to end of last line
      // if selection ends right after a new line, exclude the last line
      if (textarea.selectionEnd > textarea.selectionStart && textarea.value[textarea.selectionEnd - 1] == '\n')
        textarea.selectionEnd--
      let lastLineStart = textarea.value.substring(0, textarea.selectionEnd).replace(/[^\n]*$/, '').length
      let lineEnd = lastLineStart + textarea.value.substring(lastLineStart).match(/^[^\n]*/)[0].length
      textarea.selectionEnd = lineEnd

      // NOTE: execCommand maintains undo/redo history
      let selectedText = textarea.value.substring(textarea.selectionStart, textarea.selectionEnd)
      let caretOffset // custom caret offset for two-sided delimiter insertions (e.g. html comments)
      if (key == 'Slash') {
        // attempt to determine language type, default being html/markdown w/ <-- comment --> syntax
        let language
        for (const block of textarea.value.matchAll(blockRegExp(/\S*?/))) {
          if (block.index > textarea.selectionStart) break // already past selection
          if (block.index + block[0].length < textarea.selectionEnd) continue // not there yet
          language = block[2] // language is in second capture group
          break
        }
        language ??= 'markdown' // assume markdown as default language
        language = language.match(/^_?(\S+?)(?:_|$)/)?.pop() ?? language // trim prefix/suffix
        language = language.toLowerCase() // language is case-insensitive

        // for html, detect if we are inside a script or style block, and modify language accordingly
        if (language == 'html') {
          let last_tag
          textarea.value.substring(0, textarea.selectionStart).replace(
            /<\/?\w(?:"[^"]*"|[^>"])*?>/gs,
            skipEscaped(m => (last_tag = m))
          )
          if (last_tag?.match(/<script.*?>/s)) language = 'javascript'
          else if (last_tag?.match(/<[s]tyle.*?>/s)) language = 'css'
        }

        if (double_slash_comment_languages.has(language)) {
          selectedText = selectedText.match(/^\s*\/\//)
            ? selectedText.replace(/((?:^|\n)\s*)\/\/\s*/g, '$1')
            : selectedText.replace(/((?:^|\n)\s*)(.*)/g, '$1// $2')
        } else if (hash_comment_languages.has(language)) {
          selectedText = selectedText.match(/^\s*#/)
            ? selectedText.replace(/((?:^|\n)\s*)#\s*/g, '$1')
            : selectedText.replace(/((?:^|\n)\s*)(.*)/g, '$1# $2')
        } else if (html_comment_languages.has(language)) {
          // NOTE: technically multi-line html comments are allowed, but are not highlighted by highlightjs (causing confusion in editor), and would also require special-casing in preserve-line-breaks logic, so we comment individual lines for now for simplicity ...
          // note the escaped <\!-- avoids a literal html comment opener, which breaks vite's
          // dev-time script scanner (same idiom as in index.svelte)
          // if (selectedText.match(/^\s*<\!--/) && selectedText.match(/-->\s*$/))
          //   selectedText = selectedText.replace(/^(\s*)<\!--\s*/g, '$1').replace(/\s*-->(\s*)$/g, '$1')
          // else if (!selectedText.match(/^\s*<\!--/) && !selectedText.match(/-->\s*$/))
          //   selectedText = selectedText.replace(/^(\s*)(.*)$/gs, '$1<' + '!-- $2').replace(/^(.*)(\s*)$/gs, '$1 -->$2')
          if (selectedText.match(/^\s*<\!--/))
            selectedText = selectedText.replace(/((?:^|\n)\s*)<\!--\s*(.*?)\s*-->/g, '$1$2')
          else {
            const prev_length = selectedText.length
            selectedText = selectedText.replace(/((?:^|\n)\s*)(.*)/g, '$1<' + '!-- $2 -->')
            caretOffset = ((selectedText.length - prev_length) * 5) / 9 // 5 of 9 chars are left delimiters
          }
        } else if (mathematica_comment_languages.has(language)) {
          if (selectedText.match(/^\s*\(\*/))
            selectedText = selectedText.replace(/((?:^|\n)\s*)\(\*\s*(.*?)\s*\*\)/g, '$1$2')
          else {
            const prev_length = selectedText.length
            selectedText = selectedText.replace(/((?:^|\n)\s*)(.*)/g, '$1(* $2 *)')
            caretOffset = ((selectedText.length - prev_length) * 3) / 6 // 3 of 6 chars are left delimiters
          }
        } else if (c_comment_languages.has(language)) {
          if (selectedText.match(/^\s*\/\*/))
            selectedText = selectedText.replace(/((?:^|\n)\s*)\/\*\s*(.*?)\s*\*\//g, '$1$2')
          else {
            const prev_length = selectedText.length
            selectedText = selectedText.replace(/((?:^|\n)\s*)(.*)/g, '$1/* $2 */')
            caretOffset = ((selectedText.length - prev_length) * 3) / 6 // 3 of 6 chars are left delimiters
          }
        } else if (percent_comment_languages.has(language)) {
          selectedText = selectedText.match(/^\s*%/)
            ? selectedText.replace(/((?:^|\n)\s*)%\s*/g, '$1')
            : selectedText.replace(/((?:^|\n)\s*)(.*)/g, '$1% $2')
        } else if (double_dash_comment_languages.has(language)) {
          selectedText = selectedText.match(/^\s*--/)
            ? selectedText.replace(/((?:^|\n)\s*)--\s*/g, '$1')
            : selectedText.replace(/((?:^|\n)\s*)(.*)/g, '$1-- $2')
        } else {
          alert(`unknown comment syntax for language '${language}'`)
        }
      } else if (key == 'Tab' && e.shiftKey) selectedText = selectedText.replace(/(^|\n)  /g, '$1')
      else selectedText = selectedText.replace(/(^|\n)/g, '$1  ')
      document.execCommand('insertText', false, selectedText)

      if (oldStart < oldEnd) {
        // restore expanded selection
        textarea.selectionStart = Math.min(lineStart, oldStart)
        textarea.selectionEnd = oldEnd + (textarea.value.length - oldLength)
      } else {
        // move forward
        textarea.selectionStart = textarea.selectionEnd = Math.max(
          lineStart,
          oldStart + (caretOffset ?? textarea.value.length - oldLength)
        )
      }
      onInput()
      return
    }

    // create/run with Cmd/Ctrl+S or Shift/Cmd/Ctrl+Enter
    // NOTE: onDone callback is delayed until all modifier keys are released in order to prevent modifiers from affecting behavior, e.g. for window.open
    if (createOnAnyModifiers) {
      if (
        (key == 'Enter' && (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey)) ||
        (key == 'KeyS' && (e.metaKey || e.ctrlKey) && !e.shiftKey)
      ) {
        e.preventDefault()
        const run = key == 'Enter' && (e.metaKey || e.ctrlKey)
        createClosure = () => {
          onDone((editorText = textarea.value), e, false, run)
          createClosure = createClosureModifierKeys = null
        }
        createClosureModifierKeys = {
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
        }
      }
    } else {
      if (
        (key == 'Enter' && e.shiftKey && !(e.metaKey || e.ctrlKey)) ||
        (key == 'Enter' && !e.shiftKey && (e.metaKey || e.ctrlKey))
      ) {
        e.preventDefault()
        const run = key == 'Enter' && (e.metaKey || e.ctrlKey)
        createClosure = () => {
          onDone((editorText = textarea.value), e, false, run)
          createClosure = createClosureModifierKeys = null
        }
        createClosureModifierKeys = {
          metaKey: e.metaKey,
          ctrlKey: e.ctrlKey,
          altKey: e.altKey,
          shiftKey: e.shiftKey,
        }
        return
      }

      // save item with Cmd/Ctrl+S
      if (key == 'KeyS' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
        e.preventDefault()
        onSave()
        return
      }

      // run item with Alt/Option+Enter
      // not to be confused w/ alt-modified "run" click (or backquote keydown) handled in index.svelte
      // selection preservation is handled once in the route's runItem after flushing any pending
      // remote change (and using raw/ZWSP offsets), so we do not capture pre-merge offsets here
      if (key == 'Enter' && e.altKey && !(e.metaKey || e.ctrlKey)) {
        e.preventDefault()
        onRun()
        return
      }
    }

    // create line on Enter, maintain indentation
    // NOTE: to prevent delay on caret update, we do the actual indentation in onKeyUp
    if (
      key == 'Enter' &&
      !(e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) &&
      textarea.selectionStart == textarea.selectionEnd
    ) {
      if (enterStart < 0) {
        enterStart = textarea.selectionStart
        enterIndentation = textarea.value.substring(0, textarea.selectionStart).match(/(?:^|\n)( *).*?$/)[1] || ''
      }
      return
    }

    // with the page scrolled away from the top, Cmd/Ctrl+arrows only bring the top back into view (the history
    // and edge jumps below make sense with the MindBox in sight; the owner, 2026-10-03): the page
    // scrolls with a history entry, so Back returns to the position; nothing else changes
    if ((key == 'ArrowUp' || key == 'ArrowDown') && (e.metaKey || e.ctrlKey) && !e.shiftKey && onScrollTop()) {
      e.preventDefault()
      return
    }

    // extend the selection to the text's start/end (the owner, 2026-10-06): Shift with Cmd/Ctrl keeps
    // the selection's anchor and moves its focus to the edge, as Cmd does natively on a Mac (Ctrl has
    // no native move here). The anchor is the end the focus is not at (`selectionDirection`); a
    // DIRECTIONLESS selection (a mouse selection on a Mac, a restored one) has no focus yet, so the
    // first Shift+arrow decides, as the browser does: Up keeps the far end, Down the near end; a
    // collapsed caret is its own anchor. The edge comes into view as for the caret moves below; never
    // an item jump. The two-modifier combinations returned above as the global shortcuts
    if ((key == 'ArrowUp' || key == 'ArrowDown') && (e.metaKey || e.ctrlKey) && e.shiftKey) {
      e.preventDefault()
      const direction = textarea.selectionDirection
      const anchor =
        direction == 'backward' || (direction == 'none' && key == 'ArrowUp') ? textarea.selectionEnd : textarea.selectionStart
      if (key == 'ArrowUp') textarea.setSelectionRange(0, anchor, 'backward')
      else textarea.setSelectionRange(anchor, textarea.value.length, 'forward')
      revealEdge(key == 'ArrowUp')
      return
    }

    // jump to the previous/next item from the edges of the text: Cmd on a Mac, and Ctrl too, since
    // Super+arrows belong to the window manager on Linux. Away from the edge the caret goes there first:
    // Cmd+arrows do that natively on a Mac (left to the browser); Ctrl maps explicitly to the item's edges
    // for the owner's Linux workflow (in this Chromium on a Mac it has no native caret move either), so
    // Ctrl moves the caret here and brings the edge into view (the owner, 2026-10-03). Shift is left to
    // the selection
    if (key == 'ArrowUp' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
      if (textarea.selectionEnd == 0) {
        e.preventDefault()
        onPrev()
        return
      }
      if (e.ctrlKey) {
        e.preventDefault()
        textarea.setSelectionRange(0, 0)
        revealEdge(true)
        return
      }
    }
    if (key == 'ArrowDown' && (e.metaKey || e.ctrlKey) && !e.shiftKey) {
      if (textarea.selectionStart == textarea.value.length) {
        e.preventDefault()
        onNext()
        return
      }
      if (e.ctrlKey) {
        e.preventDefault()
        textarea.setSelectionRange(textarea.value.length, textarea.value.length)
        revealEdge(false)
        return
      }
    }

    // remove spaced tabs (and optional bullet) with backspace
    // (for backspace, unlike shift-tab, we require/allow an _extra_ space and we require even number of spaces)
    const prefix = textarea.value.substring(0, textarea.selectionStart)
    if (
      key == 'Backspace' &&
      !(e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) &&
      textarea.selectionStart == textarea.selectionEnd &&
      textarea.selectionStart >= 2 &&
      prefix.match(/(?:^|\s)[-*+ ] $/) &&
      prefix.match(/ *[-*+ ] $/)[0].length % 2 == 0
    ) {
      textarea.selectionStart = textarea.selectionStart - 2
      // NOTE: forwardDelete seems to behave better on iOS, as "delete" can sometimes cause an additional whitespace to be deleted (e.g. move back to upper bullet in bullet list) for unknown reasons (even only it is not contained in the selection if we comment out the delete)
      document.execCommand('forwardDelete')
      e.preventDefault()
      onInput()
      return
    }

    // cancel edit with escape
    if (key == 'Escape') {
      e.preventDefault()
      if (!onEscape(e)) return // escape was handled, should be ignored
      // the textarea's text, not the typed copy: a tag click or MindBox.set changes the text without
      // an input event, and a cancel with the stale copy restored the last TYPED query (2026-10-03)
      onDone((editorText = textarea.value), e, true /* cancelled */)
      return
    }

    // NOTE: this was too easy to trigger accidentally on mobile, so we limit it to search box
    // clear item (from current position to start) with shift-backspace
    if (key == 'Backspace' && e.shiftKey && textarea.selectionStart == textarea.selectionEnd) {
      e.preventDefault()
      if (clearOnShiftBackspace) {
        textarea.selectionStart = 0
        document.execCommand('forwardDelete')
        onInput()
      }
      return
    }

    // delete non-empty item with Cmd/Ctrl+Backspace/Delete
    // NOTE: Cmd-Backspace may be assigned already to "delete line" and overload requires disabling on key down
    if ((key == 'Backspace' || key == 'Delete') && (e.metaKey || e.ctrlKey)) {
      if (!cancelOnDelete) e._delete = true // use this flag instead of clearing text, which is hard to cancel
      onDone((editorText = textarea.value), e, cancelOnDelete) // if cancelled, item will not be deleted
      e.preventDefault()
      return
    }

    // insert spaces on Tab
    if (key == 'Tab' && textarea.selectionStart == textarea.selectionEnd) {
      e.preventDefault()
      if (!e.shiftKey) {
        // forward tab
        document.execCommand('insertText', false, '  ')
      } else if (
        textarea.selectionStart >= 2 &&
        textarea.value.substring(textarea.selectionStart - 2, textarea.selectionStart) == '  '
      ) {
        textarea.selectionStart = textarea.selectionStart - 2
        document.execCommand('forwardDelete')
      }
      onInput()
      return
    }

    // insert images on Shift+Cmd+I, or Ctrl+Alt+I (Ctrl+Shift+I is the browsers' devtools)
    if (key == 'KeyI' && ((e.metaKey && e.shiftKey) || (e.ctrlKey && e.altKey))) {
      e.preventDefault()
      insertImages()
    }
  }

  function onKeyUp(e: any) {
    const key = eventKey(e) // physical code, except a character on a remapped keycode
    if (!key) return // can be empty for pencil input on ios

    // console.debug('Editor.onKeyUp', e, key)

    // ignore modifier keys, and otherwise stop propagation outside of editor
    if (key.match(/^(Meta|Alt|Control|Shift)/)) {
      // clear createClosureModifierKeys and trigger createClosure when cleared
      if (createClosureModifierKeys) {
        if (key.match(/^Meta/)) createClosureModifierKeys.metaKey = false
        else if (key.match(/^Alt/)) createClosureModifierKeys.altKey = false
        else if (key.match(/^Control/)) createClosureModifierKeys.ctrlKey = false
        else if (key.match(/^Shift/)) createClosureModifierKeys.shiftKey = false
        if (
          !createClosureModifierKeys.metaKey &&
          !createClosureModifierKeys.altKey &&
          !createClosureModifierKeys.ctrlKey &&
          !createClosureModifierKeys.shiftKey
        ) {
          createClosure()
        }
      }
      return
    } else e.stopPropagation()

    // indent lines created by Enter (based on state recorded in onKeyDown above)
    if (
      key == 'Enter' &&
      !(e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) &&
      textarea.selectionStart == textarea.selectionEnd
    ) {
      if (enterStart >= 0) {
        // extend bullet points to new lines
        const bullet = textarea.value.substring(0, enterStart).match(/(?:^|\n) *([-*+] (?:\[[xX ]\] )?).*$/)
        if (bullet) enterIndentation += bullet[1]
        if (enterIndentation) {
          let offset = textarea.value
            .substring(textarea.selectionEnd)
            .match(/^[^\n]*/)[0]
            .trimEnd().length
          textarea.selectionEnd += offset
          let newlines = textarea.value.substring(enterStart, textarea.selectionEnd)
          newlines = newlines.replace(/\n([^\n]*)/g, (m, sfx) => {
            let trimmed_sfx = bullet ? sfx.replace(/^[-*+\s]*/, '') : sfx
            offset -= sfx.length - trimmed_sfx.length
            return '\n' + enterIndentation + trimmed_sfx
          })
          textarea.selectionStart = enterStart
          // NOTE: using execCommand maintains continuity of undo stack, even though it does create an extra undo step (with selection) that may be undesirable, mainly because we are handling Enter on key-up to maintain caret responsiveness on key-down; this seems relatively minor as long as continuity of undo is maintained
          // textarea.value = textarea.value.slice(0, enterStart) + newlines + textarea.value.slice(textarea.selectionEnd)
          document.execCommand('insertText', false, newlines)
          textarea.selectionStart = textarea.selectionEnd = textarea.selectionStart - offset
          onInput()
        }
        enterStart = -1
        enterIndentation = ''
      }
    }
  }

  function onCopy(e: ClipboardEvent) {
    e.preventDefault()
    e.stopPropagation()
    const data = e.clipboardData || e['originalEvent'].clipboardData
    let text = textarea.value.substring(textarea.selectionStart, textarea.selectionEnd)
    text = removeZWSP(text)
    data.setData('text/plain', text)
  }

  function onPaste(e: ClipboardEvent) {
    e.preventDefault()
    e.stopPropagation()
    const data = e.clipboardData || e['originalEvent'].clipboardData
    // console.debug(Array.from(data.items).map((item: any) => item.type));
    Array.from(data.items).forEach((item: any) => {
      if (item.type == 'text/plain') {
        item.getAsString(text => {
          // copy bullet and indentation to subsequent lines
          let bullet
          if ((bullet = textarea.value.substring(0, textarea.selectionStart).match(/(?:^|\n)( *)([-*+] +)$/))) {
            text = text.replace(/(^|\n)( *[-*+] +)/g, '$1') // remove existing bullets
            text = text.replace(/(\n\s*)/g, '$1' + bullet[1] + bullet[2])
          }
          // replace tabs with double-space
          text = text.replace(/\t/g, '  ')
          text = insertZWSP(text)
          // NOTE: on android getAsString causes a mysterious reset selectionStart->selectionEnd
          textarea.selectionStart = selectionStart // fix for android
          textarea.selectionEnd = selectionEnd
          document.execCommand('insertText', false, text)
        })
      } else if (item.type.startsWith('image/') || item.type == 'application/pdf') {
        const file = item.getAsFile()
        const url = URL.createObjectURL(file)
        const zoom = Math.round(1000 / devicePixelRatio) / 1000 // see note above about devicePixelRatio
        const modal = window['_modal']('Inserting pasted image ...')
        Promise.resolve(
          onPastedImage(url, file, size => {
            window['_modal_update'](
              modal,
              `Inserting pasted image (${numberWithCommas(Math.ceil(size / 1024))} KB) ...`
            )
          })
        )
          .then(fname => {
            setTimeout(() => window['_modal_close'](modal), 0) // increase delay for testing
            const img = zoom == 1.0 ? `<img src="${fname}">` : `<img src="${fname}" style="zoom:${zoom}">`
            textarea.focus()
            textarea.selectionStart = selectionStart // fix for android (see note above)
            textarea.selectionEnd = selectionEnd
            document.execCommand('insertText', false, img)
          })
          .catch(console.error)
      }
    })
  }

  let lastInputInsertText
  let lastInputInsertTextTime = 0
  function onInput(e = null) {
    onSelectionChange(false, true) // workaround for missing selectionchange events; see comment in onSelectionChange
    if (e?.inputType == 'insertText' || e?.inputType == 'insertCompositionText') {
      // to help disambiguate some "Unidentified" keys (e.g. "Space") for some android keyboards, in particular gboard which is said to do this to allow content-dependent "compositions", but this seems non-standard and requires further research
      // NOTE: this is a limited experiment and not extended to many other problematic keys, e.g. Enter, which seem to be content-sensitive (e.g. key is Enter after a space, but Unidentified otherwise)
      lastInputInsertText = e.data
      lastInputInsertTextTime = Date.now()
    }

    // insert ZWSPs
    // NOTE: we are unable to update textarea.value here (and thus support breaking of _typed_ urls) without either causing caret to jump OR breaking undo history, at least introducing a "select all" operation to it. There appears to be no way to group together a bunch of single-char insertion operations.
    // const insertions = []
    editorText = insertZWSP(textarea.value) //, insertions)
    // console.debug(insertions, selectionStart, selectionEnd)

    // update textarea.value using execCommand to maintain undo history
    // update selectionStart/End accounting for insertions above
    // const selectionStart = textarea.selectionStart
    // const selectionEnd = textarea.selectionEnd
    // // textarea.selectionStart = 0
    // // textarea.selectionEnd = textarea.value.length
    // document.execCommand('selectAll', false)
    // // textarea.value = editorText
    // document.execCommand('insertText', false, editorText)
    // textarea.selectionStart = selectionStart + _.sumBy(insertions, i => (i < selectionStart ? 1 : 0))
    // textarea.selectionEnd = selectionEnd + _.sumBy(insertions, i => (i < selectionEnd ? 1 : 0))

    updateTextDivs()
    onEdited(textarea.value)
  }

  function onCreate(e) {
    e.stopPropagation()
    e.preventDefault()
    onDone((editorText = textarea.value), { code: 'Enter', isTrusted: e?.isTrusted === true })
  }

  export function clear(): boolean {
    if (!textarea?.value) return false
    if (focused) {
      textarea.selectionStart = 0
      textarea.selectionEnd = textarea.value.length
      document.execCommand('forwardDelete')
    } else {
      textarea.value = ''
    }
    onInput()
    return !textarea.value
  }

  function onClear(e) {
    e.stopPropagation()
    e.preventDefault()
    clear()
  }

  const buttonTouch =
    typeof window !== 'undefined' && typeof document !== 'undefined'
      ? createMindboxButtonTouchController({
          win: window,
          doc: document,
          isEnabled: () => touchButtons && showButtons && editable,
        })
      : null

  function bindTouchButton(node: HTMLElement, params: { enabled: boolean; kind: 'create' | 'clear' }) {
    let detach: (() => void) | null = null
    let attached = false
    const sync = (enabled: boolean, kind: 'create' | 'clear') => {
      if (enabled === attached) return
      detach?.()
      detach = null
      attached = false
      if (enabled && buttonTouch) {
        detach = buttonTouch.attach(node, {
          isEligible: kind === 'clear' ? () => editable && text.length > 0 && Boolean(textarea?.value) : () => editable,
          onActivate: kind === 'clear' ? onClear : onCreate,
        })
        attached = true
      }
    }
    sync(params.enabled, params.kind)
    return {
      update(next: { enabled: boolean; kind: 'create' | 'clear' }) {
        sync(next.enabled, next.kind)
      },
      destroy() {
        detach?.()
        detach = null
        attached = false
      },
    }
  }

  function onImage(e) {
    e.stopPropagation()
    e.preventDefault()
    insertImages(!focused) // create new item if not focused
  }

  // function used to cancel click events below
  function cancel(e) {
    e.stopPropagation()
    e.preventDefault()
  }

  // backdrop click handler that allows us to dynamically hide/show textarea while editor is not focused (see textarea.focused style below), avoiding double-matching text for find-in-page (Cmd+F) in Chrome (and likely other browsers but not Safari as of last testing)
  function onBackdropClick(e) {
    e.stopPropagation()
    e.preventDefault()
    // determine text offset of clicked point in backdrop to move caret in textarea before focusing it
    const range = document.caretRangeFromPoint(e.clientX, e.clientY)
    range.startContainer
    const walker = document.createTreeWalker(backdrop, NodeFilter.SHOW_TEXT)
    let node
    let offset = 0
    while ((node = walker.nextNode())) {
      // console.debug(node.length, node)
      if (node.isSameNode(range.startContainer)) {
        offset += range.startOffset
        break
      }
      offset += node.length
    }
    textarea.selectionStart = textarea.selectionEnd = offset
    textarea.focus()
  }

  import { afterUpdate, getContext, onMount, onDestroy } from 'svelte'
  import type { Readable } from 'svelte/store'
  // Opt-in editor caret: one steady 2px bar placed from the backdrop's text at the collapsed
  // selection, leaving native caret-color untouched in `on` and hiding it via data-paint="solo" in `auto`.
  const OWN_CARET_IDLE_MS = 750
  const ownCaretStore = getContext<Readable<{ mode: 'off' | 'on' | 'auto'; zoom: number }> | undefined>('ownCaret')
  let composing = false
  let ownCaretMode: 'off' | 'on' | 'auto' = 'off'
  let ownCaretEnabled = false
  let ownCaretZoom = 1
  let ownCaretEl: HTMLDivElement | null = null
  let ownCaretRaf = 0
  let ownCaretOffset = -1
  let ownCaretEdW = -1
  let ownCaretEdH = -1
  let ownCaretHideAt = -1
  let ownCaretTimer: ReturnType<typeof setTimeout> | null = null
  let ownCaretTimerAt = -1
  $: ownCaretActive = ownCaretEnabled && focused && editable
  const unsubOwnCaret = ownCaretStore?.subscribe(s => {
    const prevMode = ownCaretMode, prevEnabled = ownCaretEnabled, prevZoom = ownCaretZoom
    ownCaretMode = s.mode
    ownCaretEnabled = s.mode !== 'off' && !composing
    ownCaretZoom = s.zoom
    if (prevMode !== s.mode) {
      cancelOwnCaretTimer()
      ownCaretHideAt = -1
      if (s.mode === 'on' && ownCaretEl?.dataset.paint === 'solo') ownCaretEl.dataset.paint = 'pair'
    }
    if (!ownCaretEnabled) { if (prevEnabled) clearOwnCaret() }
    else if (ownCaretEl && (prevZoom !== s.zoom || !prevEnabled || prevMode !== s.mode)) scheduleOwnCaret()
  })
  function cancelOwnCaretTimer() {
    if (ownCaretTimer !== null) { clearTimeout(ownCaretTimer); ownCaretTimer = null }
    ownCaretTimerAt = -1
  }
  function armOwnCaretTimer(offset: number) {
    const bar = ownCaretEl
    if (!bar || ownCaretMode !== 'auto') return
    cancelOwnCaretTimer()
    ownCaretTimerAt = offset
    ownCaretTimer = setTimeout(() => {
      ownCaretTimer = null; ownCaretTimerAt = -1
      if (ownCaretEl !== bar || ownCaretMode !== 'auto' || !ownCaretActive || !textarea) return
      if (document.activeElement !== textarea || textarea.selectionStart !== offset || textarea.selectionEnd !== offset) return
      ownCaretHideAt = offset; scheduleOwnCaret()
    }, OWN_CARET_IDLE_MS)
  }
  function clearOwnCaret() {
    if (ownCaretRaf) { cancelAnimationFrame(ownCaretRaf); ownCaretRaf = 0 }
    cancelOwnCaretTimer()
    ownCaretOffset = ownCaretEdW = ownCaretEdH = ownCaretHideAt = -1
    if (ownCaretEl) ownCaretEl.removeAttribute('data-paint')
  }
  function scheduleOwnCaret() {
    if (ownCaretRaf || !ownCaretEl || !ownCaretActive) return
    ownCaretRaf = requestAnimationFrame(paintOwnCaret)
  }
  function syncOwnCaretSelection(start: number, end: number, edit: boolean) {
    if (!ownCaretEl) return
    if (start !== end) return clearOwnCaret()
    if (ownCaretMode === 'auto') {
      if (edit) { cancelOwnCaretTimer(); ownCaretHideAt = start; return scheduleOwnCaret() }
      if (start !== ownCaretHideAt) {
        if (ownCaretHideAt >= 0) { ownCaretHideAt = -1; if (ownCaretEl.dataset.paint === 'solo') ownCaretEl.dataset.paint = 'pair' }
        if (ownCaretTimer !== null && start !== ownCaretTimerAt) cancelOwnCaretTimer()
      }
    }
    const want = ownCaretMode === 'auto' && start === ownCaretHideAt ? 'solo' : 'pair'
    if (edit || start !== ownCaretOffset || ownCaretEl.dataset.paint !== want) scheduleOwnCaret()
  }
  // Walk highlights by UTF-16 offset, measure one next-character range and a fresh editor rect
  // in one read phase, and validate scale, internal scroll and bounds before writing the bar.
  function measureOwnCaret() {
    if (!ownCaretEl || !ownCaretActive || !textarea || !highlights || !editor) return null
    if (document.activeElement !== textarea || textarea.selectionStart !== textarea.selectionEnd) return null
    const value = textarea.value
    const offset = textarea.selectionStart
    const expected = (value || placeholder) + '\n'
    if (value !== shownValue || offset < 0 || offset > value.length || highlights.textContent !== expected) return null
    const walker = document.createTreeWalker(highlights, NodeFilter.SHOW_TEXT)
    let node: Text | null, target: Text | null = null, acc = 0, local = 0
    while ((node = walker.nextNode() as Text | null)) {
      const len = node.length
      if (!len) continue
      if (offset < acc + len) { target = node; local = offset - acc; break }
      acc += len
    }
    if (!target || textarea.scrollTop !== 0 || textarea.scrollLeft !== 0) return null
    const isZwsp = target.data[local] === '\u200B'
    let end = local + 1
    if (isZwsp) while (end < target.length && target.data[end] === '\u200B') end++
    const range = document.createRange()
    range.setStart(target, local)
    range.setEnd(target, end)
    const rect = range.getClientRects()[0]
    const edRect = editor.getBoundingClientRect()
    const zoom = ownCaretZoom
    if (!rect || !Number.isFinite(zoom) || zoom <= 0) return null
    const x = ((isZwsp ? rect.right : rect.left) - edRect.left) / zoom
    const y = (rect.top - edRect.top) / zoom
    const h = rect.height / zoom
    const edW = edRect.width / zoom
    const edH = edRect.height / zoom
    if (![x, y, h, edW, edH].every(Number.isFinite) || h <= 0 || x < 0 || y < 0 || x + 2 > edW || y + h > edH)
      return null
    return { x, y, h, edW, edH, offset }
  }
  function paintOwnCaret() {
    ownCaretRaf = 0
    let m: ReturnType<typeof measureOwnCaret> = null
    try { m = measureOwnCaret() } catch { return clearOwnCaret() }
    if (!m || !ownCaretEl) return clearOwnCaret()
    const moved = ownCaretOffset !== m.offset
    ownCaretOffset = m.offset
    ownCaretEdW = m.edW
    ownCaretEdH = m.edH
    const solo = ownCaretMode === 'auto' && m.offset === ownCaretHideAt
    if (solo) cancelOwnCaretTimer()
    else if (ownCaretMode === 'auto') {
      ownCaretHideAt = -1
      if (moved || ownCaretTimer === null) armOwnCaretTimer(m.offset)
    }
    Object.assign(ownCaretEl.style, { left: `${m.x}px`, top: `${m.y}px`, height: `${m.h}px` })
    ownCaretEl.dataset.paint = solo ? 'solo' : 'pair'
  }
  function attachOwnCaret(el: HTMLDivElement) {
    ownCaretEl = el
    let lastW = -1, lastH = -1
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(entries => {
      const r = entries[entries.length - 1]?.contentRect
      if (!r) return
      const init = lastW < 0, changed = r.width !== lastW || r.height !== lastH
      lastW = r.width; lastH = r.height
      if (!init && changed && (Math.abs(r.width - ownCaretEdW) > 0.5 || Math.abs(r.height - ownCaretEdH) > 0.5))
        scheduleOwnCaret()
    }) : null
    if (ro && editor) ro.observe(editor)
    const fonts = document.fonts
    fonts?.addEventListener?.('loadingdone', scheduleOwnCaret)
    fonts?.ready?.then(() => ownCaretEl === el && scheduleOwnCaret())
    scheduleOwnCaret()
    return {
      destroy() {
        ro?.disconnect()
        fonts?.removeEventListener?.('loadingdone', scheduleOwnCaret)
        clearOwnCaret()
        if (ownCaretEl === el) ownCaretEl = null
      },
    }
  }
  // THE BACKDROP IS REDRAWN FOR A CHANGED TEXT, NOT FOR A MOVED CARET. updateTextDivs colours the
  // whole text again and replaces the backdrop's content, and it ran here after EVERY update of
  // the component. A move of the caret is such an update, since onSelectionChange writes the
  // selection's ends into the component's state, which an item's editor has bound by its
  // parent: so the pass ran at every plain move, and at every step of a growing selection (the
  // vault's issue on the windows' idle CPU, 2026-11-28: on a test page, in an item of 17,000
  // characters, 206 ms of the pass's own time and 78 layouts for 60 moves; and twice at each
  // typed letter, once from onInput and once from here). Now it runs where the backdrop is not
  // what it should be:
  // - THE TEXT, here: the textarea's value is not the one the backdrop shows (shownValue). Not
  //   seen: a change of what colours a text while an editor is open (the hosts of bare links,
  //   a grammar registered anew), which shows at the next pass.
  // - THE CARET'S MARKS, where the selection changes (onSelectionChange): the pass draws them
  //   for the selection as it is then (shownEnds), and they are off where the textarea's ends
  //   are others now AND a mark stands (it has to go or to move) or a delimiter is at the
  //   caret, as the pass itself looks for one: a closing one after it, an opening one before
  //   it, anywhere in the textarea's value (marksOff). Not here: an editor whose selection no
  //   parent binds (the box's) gets no update for a selection that changed.
  // - THE ENDS LAST TOLD ARE NOT THE ONES LAST DRAWN: a text that is replaced (a run's output,
  //   a write into the open item) moves the caret to its end, this update draws there, and the
  //   code that replaced the text puts the ends back right after it (the route's
  //   `writeOpenEditorText`; at a tick until 2026-11-29), where they are the ones told already
  //   and bring no update (the code review of 2026-11-28: the pair
  //   under the caret was no longer marked after Option+Enter). The selection's event sees
  //   them in a focused editor; a look on a timer, after those restores, sees them in any.
  // Otherwise only the height is kept in step, as before (the backdrop can wrap anew at
  // another width)
  let shownValue: string | null = null
  let shownEnds: [number, number] | null = null
  function marksOff() {
    if (!textarea || !highlights) return false
    const [start, end, value] = [textarea.selectionStart, textarea.selectionEnd, textarea.value]
    if (shownEnds && shownEnds[0] == start && shownEnds[1] == end) return false
    if (highlights.querySelector('span.highlight')) return true
    return start == end && ((start < value.length && ')]}'.includes(value[start])) || (start > 0 && '([{'.includes(value[start - 1])))
  }
  afterUpdate(() => {
    if (!textarea) return // can happen occasionally during destruction at end of editing
    if (textarea.value === shownValue) return syncHeight()
    updateTextDivs()
    setTimeout(() => marksOff() && updateTextDivs())
  })

  // `marks`: whether the caret's marks are redrawn here where they are off. Not from onInput,
  // whose own pass follows; the document's selectionchange passes its event, which is a yes
  function onSelectionChange(marks: Event | boolean = true, edit = false) {
    // NOTE: onSelectionChange can get invoked repeatedly for multiple textareas on the page (e.g. mindbox editor and item editors) even though the focus is on a specific textarea and the selection is not really changing for other textareas. We can easily filter such spurious calls by filtering by document.activeElement and textarea.selectionStart/End. Another more important problem is that onSelectionChange may fail to get invoked in certain situations in a browser and content dependent way: e.g. tail newline insertions can fail in Safari, and newlines preceding tail spaces on nonempty lines can fail in Chrome). This latter issue we can work around by invoking onSelectionChange from onInput, which is of course harmless if selection has not changed.
    if (!document.activeElement.isSameNode(textarea)) return
    const start = textarea.selectionStart
    const end = textarea.selectionEnd
    const changed = selectionStart != start || selectionEnd != end
    if (changed) {
      // console.debug('onSelectionChange', start, end)
      selectionStart = start
      selectionEnd = end
    }
    syncOwnCaretSelection(start, end, edit)
    if (marks && marksOff()) updateTextDivs()
  }
  // the textarea is `visibility: hidden` behind its backdrop until the editor is focused (find-in-page
  // must not match its text twice, see onBackdropClick), so it cannot take a programmatic focus on its
  // own: the focus wrapper in onMount makes it visible FIRST through its inline style, and the focus
  // event then sets `focused`, which every class:focused binding (the root, the backdrop, the
  // buttons) follows. The wrapper used to add the ROOT's `focused` class instead, which also painted
  // the backdrop as focused while the state was still false: Chrome dispatches no focus or blur event
  // for a programmatic change while the page has no system focus (the element's focus event waits for
  // the page's own focus, a blur in between is silent), and a focus that does not take dispatches
  // nothing, so that class outlived the state and an unfocused mindbox was painted as focused, its
  // backdrop in the header's own background with the unfocused transparent border, an empty box
  // invisible (2026-09-27). The inline visibility affects the textarea alone: set before the wrapped
  // focus and reconciled to the textarea being the active element right after it (a refused focus
  // drops it) and on the window's focus (a textarea still active regains it and gets its own focus
  // event right after; the residue of a silent blur while away is cleared here, harmless to the
  // paint until then), and cleared on the textarea's blur unconditionally, since the page's focus
  // loss dispatches the blur while the element stays active and a hidden textarea is what keeps
  // find-in-page from matching its text twice.
  function syncFocusVisibility() {
    if (!textarea) return
    textarea.style.visibility = document.activeElement === textarea ? 'visible' : ''
  }
  onMount(() => {
    // replace textarea.focus w/ custom method that makes the textarea visible first (see syncFocusVisibility)
    // otherwise textarea can be invisible, preventing focus
    // the wrapper forwards the focus options: the window's focus restore passes { preventScroll: true }
    // so the page keeps its scroll position (a native focus scrolls the element into view)
    const _focus = textarea.focus
    textarea.focus = (options?: FocusOptions) => {
      if (!editor) return
      textarea.style.visibility = 'visible'
      _focus.call(textarea, options)
      syncFocusVisibility()
    }
    // set up listener for selection changes (does not capture all, see comment in onSelectionChange)
    document.addEventListener('selectionchange', onSelectionChange)
    // console.debug("onMount selection", selectionStart, selectionEnd);
    // check for data-selection attribute on container, consume if it exists
    const selectionAttrib = editor.closest('.container')?.getAttribute('data-selection')
    if (selectionAttrib) {
      // data-selection carries RAW text offsets (its writers index the item's text, e.g.
      // MindBox select_in_target); the textarea holds the ZWSP-AUGMENTED value, so unmapped
      // offsets end the selection one raw character early per preceding ZWSP (the todoer
      // tail-truncation bug) — map both ends into the augmented domain before applying
      ;[selectionStart, selectionEnd] = selectionAttrib
        .split(',')
        .map(offset => zwspOffset(textarea.value, +offset))
      editor.closest('.container').removeAttribute('data-selection') // consume attrib
    }
    setSelection(selectionStart, selectionEnd)
    // resume the state of the editor destroyed in this one's place (editorStates); a mount that does not
    // resume (the Item withdraws the resume at its session's end), or finds an entry whose draft is not this
    // editor's editorText (the ZWSPs aside; the second check of the module script), drops the entry
    const state = editorStates.get(id_suffix)
    if (
      !resume ||
      !state ||
      (removeZWSP(state.editorText) != removeZWSP(editorText) && removeZWSP(state.value) != removeZWSP(editorText))
    ) {
      editorStates.delete(id_suffix)
      // a newly created item can open with a seeded draft (e.g. a quoted page selection) in
      // editorText while its saved text stays the bare scaffold, or an unmounted item editor can
      // remount after a remote merge/conflict changed `text` under a kept draft: seed the textarea
      // and backdrop from editorText on mount without touching text, so unsaved() stays true until
      // saved or discarded (the MindBox keeps syncText = true and leaves editorText '')
      if ((!syncText ? editorText != null : !!editorText) && removeZWSP(editorText) != removeZWSP(text)) {
        textarea.value = insertZWSP(editorText)
        editorText = textarea.value
        updateTextDivs()
      }
    } else {
      textarea.value = state.value
      textarea.setSelectionRange(state.selectionStart, state.selectionEnd, state.selectionDirection)
      // the overlay follows the value (as after an input), and the caret's marks the selection as
      // it is put back: drawn before it, they were those of the text's end
      updateTextDivs()
      // as setSelection (Safari can focus on a selection change), unconditional where setSelection blurs
      // only an element that was not focused before: the same for a fresh element; the focus is resumed below
      textarea.blur()
      // the entry's focus is the destroyed editor's own at its destroy, settled a microtask after it by its
      // blur handler on Chromium (see there), whose microtask runs before this one. no scroll: the layout
      // scrolls to the caret itself (restoreItemEditor in index.svelte)
      queueMicrotask(() => {
        editorStates.delete(id_suffix)
        if (state.focused && textarea) textarea.focus({ preventScroll: true })
      })
    }
  })
  function onCompositionStart() {
    composing = true
    ownCaretEnabled = false
    clearOwnCaret()
    onCompositionChange(true)
  }
  function onCompositionEnd() {
    composing = false
    ownCaretEnabled = ownCaretMode !== 'off'
    editorText = insertZWSP(textarea.value)
    onCompositionChange(false, textarea.value)
    if (textarea) editorText = insertZWSP(textarea.value)
    updateTextDivs()
  }

  function syncTextareaValue(node: HTMLTextAreaElement, params: { sync: boolean; text: string }) {
    let lastText = params.text
    node.value = insertZWSP(params.text)
    return {
      update(next: { sync: boolean; text: string }) {
        if (next.text === lastText) return
        lastText = next.text
        if (next.sync) {
          const val = insertZWSP(next.text)
          if (node.value !== val) node.value = val
        }
      },
    }
  }

  onDestroy(() => {
    buttonTouch?.destroy()
    unsubOwnCaret?.()
    clearOwnCaret()
    document.removeEventListener('selectionchange', onSelectionChange)
    if (composing) {
      composing = false
      const value = textarea?.value
      queueMicrotask(() => onCompositionChange(false, value))
    }
    // the textarea's state for an editor created in this one's place (editorStates): the element is out of
    // the document by now and keeps its value and selection; `focused` is this editor's own, false on
    // Chromium once its removal blur has run (the blur handler's microtask settles it), true on a browser
    // that fires no blur for a removal; editorText is the model's draft as the binding reads it now (a
    // discard's is the saved text already), the second check of the module script
    if (textarea)
      editorStates.set(id_suffix, {
        value: textarea.value,
        selectionStart: textarea.selectionStart,
        selectionEnd: textarea.selectionEnd,
        selectionDirection: textarea.selectionDirection,
        focused,
        editorText,
      })
  })
</script>

<div bind:this={editor} class="editor" class:focused>
  <div class="backdrop" class:focused bind:this={backdrop} on:click={onBackdropClick}>
    <div bind:this={highlights}>{placeholder}</div>
  </div>
  {#if ownCaretActive}
    <div class="own-caret" aria-hidden="true" inert use:attachOwnCaret></div>
  {/if}
  <!-- name="search": on the owner's iPhone the keyboard stopped offering credit cards in the app's text
       boxes once they carried this name (2026-12-17, tried with a reload); Safari reads several AutoFill
       signals and is documented to ignore autocomplete="off" -->
  <textarea
    id={'textarea-' + id_suffix}
    bind:this={textarea}
    use:syncTextareaValue={{ sync: syncText, text }}
    {placeholder}
    on:input={onInput}
    on:keydown={onKeyDown}
    on:keyup={onKeyUp}
    on:copy={onCopy}
    on:paste={onPaste}
    on:compositionstart={onCompositionStart}
    on:compositionend={onCompositionEnd}
    on:focus={() => onFocused((focused = true))}
    on:blur={() => {
      const wasFocused = focused
      clearOwnCaret()
      onFocused((focused = false))
      textarea.style.visibility = '' // hidden again, active element or not (see syncFocusVisibility)
      // a removed textarea blurs too, still connected at the event (Chromium): once the removal shows, note
      // the focus on the state the destroy stashed, for the editor resuming it (editorStates)
      const elem = textarea
      if (wasFocused)
        queueMicrotask(() => {
          const state = elem.isConnected ? null : editorStates.get(id_suffix)
          if (state) state.focused = true
        })
    }}
    autocapitalize="off"
    name="search"
    {spellcheck}
    disabled={!editable}
    class:editable
  ></textarea>
  {#if showButtons}
    <!-- we cancel the click at the parent (.buttons), which works if it doesn't shrink during the click -->
    <div class="buttons" class:focused on:click={cancel}>
      <!-- on:mousedown keeps focus on textarea and generally works better (e.g. allows us to refocus on iOS without going outside of scope of click handler) but we have to cancel subsequent click to avoid side effects (e.g. focus going back to editor after creating a new item) -->
      <div class="button create" data-haptic="tap" use:bindTouchButton={{ enabled: touchButtons, kind: 'create' }} on:mousedown={onCreate}>create</div>
      <div class="button image" data-haptic="tap" on:mousedown={onImage}>+img</div>
      <div class="button clear" class:clearable={text.length} data-haptic={text.length ? 'tap' : 'off'} use:bindTouchButton={{ enabled: touchButtons, kind: 'clear' }} on:mousedown={onClear}>clear</div>
    </div>
  {/if}
</div>

<!-- update editor on window resize (height changes due to text reflow) -->
<svelte:window on:resize={updateTextDivs} on:focus={syncFocusVisibility} />

<!-- update editor on window resize (height changes due to text reflow) -->
<style>
  .editor {
    position: relative;
    width: 100%;
    cursor: text;
  }
  .backdrop,
  textarea {
    font-family: 'JetBrains Mono', monospace;
    font-weight: 300;
    font-size: 14px;
    line-height: 24px;
    caret-color: red;
    overflow: hidden;
    word-break: break-word; /* default for textarea */
  }
  /* .editor:has(span.link) :is(.backdrop, textarea) {
    word-break: break-all;
  } */

  .backdrop {
    /* color: transparent; */
    color: #ddd;
    width: 100%;
    background: #111;
    width: 100%;
    padding: 10px;
    border-radius: 4px;
    border: 1px dashed #444;
    box-sizing: border-box;
    white-space: pre-wrap;
    opacity: 0.9;
  }
  .editor.focused > .backdrop {
    background: #171717;
    border: 1px solid #444;
    opacity: 1;
  }
  textarea {
    position: absolute;
    top: 0;
    background: transparent;
    color: transparent;
    width: 100%;
    margin: 0;
    padding: 10px;
    outline: none;
    border-radius: 0;
    border: 1px solid transparent;
    padding-bottom: 0;
    box-sizing: border-box;
    display: block; /* removed additional space below, see https://stackoverflow.com/a/7144960 */
    resize: none;
    visibility: hidden; /* see onBackdropClick for comments */
  }
  /* keep inner text width at (N + 0.5)ch on both layers so per-run subpixel rounding
     in .backdrop never wraps a full line earlier than textarea; separate from padding: 10px
     above so CSS minification does not fold mod() into the shorthand and drop fallback padding */
  .backdrop,
  textarea {
    padding-right: 10px;
    padding-right: calc(10px + mod(100% - 22px - 0.5ch, 1ch));
  }
  .editor.focused > textarea {
    visibility: visible; /* see onBackdropClick for comments */
  }
  .own-caret {
    position: absolute;
    display: none;
    width: 2px;
    background: red;
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
  }
  .own-caret:global([data-paint]) { display: block; }
  .own-caret:global([data-paint="solo"]) + textarea:focus { caret-color: transparent !important; }
  :global(html.invert) .own-caret {
    background: #0ff;
  }
  textarea:not(.editable) {
    cursor: auto; /* better for selection */
  }

  /* NOTE: increase selection transparency to allow backdrop highlights to show through */
  textarea::selection {
    color: transparent;
    background: rgb(255, 0, 0, 0.25);
  }
  textarea::-moz-selection {
    color: transparent;
    background: rgb(255, 0, 0, 0.25);
  }
  .buttons {
    position: absolute;
    top: -30px; /* -15px (touches browser bar), -15 for additional padding */
    right: -2px;
    color: black;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    font-size: 15px;
    font-weight: 600;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
    border-radius: 5px;
    overflow: hidden;
  }
  .button {
    height: 23px;
    padding: 0 8px;
    padding-top: 15px;
    display: inline-flex;
    background: #999;
    cursor: pointer;
    align-items: center;
  }
  .button:not(:first-child) {
    border-left: 1px solid black;
  }
  .create {
    background: #7a7;
  }
  .clear:not(.clearable) {
    /* NOTE: display: none leaks click on "create" to #header as create button moves right */
    /* display: none; */
    background: #666;
    cursor: not-allowed;
  }
  .buttons:not(.focused) .image {
    display: none;
  }
  /* disable +img for now, seems unnecessary at the top */
  .image {
    display: none;
  }

  .editor > .backdrop :global(mark) {
    /* color: transparent; */
    background: #999;
    font-weight: 600; /* 500 looks light for Menlo w/ white background */
    border-radius: 4px;
    padding: 0 2px;
    margin: 0 -2px;
    cursor: pointer;
  }
  .editor > .backdrop :global(a) {
    color: #468;
  }
  .editor > .backdrop :global(.block) {
    background: rgba(0, 0, 0, 0.5);
    border-radius: 4px;
    padding: 1px;
    margin: -1px;
  }
  .editor > .backdrop :global(.inert-region) {
    /* machine text, visibly DEAD while editing (reviews 177-178 §4.2): dimmed via the
       existing backdrop overlay; the span's textContent is exactly the raw region */
    opacity: 0.55;
  }
  .editor > .backdrop :global(.inert-region.inert-invalid) {
    /* every claimed candidate WITHOUT a value (unclosed, unframed, noncanonical) --
       the objectively knowable warning states only, no early-close detector */
    opacity: 0.8;
    background: rgba(255, 180, 60, 0.12);
    text-decoration: underline wavy rgba(255, 180, 60, 0.6);
  }
  .editor > .backdrop :global(.block-delimiter) {
    color: #666;
  }
  .editor > .backdrop :global(:is(span.code, span.math)) {
    background: rgba(0, 0, 0, 0.5);
    padding: 2px 0; /* no overhang since delimited anyway */
    margin: -2px 0;
    border-radius: 4px;
  }
  .editor > .backdrop :global(.macro) {
    background: rgba(0, 0, 0, 0.5);
    border-radius: 4px;
  }
  .editor > .backdrop :global(.macro .macro-delimiter) {
    color: #89bdff; /* same as hljs-tag and also indicative of macroed/scripted/run/etc (blue) */
  }
  .editor > .backdrop :global(span.title) {
    padding: 2px 4px; /* overhang is fine since titles are on their own lines */
    margin: -2px -4px;
    background: rgba(255, 255, 255, 0.1);
    /* background: rgba(0, 0, 0, 0.9); */
    border-radius: 4px;
    font-weight: 700;
  }
  .editor > .backdrop :global(span.link) {
    padding: 2px 0; /* same as span.code, no overhang to avoid overlapping adjacent text */
    margin: -2px 0;
    /* background: #222; */
    background: rgba(0, 0, 0, 0.5);
    border-radius: 4px;
    color: #57b;
  }
  .editor > .backdrop :global(span.link > span.link) {
    color: #888;
    background: transparent;
  }
  .editor > .backdrop :global(.section) {
    border: 1px dashed #444;
    margin: -1px -5px;
    padding: 0 4px;
  }
  .editor > .backdrop :global(.section.agent) {
    border: none;
    margin: 0 -4px;
    background: #222;
  }
  /* .editor > .backdrop :global(.section-delimiter) {
    color: #666;
  } */
  .editor.focused > .backdrop :global(span.highlight.matched) {
    color: black;
    background: #9f9;
    /* border: 1px solid #9f9; */
    box-sizing: border-box;
    border-radius: 4px;
  }
  .editor.focused > .backdrop :global(span.highlight.unmatched) {
    color: black;
    background: #f99;
    /* border: 1px solid #f99; */
    box-sizing: border-box;
    border-radius: 4px;
  }

  .editor > .backdrop :global(.hljs-comment a) {
    color: #666; /* since not clickable in editor */
  }

  /* adapt to smaller windows/devices */
  @media only screen and (max-width: 600px) {
    .backdrop,
    textarea {
      font-size: 11px;
      line-height: 20px;
    }
  }
</style>
