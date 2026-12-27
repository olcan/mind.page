<script lang="ts">
  const isClient = typeof window !== 'undefined'
  // active scroll container and its scroll-event target, captured once per document from the
  // pre-mount trial state settled in +page.js (default: Body, both document.body; retained-height
  // Page trial: document.scrollingElement / html and viewport scroll events on window). exported as
  // window._scroller beside _scroll_to with zero per-scroll storage, style, or geometry lookups.
  // keep the body height read in scrollTo, focus guards, offsetParent walk terminator, and overlay
  // mounts on document.body
  const scrollerTrial = isClient ? getScrollerTrialState() : BODY_SCROLLER_STATE
  const pageScrollMode = isClient && scrollerTrial.mode === 'page'
  let scrollerRemembered = isClient && pageScrollMode && isScrollerRemembered()
  let scrollerBodyReason = isClient && !pageScrollMode ? getScrollerBodyReason() : null
  let staleScrollerLabels: string[] | null = null
  const scroller: HTMLElement | null = isClient
    ? pageScrollMode
      ? ((document.scrollingElement as HTMLElement | null) ?? document.documentElement)
      : document.body
    : null
  const scrollEventTarget: EventTarget | null = isClient ? (pageScrollMode ? window : scroller) : null
  // import firebase via client.ts (can also be via server.ts if preloading used again)
  const firebase = globalThis.firebase
  const {
    getAuth,
    onAuthStateChanged,
    GoogleAuthProvider,
    signInWithPopup,
    signInWithRedirect,
    signInWithCredential,
    getRedirectResult,
  } = firebase?.auth ?? {}
  const signInConfig: SignInConfig =
    isClient && firebase?.signInConfig ? firebase.signInConfig : { authDomain: '', trial: null }
  const signInTrialLabel = signInConfig.trial
    ? `Sign-in trial: ${signInConfig.trial === 'redirect' ? 'redirect' : 'own-host popup'}${isClient && signInConfig.authDomain === location.hostname ? ` (${signInConfig.authDomain})` : ''}`
    : ''
  const {
    getFirestore,
    collection,
    doc,
    getDoc,
    getDocs,
    getDocFromServer: rawGetDocFromServer,
    getDocsFromServer: rawGetDocsFromServer,
    setDoc: rawSetDoc,
    addDoc: rawAddDoc,
    updateDoc: rawUpdateDoc,
    deleteDoc: rawDeleteDoc,
    deleteField,
    runTransaction,
    query,
    where,
    orderBy,
    limit,
    startAfter,
    serverTimestamp,
    onSnapshot,
    onSnapshotsInSync,
    waitForPendingWrites,
    terminate,
    clearIndexedDbPersistence,
  } = firebase?.firestore ?? {}
  // unsettled Firestore writes and server-only reads of this page (the wake nudge holds any stream
  // restart while non-zero so a teardown cannot replay a write over another writer or fail a read).
  // `runTransaction` is not counted: it uses standalone REST RPCs, not the Listen/Write streams.
  // `rawSetDoc` (updateInstance heartbeat: this tab's own record, harmless if replayed) and
  // `rawGetDocFromServer` (the nudge's / probe's own read) stay unwrapped by design
  let serverOpsInFlight = 0
  const trackServerOp =
    <F extends (...args: any[]) => Promise<any>>(fn: F | undefined) =>
    ((...args: any[]) => {
      serverOpsInFlight++
      let p: Promise<any>
      try {
        p = fn!(...args)
      } catch (e) {
        serverOpsInFlight--
        throw e
      }
      const done = () => {
        serverOpsInFlight--
      }
      void p.then(done, done)
      return p
    }) as F
  const getDocFromServer = trackServerOp(rawGetDocFromServer)
  const getDocsFromServer = trackServerOp(rawGetDocsFromServer)
  const setDoc = trackServerOp(rawSetDoc)
  const addDoc = trackServerOp(rawAddDoc)
  const updateDoc = trackServerOp(rawUpdateDoc)
  const deleteDoc = trackServerOp(rawDeleteDoc)
  const { getStorage, ref, uploadBytes, getBlob } = firebase?.storage ?? {}

  const _ = globalThis['_'] // imported in client.ts
  import { Jumper } from 'svelte-loading-spinners'
  import Modal from '../components/Modal.svelte'
  import { eventKey } from '../event_key'
  import { stripAttrToken } from '../item_attr'
  import { itemMarks } from '../item_marks'
  import { itemMetaEqual, parseItemMeta, type ItemMeta } from '../item_meta'
  import { preserveExpandedHideIndex } from '../hide_index'
  import { comparePinTerm } from '../pin_sort'
  import { plainQuote } from '../plain_quote'
  import { scrollOffset } from '../scroll_offset'
  import { parseZoomValue, type ZoomValue } from '../zoom_value'
  import { parseWikiLinksConfig, wikiLinkHtml, wikiLinkRegExp } from '../wiki_links'
  import {
    HIDDEN_UNSAVED_ENTRY,
    hasChangedAttrs,
    hasPendingItemWrite,
    hasUnsavedAttr,
    reloadQuestion,
    topBoxCopyState,
    unsavedCopyText,
    unsavedListHtml,
    unsavedName,
    unsavedNotice,
    type UnsavedEntry,
  } from '../unsaved_list'
  import {
    departedShareKeys,
    invalidateFixedWithdrawal,
    isOwnPendingAdded,
    pruneShareKeys,
    shareTagKeys,
    shouldClearShareLostToken,
    submitWithFixedWithdrawal,
  } from '../share_tags'
  import { createLastChangeController, findPreviousCopy, type LastChangeView } from '../last_change'
  import {
    NATIVE_PUSH_BADGE_EVENT, NATIVE_PUSH_EVENT, NATIVE_PUSH_TAP_EVENT, PUSH_MESSAGES,
    createNativePushController, formatPushStatus, parsePushCommand, readNativePushBridge,
    type PushTapTargetResult,
  } from '../native_push'
  import { createShellSwipeController, type NavigationLike, type RouteSwipeRefusal, type SwipeCueView } from '../shell_swipe'
  import { createShellSwipeDiag } from '../shell_swipe_diag'
  import {
    HAPTICS_MESSAGES, createHapticGlobal, installHaptics, parseHapticsCommand,
    postHaptic, readHapticsPreference, writeHapticsPreference,
  } from '../haptics'
  import Editor from '../components/Editor.svelte'
  import Item from '../components/Item.svelte'
  export let items = []
  export let server_error = null // error from server?
  export let server_warning = null // warning from server?
  export let server_name
  export let server_ip
  export let client_ip
  let user = null
  let deletedItems = []
  let deletedSavedIds = new Set<string>()
  let mindboxComposing = false
  let selectingNativeTap = false
  let editingItems = []
  let focusedItem = -1
  let editorFocused = false
  let focused = false
  let focus_time = 0
  let signedin = false
  let admin = false
  let anonymous = false
  let readonly = false
  let url_fragment = isClient ? decodedFragment(location.hash) : null // a malformed one names nothing
  let url_params = isClient ? Object.fromEntries(Array.from(new URL(location.href).searchParams.entries())) : null
  let fixed = !!url_params?.shared
  let shared_key = url_params?.shared?.replace(/^\w+\//, '')
  let sharer = url_params?.shared?.match(/^(\w+)\//)?.pop() // may be set to user.uid later
  let sharer_name // fetched via /user/<uid> once sharer uid is determined
  // a shared page runs its OWNER's item code (macros, _init, commands) in this origin; for a
  // visitor signed in to their own account that code could reach the visitor's stored secret,
  // foreign shared pages are served from an isolated origin instead (see sharedOriginRedirect)
  // NOTE: a sign-in gesture started on a foreign shared page is NOT auto-resumed after the
  // navigation. a programmatic call carries no user activation and would simply be popup-blocked;
  // the visitor lands on a clean first-party page and clicks sign in there, which is also the
  // only way the gesture is genuinely theirs

  let sharer_short_name
  // let spinnerSize = isClient ? Math.max(60, Math.min(innerWidth, innerHeight) * 0.2) : 0 // resized in checkLayout
  const startupZoom = isClient ? localStorage.getItem('mindpage_zoom') : null
  const hasStartupZoom = !!startupZoom
  let zoom: ZoomValue | null = parseZoomValue(startupZoom)
  let inverted = isClient && localStorage.getItem('mindpage_inverted') == 'true'
  let narrating = isClient && localStorage.getItem('mindpage_narrating') != null
  let green_screen = isClient && localStorage.getItem('mindpage_green_screen') == 'true'
  if (isClient) window['_green_screen'] = green_screen
  let intro = narrating // larger centered narration window
  let modal
  let resolveModalReady: (() => void) | null = null
  const modalReady = new Promise<void>(resolve => { resolveModalReady = resolve })

  let evalStack = []
  let replay_log: any[] | null = null
  function busyItemLabel(id: string): string {
    const it = items[indexFromId.get(id)]
    if (it?.labelUnique && typeof it.labelText == 'string' && typeof it.label == 'string' && it.label)
      return labelTextOf(it.labelText, it.label)
    return 'id:' + id
  }
  // Dedicated diagnostic destination: writes directly to saved native warn (single plain-text arg)
  // and consoleRecord, bypassing consoleLog so item write_log()/get_log() never copy diagnostic
  // lines or item names into item text/history. Queues via replay_log during startup to keep order
  // and uid ownership.
  function warnDiagnostic(line: string) {
    try {
      const nativeWarn = typeof console['_warn'] == 'function' ? console['_warn'] : console.warn
      nativeWarn.call(console, line)
    } catch {}
    try {
      if (replay_log) replay_log.push({ diagnostic: true, time: Date.now(), line, uid: user?.uid ?? null })
      else consoleRecord.push(Date.now(), 'warn', null, line, user?.uid)
    } catch {}
  }
  const busyNow = () => (typeof performance != 'undefined' ? performance.now() : Date.now())
  const dialogTimer = createDialogTimer(busyNow)
  const busyRecord = createBusyRecord({
    now: busyNow,
    warn: warnDiagnostic,
    isHidden: () => typeof document != 'undefined' && document.visibilityState != 'visible',
    boxMs: dialogTimer.ms,
  })
  function withBusy<T>(label: string, fn: () => T): T {
    busyRecord.start(label)
    try {
      return fn()
    } finally {
      busyRecord.end()
    }
  }
  function addLineNumbers(code) {
    let lineno = 1
    return code
      .split('\n')
      .map(line => `/*${lineno++}*/ ${line}`)
      .join('\n')
  }

  // clear *_output & remove *_log blocks before a run (candidate-safe, reviews 149 §2,
  // 151 §3): stale artifacts are re-generated by the run, and the block primitives run
  // over the grammar view so a candidate's nested _output/_log openers survive exactly
  function clearRunArtifacts(text: string): string {
    return editInertText(text, g => removeBlock(clearBlock(g, '\\w*?_output'), '\\w*?_log'))
  }

  function update_dom() {
    return new Promise(resolve => {
      // 'tick' first to ensure svelte update
      tick().then(() => {
        // skip animation frame to ensure DOM is updated for running=true
        // (otherwise only option is an arbitrary delay since polling DOM does not work)
        // (see https://stackoverflow.com/a/57659371 and other answers to that question)
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      })
    })
  }

  // returns item with name (unique label)
  // returns null if missing, or if multiple items match label
  // logs errors to console.error unless second argument (silent) is true
  // second argument can also be object for more readability
  // additional arguments are for internal use
  function _item(name: string, silent: any = false, read_only = undefined, default_read_only_id = undefined): any {
    if (!name) return null // missing
    if (typeof silent == 'object') ({ silent = false, read_only, default_read_only_id } = silent)
    let item
    if (name.startsWith('#')) {
      // item is specified by unique label (i.e. name)
      const ids = idsFromLabel.get(name.toLowerCase())
      if (!ids || ids.length == 0) {
        if (!silent) console.error(`_item '${name}' not found`)
        return null
      } else if (ids.length > 1) {
        if (!silent) console.error(`_item '${name}' is ambiguous (${ids.length} items)`)
        return null
      }
      item = items[indexFromId.get(ids[0])]
    } else {
      // item is specified by id, with optional id: prefix to be dropped
      let id = name.startsWith('id:') ? name.substring(3) : name
      id = tempIdFromSavedId.get(id) ?? id // convert temporary id
      const index = indexFromId.get(id)
      if (index === undefined) {
        if (!silent) console.error(`_item '${name}' not found`)
        return null
      }
      item = items[index]
    }
    read_only ??= item.id == default_read_only_id
    return Object.freeze(new _Item(item.id, read_only)) // defined below
  }

  // same as _item, but for existence checks, and allows multiple matches
  function _exists(name: string, allow_multiple = true): any {
    if (!name) return false
    if (name.startsWith('#')) {
      // item is specified by unique label (i.e. name)
      const ids = idsFromLabel.get(name.toLowerCase())
      return allow_multiple ? ids?.length > 0 : ids?.length == 1
    } else {
      // item is specified by id, with optional id: prefix to be dropped
      let id = name.startsWith('id:') ? name.substring(3) : name
      id = tempIdFromSavedId.get(id) ?? id // convert temporary id
      const index = indexFromId.get(id)
      return index !== undefined
    }
  }

  const WRITE_CONFIRM_BLOCK_LENGTH = 256 * 1024
  const WRITE_CONFIRM_WHOLE_LENGTH = 512 * 1024

  // creates a new item with the given text and options
  // third argument (attr) is used internally for installed and shared items
  // default mindbox_text == undefined maintains existing mindbox text, sensible for programmatic creation
  // use mindbox_text == '' to force clear, sensible for item creation via commands (as in handleCommandReturn)
  // use mindbox_text == null to let onEditorDone (including any handled command) determine mindbox text
  // use emulate_button == true to emulate "create" button behavior
  // use return_alerts == true to return alert message strings (useful for background calls)
  function _create(
    text = '',
    {
      run = false,
      save = true,
      edit = false,
      history = false,
      command = false,
      mindbox_text = undefined,
      emulate_button = false,
      return_alerts = false,
      install_token = null,
    } = {},
    attr = null
  ) {
    if (emulate_button) {
      history = true
      command = true
      mindbox_text = null // maintain text determined by onEditorDone
    }

    // disable scrolling during creation unless emulating create button
    const wasScrollingDisabled = disableScrollingOnLayout
    if (!emulate_button) disableScrollingOnLayout = true

    // save mindbox text to be restored (or set) below
    const prevEditorText = editorText
    if (mindbox_text !== null) {
      ignoreEditorChanges = true // ignore changes to editor from onEditorDone (e.g. by commands handled synchronously)
      mindbox_text ??= editorText
    }

    // trigger onEditorDone, which may return a promise, an item, or a string on error (if return_alerts==true)
    const item = onEditorDone(
      text,
      history ? {} : null, // null event disables key handling, history, etc
      false, // not cancelled
      !!run, // run?
      !!save, // save?
      edit == true, // edit? (true/false only, null requires keyboard event)
      attr, // used internally for installed and shared items
      !command, // ignore command unless command truthy
      return_alerts, // return alert messages? (instead of display in alert dialog)
      true,
      null,
      install_token // in-memory GitHub token for /_install and /_update (never in command text)
    )

    // restore (or set) mindbox text; if item creation was refused immediately (undefined/alert string),
    // leave the box as it was (a deferred naming-dialog promise keeps the prior mindbox_text handling)
    if (mindbox_text !== null) {
      ignoreEditorChanges = false // re-enable changes to editor
      if (!command && (item == null || typeof item == 'string')) {
        editorText = prevEditorText
      } else {
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange(mindbox_text)
      }
    }

    // restore scrolling to original state
    disableScrollingOnLayout = wasScrollingDisabled

    return item
  }

  // _items returns any number of matches, most recent first
  function _items(label: string = '') {
    let ids
    if (label) {
      // try label as name (unique label or id)
      const item = _item(label, { silent: true })
      if (item) return [item]
      // return any ids for non-unique label
      ids = idsFromLabel.get(label.toLowerCase())
    } else {
      // return all items
      ids = items.map(item => item.id)
    }
    if (!ids) return []
    if (ids.length == 1) return [_item(ids[0])]
    return _.sortBy(
      ids.map(id => _item(id)),
      item => -item.time
    )
  }

  // _labels returns labels in use, optionally filtered by selector (label,ids):boolean
  function _labels(selector = null) {
    if (!selector) return Array.from(idsFromLabel.keys())
    let matches = []
    for (const [label, ids] of idsFromLabel.entries()) if (selector(label, ids)) matches.push(label)
    return matches
  }

  // _sublabels returns all labels (in use) that are nested under given parent label
  function _sublabels(parent: string) {
    let prefix = parent
    if (!prefix.startsWith('#')) prefix = '#' + prefix
    if (!prefix.endsWith('/')) prefix = prefix + '/'
    return _labels(label => label.length > prefix.length && label.startsWith(prefix)).map(label =>
      label.slice(prefix.length)
    )
  }

  // _modal shows a modal dialog
  function _modal(content, options = {}) {
    return modal.show(_.merge(typeof content == 'string' ? { content } : content, options))
  }

  // _modal_close closes/cancels all modals or specified modal w/ optional output
  function _modal_close(promise = undefined, output = undefined) {
    return modal.close(promise, output)
  }

  // _modal_update updates an existing modal w/ given options
  function _modal_update(promise, content, options = {}) {
    return modal.update(promise, _.merge(typeof content == 'string' ? { content } : content, options))
  }

  // _modal_visible returns true if specified (or any) modal is visible
  function _modal_visible(promise = undefined) {
    return modal.visible(promise)
  }

  // _delay is just setTimeout wrapped in a promise
  function _delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
  }

  // note globalThis.hostname should be defined on server (see server.ts)
  const hostname = globalThis.hostname || canonicalizeHost(location.hostname)
  const hostdir = getHostDir(hostname)

  // define window properties and functions
  if (isClient) {
    Object.defineProperty(window, '_user', {
      get: () =>
        !user
          ? null
          : {
              email: user.email,
              name: user.displayName?.match(/^\S*/)[0] || user.email,
              full_name: user.displayName || user.email,
              image_url: user.photoURL,
              image: user.photoURL // an account without a photo (emulator, some providers) has none
                ? `<img src="${user.photoURL}" style="width:20px;height:20px;border-radius:50%">`
                : '',
              uid: user.uid,
              items: items.length,
              total_text_length: textLength,
              oldest_item_time: oldestTime,
              oldest_item_time_string: oldestTimeString,
            },
    })
    Object.defineProperty(window, '_readonly', { get: () => readonly })
    Object.defineProperty(window, '_shared_origin', { get: () => isSharedOrigin(hostname) })
    Object.defineProperty(window, '_stack', { get: () => evalStack.slice() }) // return copy not reference
    Object.defineProperty(window, '_this', { get: () => _item(evalStack[evalStack.length - 1]) })
    Object.defineProperty(window, '_that', { get: () => _item(evalStack[0]) })
    Object.defineProperty(window, '_focused', { get: () => focused })
    Object.defineProperty(window, '_focus_time', { get: () => focus_time })
    Object.defineProperty(window, '_dialog_ms', { get: () => dialogTimer.ms() })
    window['_focus'] = requestAppFocus
    Object.defineProperty(window, '_instance', { get: () => instance })
    Object.defineProperty(window, '_instance_id', { get: () => instanceId })
    Object.defineProperty(window, '_instances', { get: () => instances })
    Object.defineProperty(window, '_primary', { get: () => primary })
    Object.defineProperty(window, '_history', { get: () => sessionStateHistory.toArray() }) // sparse, by index
    Object.defineProperty(window, '_history_index', { get: () => sessionStateHistoryIndex })
    Object.defineProperty(window, '_history_update_pending', { get: () => historyUpdatePending || stopWork.length > 0 }) // the scroll listener's write, or any kept through a stop's return (tests)
    Object.defineProperty(window, '_popstate_scroll_pending', { get: () => popStateScrollPending }) // a traversal's restore has yet to scroll (tests)
    Object.defineProperty(window, '_editor_change_pending', { get: () => editorChangePending }) // the query's debounce (tests)
    Object.defineProperty(window, '_mindbox_history', { get: () => sessionHistory })
    Object.defineProperty(window, '_mindbox_history_index', { get: () => sessionHistoryIndex })
    window['_mindboxTerms'] = (text: string) => parseSearch(text).terms
    window['_item'] = _item
    window['__item'] = item // internal item(...) function (for debugging or advanced uses only)
    // internal item array and other state (for debugging or advanced uses only)
    Object.defineProperty(window, '__items', { get: () => items })
    Object.defineProperty(window, '__toggles', { get: () => toggles })
    Object.defineProperty(window, '__hideIndex', { get: () => hideIndex })
    Object.defineProperty(window, '__rendered', { get: () => rendered }) // initial rendering done?
    Object.defineProperty(window, '__layoutCount', { get: () => layoutCount }) // layout passes run
    Object.defineProperty(window, '__layoutPending', { get: () => layoutPending }) // a layout a re-measure triggered, not yet run (tests)
    Object.defineProperty(window, '__layout', { value: () => updateItemLayout() }) // a layout pass on demand (tests: a geometry layout at a chosen moment)
    // hidden-index authority (see hiddenAuthorityUsable), asserted by cache/authority e2e tests
    Object.defineProperty(window, '__hiddenAuthoritative', { get: () => hiddenAuthorityUsable() })
    Object.defineProperty(window, '__fixedRemovalHolds', { get: () => [...fixedRemovalHolds.keys()] })
    // whether this tab holds a SETTLED record under a hidden name and owes it no save: deleteItem's
    // condition for noting the store's cleanup (see runOwedStoreCleanups). e2e rows wait for it,
    // since the server can hold the record before this tab has taken its own write's acknowledgment in
    Object.defineProperty(window, '__hiddenSettled', {
      value: (name: string) => {
        const holder = canonicalHolders(hiddenIndex()).get(name)
        return !!holder && !holder.pending_create && !holder.adopt_id && !hiddenPersistence.owes(name)
      },
    })
    // v1 reader readiness (reviews 85-88): the rollout checklist's per-device observable — true
    // only once this session holds the COMPLETE BOUND state (the v0 secret and the v1 key one
    // establishment produced together)
    Object.defineProperty(window, '__kdfReady', { get: () => kdfSession.current() != null })
    // KDF smoke hook — LOCAL/TEST HOSTS ONLY (the same predicate the emulator connection uses):
    // production pages carry no benchmark surface. the invocation owns its worker and disposes it
    // in `finally` (review 82: no page-lifetime singleton). __kdfSmoke proves the worker path with
    // the CHEAP test parameters and goes when the stage-2 mixed-reader row lands. __kdfBenchmark
    // is GONE: the fleet run is documented in the design (2026-08-27) and the parameters are frozen
    if (['localhost', '127.0.0.1'].includes(location.hostname)) {
      window['__kdfSmoke'] = async () => {
        const owner = createKdfWorker()
        try {
          const key = await owner.derive({
            password: new TextEncoder().encode('test phrase'),
            salt: new Uint8Array(16).fill(7),
            params: { memorySize: 8 * 1024, iterations: 1, parallelism: 1, hashLength: 32 },
          })
          return {
            length: key.length,
            hex: Array.from(key)
              .map(b => ('00' + b.toString(16)).slice(-2))
              .join(''),
          }
        } finally {
          owner.dispose()
        }
      }
    }
    Object.defineProperty(window, '__this', { get: () => item(evalStack[evalStack.length - 1]) })
    window['_items'] = _items
    window['_exists'] = _exists
    window['_create'] = _create
    window['_mindbox_clear'] = () => editor?.clear() ?? false
    window['_haptic'] = createHapticGlobal(window, fixed)
    window['_mindbox_reset'] = resetToTop
    window['_name_item'] = (id: string) => nameItemAsking(id)
    window['_name_item_default'] = (id: string) => nameItemDefault(id)
    window['_selection_quote'] = () => {
      try {
        return plainQuote(selectionQuote())
      } catch {
        return ''
      }
    }
    // item-land seam for the install-time autodep parent decision — ONE implementation (see
    // installTimeAutodepParent): lets #updater close the same runtime-graph edge the app's
    // install loops do when applying item updates. token falls back to the stored github token
    // off the shared origin, like the install command; resolves null when no parent belongs in
    // the closure (not autodep, no prefix, or the parent is unresolvable/ambiguous)
    window['_autodep_parent'] = async ({ label, text, owner, repo, branch, path, token }) => {
      if (!token && !isSharedOrigin(hostname)) token = localStorage.getItem('mindpage_github_token')
      const Octokit = window['Octokit']
      const github = token ? new Octokit({ auth: token }) : new Octokit()
      return installTimeAutodepParent(github, { owner, repo, branch, path }, label, text)
    }
    window['_labels'] = _labels
    window['_sublabels'] = _sublabels
    // item-land seam for the todoer's task commands (see enqueueHiddenDocument)
    window['_enqueue_hidden_document'] = enqueueHiddenDocument
    window['_host'] = hostname
    window['_url_regexp'] = urlRegExp
    window['_block_regexp'] = blockRegExp
    window['_is_local'] = host => canonicalizeHost(host) == 'localhost'
    window['_modal'] = _modal
    window['_modal_close'] = _modal_close
    window['_modal_update'] = _modal_update
    window['_modal_visible'] = _modal_visible
    window['_modal_alert'] = _modal_alert
    window['_modal_confirm'] = _modal_confirm
    window['_modal_prompt'] = _modal_prompt
    window['_delay'] = _delay
    window['_update_dom'] = update_dom
    window['_scroll_to'] = y => scrollTo(y)
    window['_page_top'] = pageTop
    window['_scroller'] = () => scroller
    window['_scroller_mode'] = pageScrollMode ? 'page' : 'body'
    Object.defineProperty(window, '_reader_scroll_seq', { get: () => readerScrollSeq, configurable: true })
    Object.defineProperty(window, '_last_reader_scroll_time', { get: () => lastReaderScrollTime, configurable: true })
    if (pageScrollMode) {
      console.info(
        `scroller mode: page (hideTopEdge=${scrollerTrial.hideTopEdge}, hideModalBackdrop=${scrollerTrial.hideModalBackdrop})`,
      )
    }
    window['_reload'] = reloadOnRequest
    window['_hold_reload'] = holdReload
    window['_encrypt'] = encrypt
    window['_decrypt'] = decrypt
    window['_encrypt_bytes'] = encrypt_bytes
    window['_decrypt_bytes'] = decrypt_bytes
    window['_encrypt_item'] = encryptItem
    window['_decrypt_item'] = decryptItem
    window['_render_item'] = renderItem
    window['_show_last_change'] = (id, options) => lastChangeController.show(id, options)
    window['_prefetch_last_change'] = ids => lastChangeController.prefetch(Array.isArray(ids) ? ids : [])
    window['_parse_tags'] = parseTags
    // wiki links (src/wiki_links.ts; design: the vault's notes/design/wiki_links.md): the
    // account's setting, applied through the setter alone (an item's #_init hook before the
    // first render, its welcome and store-change hooks after; the value lives in that item's
    // global store). The config is validated here, and a CHANGE bumps every item's version, so
    // the html cache, the memoized expansion and any retained element of every item, rendered
    // now or shown later, miss; an equal value changes nothing. Returns the accepted config,
    // null for a clearing, undefined for a refused value (which is kept out)
    window['_wiki_links'] = null
    window['_wiki_links_epoch'] = 0 // the number of applied changes (a witness reads it)
    window['_set_wiki_links'] = (value: unknown) => {
      const config = value == null ? null : parseWikiLinksConfig(value)
      if (value != null && !config) {
        console.error('wiki links: refused config', value)
        return undefined
      }
      if (_.isEqual(config, window['_wiki_links'])) return config
      window['_wiki_links'] = config
      window['_wiki_links_epoch']++
      items.forEach(item => {
        invalidateElemCache(item.id)
        item.version++
      })
      if (processed) items = items // trigger svelte render
      return config
    }
    // the ONE anchor form and the grammar for renderers outside the app (the todoer's rows, the
    // #vault item's cells, the projection renderer): null without the setting or for a refused
    // target, so the caller keeps its text
    window['_wiki_link_html'] = (target: string, text?: string | null, options?: { refs?: boolean }) =>
      wikiLinkHtml(window['_wiki_links'], target, text, options)
    window['_wiki_link_regexp'] = wikiLinkRegExp
    // marks that item code puts left of items' numbers and in their edit menus (src/item_marks.ts):
    // null/undefined clears, a string marks every item with that tooltip, `[defaultTitle, overrides]`
    // marks every item with per-item exceptions, and a plain id -> tooltip map marks those items
    // alone. Replaces the previous call; equal calls notify nothing; changes no ranking, layout
    // measurement or save. The click entry's closure-free no-op default is installed beside it so
    // item code can compose with it at startup in either load order
    window['_set_item_marks'] = (value: unknown) => {
      const changed = itemMarks.set(value)
      if (changed === undefined) console.error('item marks: refused value', value)
      return changed
    }
    window['_set_item_meta'] = (value: unknown) => setItemMeta(value)
    if (!window['_handleItemMarkClick'])
      window['_handleItemMarkClick'] = (_id: string, _e: MouseEvent = null) => {}
    // the vault routing predicate (bridge design §2.1): the TRUSTED framework consults
    // this before any web-provider work and again before web publication -- a vault
    // marker suppresses web dispatch, and an in-flight web run must not publish into a
    // now-vault-routed item. computed from the scanner's grammar view, never resolved
    // item state.
    window['_vault_routed'] = (text: string) => isVaultRouted(text)
    // the safe read-modify-write seam for index-sensitive whole-item rewrites (bridge
    // design §2.3, review 148 §2): the transform runs over the grammar view and the raw
    // vault_result envelopes are restored, so stored-item programs never persist opaque
    // markers or shift indices on a candidate's fake content
    window['_vault_edit'] = (
      text: string,
      transform: (grammarText: string) => string,
      options?: { allowDrop?: boolean }
    ) => editInertText(text, transform, options)
    // the ONE versioned grammar capability (reviews 178 §5.1, 179): an atomically
    // assigned object, so a consumer can never observe a new version with old
    // functions. version 2 = the inert-region grammar. new stored consumers REQUIRE
    // this object (fail closed) instead of probing individual globals; the legacy
    // `_vault_edit`/`_vault_routed` globals above remain as aliases for
    // already-loaded old consumer code only.
    // FALSE until a current server revision of the account has been applied (see
    // markServerConfirmed): item code comparing texts with an external source waits for it
    window['_server_confirmed'] = false
    // the LIVE counterpart (2026-09-26, see src/live_signal.ts): whether the latest items
    // snapshot came from the server (not the cache) AND its application landed. every receipt
    // drops it (a cache receipt: the SDK noticed a dead stream; a server receipt: its changes
    // are not applied yet), and a server receipt's sealed application raises it through the
    // same ordered lease as the confirmation, only while it is still the latest receipt and the
    // ingress runs. the confirmation above stays sticky; item code that writes a store from its
    // copies waits for both (the todoer's housekeeping writers)
    window['_server_current'] = false
    window['_grammar'] = {
      version: 2,
      edit: window['_vault_edit'],
      routed: window['_vault_routed'],
      containsOpaqueMarker,
    }
    window['_write_confirm_length'] = Object.freeze({ whole: WRITE_CONFIRM_WHOLE_LENGTH, block: WRITE_CONFIRM_BLOCK_LENGTH })
    window['_parse_label'] = parseLabel
    window['_replace_tags'] = replaceTags
    window['_resolve_tags'] = resolveTags
    window['_resolve_tag'] = resolveTag
    window['_special_tag'] = isSpecialTag
    window['_extract_block'] = extractBlock
    window['_replace_block'] = (text, type, replacer) => text.replace(blockRegExp(type), replacer)
    window['_stringify'] = stringify
    window['_byte_stringify'] = byte_stringify
    // encoding/decoding/hashing functions
    window['_encode'] = encode
    window['_encode_utf8'] = encode_utf8
    window['_encode_utf8_array'] = encode_utf8_array
    window['_encode_byte_array'] = encode_byte_array
    window['_concat_byte_arrays'] = concatByteArrays
    window['_encode_base64'] = encode_base64
    window['_decode'] = decode
    window['_decode_utf8'] = decode_utf8
    window['_decode_utf8_array'] = decode_utf8_array
    window['_decode_byte_array'] = decode_byte_array
    window['_decode_base64'] = decode_base64
    window['_hash'] = hash
    window['_hash_32_djb2'] = hash_32_djb2
    window['_hash_32_fnv1a'] = hash_32_fnv1a
    window['_hash_32_murmur3'] = hash_32_murmur3
    window['_hash_52_fnv1a'] = hash_52_fnv1a
    window['_hash_64_fnv1a'] = hash_64_fnv1a
    window['_hash_128_murmur3_x64'] = hash_128_murmur3_x64
    window['_hash_128_murmur3_x86'] = hash_128_murmur3_x86
    window['_hash_160_sha1'] = hash_160_sha1
  }

  // private function for looking up item given its id
  // (throws "deleted" error if item has been deleted)
  function item(id: string) {
    if (!id) return null // missing
    const index = indexFromId.get(id)
    if (index === undefined) throw new Error(`item ${id} deleted`)
    return items[index]
  }
  const __item = item // alternative naming in case item is used to refer to a specific item

  const log_levels = ['debug', 'info', 'log', 'warn', 'error']

  // READ MEMO (init_perf, 2026-09-07): a DIRECT typed read (no dependencies, no macro
  // evaluation, no replacement text, no async exclusion) is a pure function of the item's own
  // text, its id and the scalar options, so it is memoized per item under the item's text HASH: a
  // stale scope is dropped whole. a deep read (include_deps) is NOT memoized as a whole under
  // the deephash — it carries the dependencies' text hashes, not their identities, so a
  // dependency replaced by an identical twin (duplicate label, then the original deleted) would
  // keep serving the old `$id` — its dependency part is memoized by depsPrefixMemo below under a
  // key that names each dependency's id and hash, and the item's own part is rebuilt from these
  // direct reads, which keep the expensive part (the comment, test and benchmark stripping of
  // every dependency: about a fifth of the initial render's cpu on a 1600-item corpus, tmp/init_perf).
  // deliberately NOT the item's general `cache` object, whose validate_cache() keeps entries
  // across a hash change; a read must never outlive its text. `window._read_memo` counts hits
  // and misses (the e2e memo row asserts on them)
  const READ_MEMO_OPTIONS = [
    'include_deps',
    'exclude_async_deps',
    'exclude_async',
    'comment_deps',
    'replace_ids',
    'remove_empty_lines',
    'remove_comment_lines',
    'remove_tests_and_benchmarks',
    'remove_hidden',
    'remove_removed',
  ]
  function readMemoKey(type: string, options: object): string {
    const flags = READ_MEMO_OPTIONS.map(key => (options[key] ? '1' : '0')).join('')
    return type + '\u0000' + flags + '\u0000' + String(options['remove_blocks'] ?? '')
  }
  function readMemo(item, hash: number): Map<string, string> {
    if (item.readMemo?.hash !== hash) item.readMemo = { hash, reads: new Map<string, string>() }
    return item.readMemo.reads
  }
  // the counters, exposed to the client page only (the component script also runs for ssr)
  const readMemoStats = { hits: 0, misses: 0 }
  if (typeof window != 'undefined') window['_read_memo'] = readMemoStats

  // the DEPENDENCY part of a TYPED deep read (every dependency's typed read, in order, with its
  // comment line) memoized per dependency list and read options: the key names each dependency
  // with its text hash and async flag, so any dependency edit is a different key, and items that
  // share a dependency list share one string. every evaluation of an item reads its prefix
  // through this (eval → read_deep), so a render of many items over the same dependencies
  // assembles it once; the direct reads it joins are the per-item memo above. whole-item reads
  // (no type) are never memoized: the shared key (readMemoKey) does not distinguish the two
  // meanings of their block selector (remove_blocks as a regex or as a string, see blockRegExp);
  // nor are transient reads (replace_items) and reads that evaluate macros. BUDGET: at most `budget` code units of prefix text (about
  // 8 million: a 1600-item corpus needs 6.5-7.2 million after its init render) and at most
  // DEPS_PREFIX_MEMO_MAX entries; an insertion that would exceed either clears the map first,
  // and a single prefix over the budget is assembled and returned but never stored (oversize).
  // `window._deps_prefix_memo` exposes the counters and the live budget (the e2e memo row
  // lowers it to exercise the clear and the bypass); the map lives in this component's instance
  const DEPS_PREFIX_MEMO_MAX = 1000
  const DEPS_PREFIX_MEMO_CHARS = 8_000_000
  const depsPrefixMemo = new Map<string, string>()
  function depsPrefixKey(item, type: string, options: object): string | null {
    if (!type || options['replace_items'] || options['eval_macros']) return null
    const deps = item.deps.map(id => {
      const dep = _item(id)
      return id + ':' + dep.hash + (dep.deepasync ? 'a' : '')
    })
    return readMemoKey(type, options) + '\u0000' + deps.join(',')
  }
  // hits, misses (assembled), oversize (assembled, not stored), entries and chars (the memo's
  // current size, chars in code units), budget (live)
  const depsPrefixStats = { hits: 0, misses: 0, oversize: 0, entries: 0, chars: 0, budget: DEPS_PREFIX_MEMO_CHARS }
  function depsPrefixStore(key: string, prefix: string): boolean {
    let stored = false
    if (prefix.length > depsPrefixStats.budget) depsPrefixStats.oversize++
    else {
      if (depsPrefixMemo.size >= DEPS_PREFIX_MEMO_MAX || depsPrefixStats.chars + prefix.length > depsPrefixStats.budget) {
        depsPrefixMemo.clear()
        depsPrefixTokens.clear()
        depsPrefixStats.chars = 0
      }
      depsPrefixMemo.set(key, prefix)
      depsPrefixStats.chars += prefix.length
      stored = true
    }
    depsPrefixStats.entries = depsPrefixMemo.size
    return stored
  }
  if (typeof window != 'undefined') window['_deps_prefix_memo'] = depsPrefixStats
  // the memoized dependency part of a typed deep read (see the comment above): the text, its memo
  // key (null when the read is not memoizable) and whether it carries a code macro or a $ token
  // (recorded once per memo key: eval() runs its replacement passes over the item's own part and
  // the code only when it does not); used by read() and eval()
  const PER_EVALUATION_TOKENS = /@\{|\$id|\$name|\$hash|\$deephash|\$cid/
  const DEPS_MARK = '\u0000\u0001deps\u0001\u0000' // stands in for the dependency part while the passes run
  const depsPrefixTokens = new Map<string, boolean>()
  function depsPrefix(item, type: string, options: object): { text: string; key: string | null; tokens: boolean } {
    const key = depsPrefixKey(item, type, options)
    let text = key ? depsPrefixMemo.get(key) : undefined
    let tokens: boolean | undefined = key ? depsPrefixTokens.get(key) : undefined
    if (text !== undefined) depsPrefixStats.hits++
    else {
      const parts = []
      item.deps.forEach(id => {
        const dep = _item(id)
        // NOTE: we allow async dependencies to be excluded so that "sync" items can still depend on async items for auto-updating or non-code content or to serve as a mix of sync/async items that can be selectively imported
        if (options['exclude_async_deps'] && dep.deepasync) return // exclude async dependency chain
        // indicate dependency name in comments for comment_deps (using html) or for certain types of reads
        // note the conditions here should match those below (just outside the for loop)
        if (options['comment_deps'])
          parts.push(`<!-- ${dep.name} -->`) // use html comment
        else if (type.match(/^(?:js|webppl)(?:_|$)/)) parts.push(`/* ${type} @ ${dep.name} */`)
        else if (type.match(/^(?:html)(?:_|$)/)) parts.push(`<!-- ${type} @ ${dep.name} -->`)
        parts.push(dep.read(type, options))
      })
      text = parts.filter(s => s).join('\n')
      if (key) {
        depsPrefixStats.misses++
        if (depsPrefixStore(key, text)) depsPrefixTokens.set(key, (tokens = PER_EVALUATION_TOKENS.test(text)))
      }
    }
    return { text, key, tokens: tokens ?? PER_EVALUATION_TOKENS.test(text) }
  }

  class _Item {
    id: string
    read_only: boolean
    constructor(id, read_only = false) {
      this.id = id
      this.read_only = read_only
      // define _own_ _enumerable_ properties (e.g. for JSON.stringify)
      // https://stackoverflow.com/a/57179513
      for (const property of ['name']) {
        const descriptor = Object.getOwnPropertyDescriptor(_Item.prototype, property)
        const modified_descriptor = Object.assign(descriptor, { enumerable: true })
        Object.defineProperty(this, property, modified_descriptor)
      }
    }
    // getters
    // capability marker for the boolean write-acceptance contract (review 146 §3): the
    // updater fences on this BEFORE any work, so a stale runtime (whose write() returns
    // undefined after side effects) is never called at all. a PROTOTYPE getter, not an
    // instance field: the enumerable own-property surface (see the constructor) is the
    // documented json(_this) shape and must not change
    get write_accepts(): boolean {
      return true
    }
    get name(): string {
      return item(this.id).name
    }
    get label(): string {
      return item(this.id).labelText // case-sensitive label
    }
    get time(): number {
      return item(this.id).time
    }
    get attr(): object {
      return item(this.id).attr
    }
    get text(): string {
      return item(this.id).text
    }
    get length(): number {
      return item(this.id).text.length
    }
    get hash(): number {
      return item(this.id).hash
    }
    get deephash(): number {
      return item(this.id).deephash
    }
    get async(): boolean {
      return item(this.id).async
    }
    get deepasync(): boolean {
      return item(this.id).deepasync
    }
    get index(): number {
      return item(this.id).index
    }
    get position(): number {
      return item(this.id).index + 1
    }
    get tags(): Array<string> {
      return item(this.id).tags
    }
    get tags_raw(): Array<string> {
      return item(this.id).tagsRaw
    }
    get tags_visible(): Array<string> {
      return item(this.id).tagsVisible
    }
    get tags_hidden(): Array<string> {
      return item(this.id).tagsHidden
    }
    get dependencies(): Array<string> {
      return item(this.id).deps
    }
    // the tree's levels above the item, nearest first (labels; a level need not be an item): the
    // textual prefixes with the tag parents of uniquely labeled levels spliced in
    get ancestors(): Array<string> {
      return item(this.id).ancestors ?? []
    }
    // the label of the chat item a hidden tag names as the item's parent in the tree, or null
    get tag_parent(): string | null {
      const parent = item(this.id).tagParent
      return parent ? item(parent).label : null
    }
    get dependents(): Array<string> {
      return item(this.id).dependents
    }
    get running(): boolean {
      return !!item(this.id).running
    }
    set running(running) {
      const _item = item(this.id)
      const change = _item.running != running // change handled below
      countRunning(_item, running) // update running count (and at 0, the end of what the mark showed of the run)
      if (change) {
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange(editorText) // refresh items and layout (running does not affect rank or time)
      }
    }
    get saving(): boolean {
      return !!item(this.id).saving
    }
    get saving_global_store(): boolean {
      const _item = item(this.id)
      if (!_item.savedId) return false // can not save global store until item itself has been saved
      return hiddenPersistence.isSaving('global_store_' + _item.savedId)
    }
    get saved_id(): number {
      return item(this.id).savedId
    }
    get editing(): boolean {
      return item(this.id).editing
    }
    get editable(): boolean {
      return item(this.id).editable
    }
    set editable(editable: boolean) {
      const _item = item(this.id)
      if (_item.editable != editable) {
        _item.editable = editable
        items = items // trigger svelte render
      }
      // also update & save in attr, but async to allow changes to be combined/batched
      this._update_attr_async('editable')
    }

    get pushable(): boolean {
      return item(this.id).pushable
    }
    set pushable(pushable: boolean) {
      const _item = item(this.id)
      if (_item.pushable != pushable) {
        _item.pushable = pushable
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange(editorText) // trigger re-ranking since pushability can affect it
      }
      // TRANSIENT, never saved: the pusher establishes it at welcome (after the corpus is
      // server-confirmed) and maintains it in-tab. Saving on mark rewrote the whole item, and a
      // mark decided on cache-served (stale) text then overwrote a newer revision (2026-09-07)
    }

    get shared(): object {
      return item(this.id).shared
    }

    // one-shot transition flag: true during the local _on_item_change turn right after key-removal
    // pruning cleared the last sharing grant, so #sharer can delete tracked public images locally
    get _share_lost(): boolean {
      return !!item(this.id).shareLostToken
    }

    // share item under key (unique at user level) at index (or no index if hidden)
    share(key, index) {
      if (!key) throw new Error('sharing key is required')
      // note besides alphanumeric characters we only allow dashes since those are also ok in tag names
      if (typeof key !== 'string' || !key.match(/^[\w-]+$/)) throw new Error('sharing key must be alphanumeric string')
      if (key.length > 128) throw new Error('sharing key too long (>128 chars)')
      if (index !== undefined)
        if (!Number.isInteger(index) || index < 0) throw new Error('sharing index must be integer >= 0')
      const _item = item(this.id)
      delete _item.shareLostToken
      if (_item.pendingShareRemovals?.delete(key) && _item.pendingShareRemovals.size === 0)
        delete _item.pendingShareRemovals
      _item.shared ??= {}
      _item.shared.keys ??= []
      if (!_item.shared.keys.includes(key)) _item.shared.keys.push(key)
      if (index !== undefined) {
        _item.shared.indices ??= {}
        _item.shared.indices[key] = index
      }
      // also update & save in attr, but async to allow changes to be combined/batched
      this._update_attr_async('shared')
    }

    // unshare item under key (unique at user level)
    unshare(key) {
      if (!key) throw new Error('sharing key is required')
      if (typeof key !== 'string') throw new Error('sharing key must be string')
      const _item = item(this.id)
      if (!_item.shared?.keys) return
      _.pull(_item.shared.keys, key)
      delete _item.shared.indices?.[key]
      if (_.isEmpty(_item.shared.indices)) delete _item.shared.indices // for consistency w/ share
      if (!_item.shared.keys.length) _item.shared = null // no longer shared
      // also update & save in attr, but async to allow changes to be combined/batched
      this._update_attr_async('shared')
    }

    // dispatch task to update to this.attr[prop] iff it differs from this[prop]
    // note dispatch allows changes to be combined, batched, cancel out, etc
    // note changes can happen in both directions, e.g. remote changes to this.attr[prop] -> this[prop]
    _update_attr_async(prop) {
      // console.debug('dispatching _update_attr_async', prop)
      this.dispatch_task('_update_attr_async.' + prop, () => {
        if (!_exists(this.id)) return // item deleted, just cancel
        const _item = item(this.id)
        if (hasFixedRemovalHold(_item)) return // never stage/save stale attributes while removal hold is active
        // HELD until the corpus is SERVER-CONFIRMED (attrSaveStep in src/welcome.ts): the save
        // below writes the whole item, and from a cache-served corpus that rewrote a stale text
        // over the server's newer revision (2026-09-07); a welcome fallback (offline, timeout)
        // does not release it. the in-memory value already drives the ui meanwhile. a held turn
        // must leave `attr` and its container untouched: initializing a null map here made an
        // unchanged item look dirty to discardEdits, which then saved the cached text
        const step = attrSaveStep({
          confirmed: !!window['_server_confirmed'],
          current: this[prop],
          stored: _item.attr?.[prop],
          equal: _.isEqual,
        })
        if (step == 'retry') return 250 // poll again
        if (step == 'save') {
          _item.attr ??= {}
          _item.attr[prop] = _.cloneDeep(this[prop])
          itemAttrChanged(this.id, false /* remote */) // invoke _on_attr_change on item or listeners
          // console.debug('saving in _update_attr_async', prop)
          if (!this.editing) saveItem(this.id) // skip save if editing, to allow better user control over timing of saves while editing (see onItemSave), as long as we detect/save attribute changes in onItemEditing
        }
      })
    }

    get elem(): HTMLElement {
      // NOTE: we return the super-container as it is available even when editing
      // return document.getElementById("item-" + this.id);
      return document.getElementById('super-container-' + this.id)
    }

    // default log options for write_log, reset in each eval w/ 'run' trigger
    get log_options(): object {
      const _item = item(this.id)
      return (_item.log_options ??= {})
    }

    // general-purpose key-value store with session/item lifetime
    get store(): object {
      let _item = item(this.id)
      return (_item.store ??= {})
    }

    set store(obj: object) {
      if (Object.getPrototypeOf(obj) != Object.prototype)
        throw new Error('attempt to set item.store to non-plain-object')
      item(this.id).store = obj
    }

    // general-purpose cache object, cleared automatically if deephash has changed
    // NOTE: automated clearing is only during access via item.cache
    get cache(): object {
      const _item = item(this.id)
      if (_item.cache_deephash == this.deephash) return _item.cache
      _item.cache_deephash = this.deephash
      return (_item.cache = {})
    }

    // returns cached property, (re)computing value as needed
    cached(key, value_function) {
      const cache = this.cache as any
      return cache[key] ?? (cache[key] = value_function(this))
    }

    // invalidates cache object, to be cleared on next access via item.cache
    invalidate_cache() {
      const _item = item(this.id)
      if (_item.cache) delete _item.cache_deephash
    }

    // validates cache object for current deephash
    // effectively ignores changes between cache_deephash -> this.deephash
    validate_cache() {
      const _item = item(this.id)
      if (_item.cache) _item.cache_deephash = this.deephash
    }

    // "local" key-value store backed by localStorage
    // dispatches call to save_local_store to auto-save any synchronous changes
    // e.g. item.local_store.hello = "hello world" // saved automatically
    // asynchronous changes must be saved manually via save_local_store
    get local_store(): object {
      this.save_local_store()
      return this._local_store
    }

    set local_store(obj: object) {
      if (Object.getPrototypeOf(obj) != Object.prototype)
        throw new Error('attempt to set item.local_store to non-plain-object')
      this.save_local_store()
      item(this.id).local_store = obj
    }

    // direct local_store accessor w/o auto-save for sync changes
    // any changes must be saved manually via save_local_store
    get _local_store(): object {
      let _item = item(this.id)
      // until item is saved, we can only initialize and return in-memory store
      if (!_item.savedId) return (_item.local_store ??= {})
      const key = 'mindpage_item_store_' + _item.savedId
      _item.local_store ??= JSON.parse(itemStore.get(key)) || {}
      return _item.local_store
    }

    // saves item.local_store to localStorage
    // removes from localStorage if item or item.local_store is missing, or if object is empty
    // saving changes to local_store triggers re-render in case rendering is affected
    // always dispatched as a task with configurable delay (default 0)
    save_local_store({ delay = 0, invalidate_elem_cache = true, force_render = true, render_delay = 1000 } = {}) {
      this.dispatch_task(
        'save_local_store',
        () => {
          let __item = item(this.id)
          // retry every second until item is saved (woken in onEditorDone once savedId arrives)
          if (!__item.savedId) {
            this.save_local_store({ delay: 1000, invalidate_elem_cache, force_render, render_delay })
            const retry = __item.tasks?.save_local_store
            if (retry) retry['_waiting_for_saved_id'] = ++storeSaveWaitSeq
            return
          }
          const key = 'mindpage_item_store_' + __item.savedId
          const modified = !_.isEqual(__item.local_store, JSON.parse(itemStore.get(key)) || {})
          if (modified && invalidate_elem_cache) this.invalidate_elem_cache({ force_render, render_delay })
          if (_.isEmpty(__item.local_store)) itemStore.remove(key)
          else if (modified) itemStore.set(key, JSON.stringify(__item.local_store))

          // if modified, invoke _on_local_store_change(id) on all listener (or self) items
          if (modified) {
            items.forEach(item => {
              if (!item.listen && item.id != this.id) return // must be listener or self
              if (!itemDefinesFunction(item, '_on_local_store_change')) return
              Promise.resolve(
                _item(item.id).eval(`_on_local_store_change('${this.id}')`, {
                  trigger: item.listen ? 'listen' : 'change',
                  async: item.deepasync, // run async if item is async or has async deps
                  async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                })
              ).catch(e => {}) // already logged
            })
          }
        },
        delay
      )
    }

    // "global" key-value store backed by firebase via hidden items named "global_store_<id>"
    // dispatches call to save_global_store to auto-save any synchronous changes
    // e.g. item.global_store.hello = "hello world" // saved automatically
    // asynchronous changes must be saved manually via save_local_store
    // redirects to local_store._anonymous_global_store for anonymous user
    get global_store(): object {
      this.#saveGlobalStore({}, false)
      return this._global_store
    }

    set global_store(obj: object) {
      if (Object.getPrototypeOf(obj) != Object.prototype)
        throw new Error('attempt to set item.global_store to non-plain-object')
      this.save_global_store()
      item(this.id).global_store = obj
    }

    // direct global_store accessor w/o auto-save for sync changes
    // any changes must be saved manually via save_global_store
    get _global_store(): object {
      let _item = item(this.id)
      // until item is saved, we can only initialize and return in-memory store
      if (!_item.savedId) return (_item.global_store ??= {})
      if (anonymous) {
        _item.global_store ??= _.cloneDeep(this._local_store['_anonymous_global_store']) || {}
      } else {
        const name = 'global_store_' + _item.savedId
        _item.global_store ??= _.cloneDeep(hiddenItemsByName.get(name)?.item) || {}
      }
      return _item.global_store
    }

    // saves item.global_store to firebase
    // an EMPTY store is saved as empty (not deleted): see the note in the non-anonymous branch
    // saving changes to global_store triggers re-render in case rendering is affected
    // always dispatched as a task with configurable delay (default 0)
    // redirects to save_local_store() for anonymous user
    save_global_store(
      opts: { delay?: number; invalidate_elem_cache?: boolean; force_render?: boolean; render_delay?: number } = {}
    ) {
      this.#saveGlobalStore(opts, true)
    }

    #saveGlobalStore(
      { delay = 0, invalidate_elem_cache = true, force_render = true, render_delay = 1000 } = {},
      explicit = true
    ) {
      const __item0 = item(this.id)
      if (!anonymous && initialized && __item0.savedId) {
        storePublisher.seedOwner('global_store_' + __item0.savedId)
      }
      // latch explicit save intent across dispatch_task replacement so a trailing getter read
      // cannot erase an explicit retry queued in the same tick
      const retryExplicit = explicit || !!__item0.tasks?.save_global_store?.['_explicit_retry']
      const task = this.dispatch_task(
        'save_global_store',
        () => {
          let __item = item(this.id)
          // retry every second until item is saved (woken in onEditorDone once savedId arrives)
          if (!__item.savedId) {
            this.#saveGlobalStore({ delay: 1000, invalidate_elem_cache, force_render, render_delay }, retryExplicit)
            const retry = __item.tasks?.save_global_store
            if (retry) retry['_waiting_for_saved_id'] = ++storeSaveWaitSeq
            return
          }
          // signed-in writes go through saveHiddenItem, which requires initialization to finish
          // first; returning 1000 reschedules this same wrapper in 1 s and preserves its callbacks
          if (!anonymous && !initialized) return 1000
          delete task?.['_explicit_retry']
          let modified = false
          if (anonymous) {
            // emulate global store using local store
            modified = !_.isEqual(__item.global_store, this.local_store['_anonymous_global_store'] || {})
            if (modified && invalidate_elem_cache) this.invalidate_elem_cache({ force_render, render_delay })
            if (_.isEmpty(__item.global_store)) delete this.local_store['_anonymous_global_store']
            else if (modified) this.local_store['_anonymous_global_store'] = _.cloneDeep(__item.global_store)
          } else {
            const name = 'global_store_' + __item.savedId
            const check = storePublisher.checkOwnerChange(name, __item.global_store)
            modified = check.modified
            // an empty store is SAVED as empty, not physically deleted. emptying is an ordinary
            // state change and travels the same write path as any other, so it needs
            // no deletion tombstone, no causally-later-save bookkeeping and no discovery drain —
            // and it cannot race a concurrent rename into deleting a live record. a store that
            // never existed is simply not created
            if (modified) {
              if (check.empty && !hiddenItemsByName.has(name) && !hiddenPersistence.owes(name)) {
                if (invalidate_elem_cache) this.invalidate_elem_cache({ force_render, render_delay })
                storePublisher.noteOwner(name, {}, false, true)
                return // nothing to record
              }
              // a REJECTED save (non-JSON state) is settled INSIDE the controller, which owns
              // the rollback baseline — the owed localIntent (with live foreign keys) when a valid
              // generation is still owed, else the remembered owner baseline (or cloneable applied
              // state, otherwise {}). RETURN, deliberately: rejection means "not accepted", so the
              // local-change listeners below must not run for it. guard cloneDeep so a throwing
              // getter still reaches saveHiddenItem and rolls back through the same failure path
              let snapshot = __item.global_store
              try {
                snapshot = _.cloneDeep(__item.global_store)
              } catch {}
              if (!saveHiddenItem(name, snapshot)) return
              if (invalidate_elem_cache) this.invalidate_elem_cache({ force_render, render_delay })
            } else if (retryExplicit) {
              hiddenPersistence.retry(name)
            }
          }

          // if modified, invoke _on_global_store_change(id, false) on all listener (or self) items
          if (modified) {
            items.forEach(item => {
              if (!item.listen && item.id != this.id) return // must be listener or self
              if (!itemDefinesFunction(item, '_on_global_store_change')) return
              Promise.resolve(
                _item(item.id).eval(`_on_global_store_change('${this.id}',false)`, {
                  trigger: item.listen ? 'listen' : 'change',
                  async: item.deepasync, // run async if item is async or has async deps
                  async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                })
              ).catch(e => {}) // already logged
            })
          }
        },
        delay
      )
      if (retryExplicit && task) task['_explicit_retry'] = true
    }

    // separate store used for debugging
    get debug_store(): object {
      let _item = item(this.id)
      if (!_item.debug_store) _item.debug_store = {}
      return _item.debug_store
    }

    eval_macros(text: string, options: object = {}) {
      // note the reset conditions here (deephash, version, etc) should match those in toHTML in Item.svelte
      let macroIndex = 0
      const replaceMacro = (m, js) => {
        if (!isBalanced(js)) return m // skip unbalanced macros that are probably not macros, e.g. ((x << 2) >> 2)
        try {
          return this.eval(js, { trigger: 'macro_' + macroIndex++, ...options })
        } catch (e) {
          console.error(`macro error in item ${this.name}: ${e}`)
          throw e
        }
      }
      return text.replace(/<<(.*?)>>/g, skipEscaped(replaceMacro))
    }

    read(type: string = '', options: object = {}) {
      const item = items[this.index]
      if (item.text.includes('\u200B')) {
        console.warn(`item.read: removing ZWSPs in ${item.name}`)
        item.text = item.text.replaceAll('\u200B', '')
      }
      // a DIRECT typed read is memoized (see readMemo); a deep read takes its dependency part from
      // depsPrefixMemo (typed reads only, depsPrefix) and rebuilds the rest
      const memoKey =
        type && !options['include_deps'] && !options['exclude_async'] && !options['eval_macros'] && !options['replace_items']
          ? readMemoKey(type, options)
          : null
      if (memoKey) {
        const memoized = readMemo(item, item.hash).get(memoKey)
        if (memoized !== undefined) {
          readMemoStats.hits++
          return memoized
        }
        readMemoStats.misses++
      }
      let content = []
      // include dependencies in order, _before_ item itself
      if (options['include_deps']) {
        options = _.merge({}, options, { include_deps: false }) // deps are recursive already
        // eval's split path (see eval): a placeholder stands in for the dependency part, whose
        // memoized text eval already holds and splices in after its replacement passes
        content.push(options['deps_placeholder'] ?? depsPrefix(item, type, options).text)
        // if dependencies are commented, also comment the dependent item name (where include_deps is true)
        if (options['comment_deps'])
          content.push(`<!-- ${item.name} -->`) // use html comment
        else if (type.match(/^(?:js|webppl)(?:_|$)/)) content.push(`/* ${type} @ ${item.name} */`)
        else if (type.match(/^(?:html)(?:_|$)/)) content.push(`<!-- ${type} @ ${item.name} -->`)
      }

      // exclude async content (and return early) if requested
      if (options['exclude_async'] && item.deepasync) return content.filter(s => s).join('\n')

      // copy item GRAMMAR view (for possible post-processing below): the read path
      // feeds macro evaluation and typed block extraction, which must never see raw
      // candidate bytes (design §2.3); transient replacements are scanned on the fly
      // replace item text if a replacement is specified in replace_items
      const replacement = options['replace_items']?.[item.name]
      let text =
        replacement != null ? scanInert(replacement).grammarText : (item.vaultScan?.grammarText ?? item.text)

      // evaluate <<macros>> if requested (logic mirrors that in Item.svelte)
      // expanded state (item.expanded) is ignored/untouched for replace_items, making eval transient/read-only
      const ignore_expanded_state = !!options['replace_items']
      if (options['eval_macros']) {
        // the read path caches its macro expansion normally (review 149 §3): it stores
        // the GRAMMAR/marker-domain text, which is inert; the collision the round-148 fix
        // targeted is the RENDERER publishing placeholder HTML into the SAME item.expanded
        // -- so only the renderer bypasses candidate expanded state (see Item.svelte).
        // making the read transient too created a permanent ~250ms idle re-expansion loop.
        const ignore_expanded = ignore_expanded_state
        // note the reset conditions here (deephash, version, etc) should match those in toHTML in Item.svelte
        if (
          !ignore_expanded &&
          item.expanded &&
          !item.expanded.error &&
          item.expanded.deephash == item.deephash &&
          item.expanded.version == item.version
        ) {
          text = item.expanded.text // use prior expansion
        } else {
          if (!ignore_expanded) item.expanded = {} // reset macro expansion state
          let cacheIndex = 0
          const replaceMacro = (m, js) => {
            if (!isBalanced(js)) return m // skip unbalanced macros that are probably not macros, e.g. ((x << 2) >> 2)
            try {
              return this.eval(js, {
                trigger: 'macro_' + cacheIndex++,
                cid: `${this.id}-${this.deephash}-${cacheIndex}`, // enable replacement of $cid
                replace_items: options['replace_items'], // include any replacements (for eval prefix read_deep)
                context: options['context'], // pass along optional context
              })
            } catch (e) {
              if (!ignore_expanded) {
                item.expanded.error = e
                // dispatch onEditorChange to update item.hasError & ranking
                setTimeout(() => onEditorChange(editorText))
              }
              console.error(`macro error in item ${this.name}: ${e}`)
              throw e // stop read and throw error
            }
          }
          if (!ignore_expanded) {
            item.expanded.text = text = text.replace(/<<(.*?)>>/g, skipEscaped(replaceMacro))
            item.expanded.deephash = item.deephash
            item.expanded.version = item.version
            item.expanded.count = cacheIndex
            itemExpansionChanged(item)
          } else {
            // eval macros without updating expanded state (transient)
            text = text.replace(/<<(.*?)>>/g, skipEscaped(replaceMacro))
          }
        }
      }
      // extract specified block type (if any)
      if (type) text = extractBlock(text, type, options['remove_empty_lines'])

      // replace $ids if requested
      if (options['replace_ids']) text = text.replace(/\$id/g, skipEscaped(item.id))

      // remove empty lines if requested
      if (options['remove_empty_lines']) text = text.replace(/(^|\n)\s*(?:\n|$)/g, '$1').trim() // trim for last \n

      // remove comment lines if requested (for js type only for now)
      if (options['remove_comment_lines'] && type.match(/^(?:js)(?:_|$)/))
        text = text.replace(/(^|\n)(?:\s*\/\/.*?(?:\n|$))+/g, '$1').trim() // trim for last \n

      // remove tests & benchmarks if requested (for js type only for now)
      if (options['remove_tests_and_benchmarks'] && type.match(/^(?:js)(?:_|$)/)) {
        // simple regex matches top-level definitions w/ closing brace on new line; prior comments also removed following same regex in mind.items/util/core.js
        text = text.replace(
          /(?:^|\n)(?:(?:\/\/[^\n]*?\n)*)(?:async function|function|const|let) +(?:_test_|_benchmark_)\w+ *=? *\(.*?\) *(?:=>)? *\{.*?\n\}/gs,
          ''
        )
        // also remove function name definitions, assuming flat array form; prior comments also removed following same regex in mind.items/util/core.js
        text = text.replace(
          /(?:^|\n)(?:(?:\/\/[^\n]*?\n)*)(?:const|let) +(?:_test_|_benchmark_)\w+_functions *=? *\[.*?\] *;? */gs,
          ''
        )
      }

      // remove hidden|removed sections if requested (whole item reads only)
      // includes hidden|removed markdown blocks or html sections (via delimiter comments)
      if (options['remove_hidden'] && !type) {
        text = text.replace(blockRegExp('\\S*_hidden *'), '')
        text = text.replace(/<\!--\s*hidden\s*-->(.*?)<!--\s*\/hidden\s*-->\s*?(\n|$)/gs, '')
      }
      if (options['remove_removed'] && !type) {
        text = text.replace(blockRegExp('\\S*_removed *'), '')
        text = text.replace(/<\!--\s*removed\s*-->(.*?)<!--\s*\/removed\s*-->\s*?(\n|$)/gs, '')
      }

      // remove specific blocks if requested (whole item reads only)
      if (options['remove_blocks'] && !type) text = text.replace(blockRegExp(options['remove_blocks']), '')

      content.push(text)
      const result = content.filter(s => s).join('\n')
      if (memoKey) readMemo(item, item.hash).set(memoKey, result)
      return result
    }

    // "deep read" function with include_deps=true as default
    read_deep(type: string, options: object = {}) {
      if (!type) throw new Error('read_deep requires block type')
      return this.read(type, Object.assign({ include_deps: true }, options))
    }

    // read function intended for reading *_input code blocks with prefix from dependents
    // default options are modified (see below) as appropriate for reading code
    read_input(type: string, options: object = {}) {
      if (!type) throw new Error('read_input requires block type')
      const read_options = Object.assign(
        {
          replace_ids: true,
          remove_empty_lines: true,
          remove_comment_lines: true,
          remove_tests_and_benchmarks: true,
        },
        options
      )
      return [this.read_deep(type, read_options), this.read(type + '_input', read_options)].join('\n')
    }

    // accessor for console log associated with item
    // levels are listed below, default level ("info") excludes debug messages
    // since can be "eval" (default), "run", or any epoch time (same as Date.now)
    // source can be "self" (default), specific item name (label or id), or "any"
    // if source is suffixed with '?', then lines w/ empty stack are included
    get_log(options = {}) {
      let since = options['since'] || 'eval'
      if (since == 'run') since = item(this.id).lastRunTime
      else if (since == 'eval') since = item(this.id).lastEvalTime
      else if (typeof since != 'number') {
        console.error(`get_log: invalid since time '${since}', should be "run", "eval", or number (ms since epoch)`)
        return []
      }
      const level = log_levels.indexOf(options['level'] || 'info')
      if (level < 0) {
        console.error(`get_log: invalid level '${options['level']}', should be one of: ${log_levels}`)
        return []
      }
      let name = options['source'] || 'self'
      let allow_empty_stack = false
      if (name.endsWith('?')) {
        name = name.slice(0, -1)
        allow_empty_stack = true
      }
      if (name != 'self' && name != 'any' && !_item(name, { silent: true })) {
        console.error(`get_log: unknown source '${name}'`)
        return []
      }
      const filter = options['filter']
      if (filter && typeof filter != 'function') {
        console.error(
          `get_log: invalid filter '${filter}', should be function(entry) and return true|false to accept|reject entries with fields {time,level,stack,type,text}`
        )
        return []
      }
      let log = []

      const filter_id = name == 'self' ? this.id : name == 'any' ? '' : _item(name, { silent: true }).id
      for (let i = consoleLog.length - 1; i >= 0; --i) {
        const entry = consoleLog[i]
        if (entry.time < since) break
        if (entry.level < level) continue
        if (filter_id && (!allow_empty_stack || entry.stack.length > 0) && !entry.stack.includes(filter_id)) continue
        if (filter && !filter(entry) && (!options['last'] || log.length > 0)) continue
        let prefix = entry.type == 'log' ? '' : entry.type.toUpperCase() + ': '
        if (prefix == 'WARN: ') prefix = 'WARNING: '
        log.push(prefix + entry.text)
        if (options['last'] && !filter) break // if 'last' option given w/o (additive) filter, we are done
      }
      return log.reverse()
    }

    // returns whether the write was ACCEPTED (false on read-only mode or a cancelled
    // large-write confirmation): text equality is not a success signal for same-text
    // writes, so callers that must know (e.g. the updater) use this result
    write(text: string, type: string = '_output', options = {}): boolean {
      if (this.read_only) {
        console.warn(`ignoring write (${text.length} bytes, type '${type}') to item ${this.name} in read_only mode`)
        return false
      }
      text = typeof text == 'string' ? text : '' + stringify(text)
      // confirm if write is too big: a WHOLE-ITEM write (no block type) from 512 KB on since 2026-11-30 (the owner:
      // "let's double the item size limit (that todoer now exceeds)": an installed item's update is such a write, and
      // the todoer's text had passed the 256 KB that stood here, so every update of it asked); a typed block's write
      // from 256 KB on, as before (a Run's asynchronous output reaches the item through it: _this.start). The count
      // is of the text's characters, not of the bytes it is stored in
      const writeConfirmLength = type.trim() ? WRITE_CONFIRM_BLOCK_LENGTH : WRITE_CONFIRM_WHOLE_LENGTH
      if (text.length >= writeConfirmLength) {
        if (!confirm(`Write ${text.length} characters (type '${type}') into ${this.name}?`)) return false // cancel write
      }
      let __item = item(this.id) // writeable item
      if (hasFixedRemovalHold(__item)) {
        console.warn(
          `ignoring write (${text.length} bytes, type '${type}') to item ${this.name}: no longer shared on this page`
        )
        return false
      }
      if (type.trim()) {
        // typed-block writes run the block primitives over the GRAMMAR VIEW and restore
        // the raw vault_result envelopes (review 149 §2): a malformed candidate can
        // contain a nested _log|_output opener whose bare fence a raw removeBlock could
        // strip, unclaiming the rest of the candidate on the next scan. capture the raw
        // text once; the local `out` reproduces the original this.text-getter chaining.
        __item.text = editInertText(this.text, grammar => {
          if (type.endsWith('_log')) {
            // remove existing *_log blocks; only write the new one if non-empty
            let out = removeBlock(grammar, '\\w*?_log')
            if (text) out = appendBlock(out, type, text)
            return out
          }
          // non-log block: append it, then move any existing _log to the bottom
          let out = appendBlock(grammar, type, text)
          const _log = extractBlock(out, '_log')
          if (_log) {
            out = removeBlock(out, '_log')
            out = appendBlock(out, '_log', _log)
          }
          return out
        })
      } else {
        // replace whole item (callers pass the exact intended text)
        __item.text = text
      }

      if (!__item.log && !options['keep_time']) __item.time = Date.now()

      options['skip_save'] ??= this.editing // skip_save by default when editing
      if (!options['skip_save']) saveItem(this.id) // sets item.saving, which e.g. helps skip edit cancel confirmation

      items = items // trigger svelte render for saving state AND new text if editing
      // if editing, update both editorText and textarea value with ZWSPs while keeping selection
      if (this.editing) writeOpenEditorText(__item, __item.text)

      // update all other item state (including dependents)
      // note this can be slow on items with many dependents, e.g. #util/core
      // also note this can trigger saving indirectly via listeners that save item or modify item attributes
      itemTextChanged(this.index, this.text, true /*update_deps*/, true /*run_deps*/, options['keep_time'], false /*remote*/, !options['skip_save'] /*save_intent*/)

      // invalidate element cache & force render even if text/deephash/html unchanged because writing to an item is a non-trivial operation that may be accompanied w/ external changes not captured in deephash (e.g. document-level css, highlight.js plugins, etc)
      this.invalidate_elem_cache({ force_render: true })

      // update ranking/etc via onEditorChange, dispatched to prevent index changes during eval
      // (as the user's input when the write is: see userInput)
      setTimeout(
        carryInput(() => {
          lastEditorChangeTime = 0 // disable debounce even if editor focused
          onEditorChange(editorText) // item time/text has changed
        })
      )
      return true // the synchronous write path completed: accepted
    }

    clear(type: string, options) {
      if (!type) throw new Error('clear(type) requires block type')
      // candidate-safe (review 149 §2): clearBlock over the grammar view, raw envelopes restored
      this.write(editInertText(this.text, grammar => clearBlock(grammar, type)), '', options)
    }

    remove(type: string, options) {
      if (!type) throw new Error('remove(type) requires block type')
      this.write(editInertText(this.text, grammar => removeBlock(grammar, type)), '', options)
    }

    // deletes item
    // may be subject to confirmation unless confirm=false
    // returns true if deleted, false if declined/cancelled
    delete(confirm) {
      return deleteItem(this.index, confirm)
    }

    // deletes item after asking what the app's own deletion asks (the shortcut's): an item with
    // items under it in the tree gets the app's question (delete the item alone, its subtree, or
    // nothing), any other item is deleted as delete(confirm) deletes it, asked or not by `confirm`
    // returns true if deleted, false if declined/cancelled: at once where the app's question is
    // not asked, and as a promise where it is (true if the item went, alone or with its subtree;
    // false also where the question could not be asked: another one is open, and where a subtree
    // holds unsaved typing: see confirmDeleteWithDescendants)
    // `before`, where given, is called at each answer of the question that asks for a deletion
    // (never for a deletion made at once or for a Cancel), BEFORE the app looks anything up or
    // changes anything: the deletion itself changes the page (the query backs up from a deleted
    // target), so item code that asks what its user did while the question was open reads the
    // page there. The answer it sees can still be refused (unsaved typing in the subtree) or
    // asked again (the items under the item changed); where it throws, nothing is deleted
    delete_asking(confirm, before) {
      return deleteAsking(this.index, confirm, before)
    }

    // deletes item and every item under it in the tree (the items whose ancestry names this item's
    // label: the derived lineage, with the tag parents spliced in), confirmed as ONE batch unless
    // confirm=false. an item without a unique name (its label carried by other items too, or the
    // log label) has nothing under it: that one item is deleted
    // returns true if deleted, false if declined/cancelled
    delete_subtree(confirm = true) {
      return deleteSubtree(this.index, confirm)
    }

    write_log(options) {
      options = _.merge(
        {
          since: 'eval',
          level: 'info',
          type: '_log',
          source: 'self?',
        },
        item(this.id).log_options, // may be undefined
        options
      )
      // write only if log differs from existing block in item
      const log = this.get_log(options).join('\n')
      if (this.read(options['type']) != log) this.write(log, options['type'], options)
      if (options['type'] == '_log' || options['show_logs']) this.show_logs()
    }

    show_logs(autohide_after: number = 15000) {
      itemShowLogs(this.id, autohide_after)
    }

    hide_logs() {
      itemHideLogs(this.id)
    }

    // THE STATUS AND THE PROGRESS of a running item, kept on the item's record and shown by its
    // running mark (Item.svelte): the status, html as item code has always written it, is the
    // mark's tooltip (its text), and a progress above 0 fills the mark clockwise, for the run it
    // was reported in (itemShowStatus); a progress of 0 is none, as it was for the bar (it is
    // what clear_status writes, and the #vault item for a run without a progress; not every
    // writer clears). until 2026-11-19 they were a line at the item's bottom and a bar under it,
    // and these accessors read and wrote that line in the item's element.
    // THEY READ AS THE LINE DID (the released accessors, measured state by state, are the table
    // of the accessors' row in tests/e2e/layout.spec.ts): null, both, for an item that has no
    // element on the page, whatever was set (an item's text can read them while it first renders,
    // before its element is there: the docs item that prints its own properties shows null for
    // both, and '' for the status when it is rendered again where it stands); with an element,
    // the status as the line held it (statusHtml: '' when none or cleared) and the progress as
    // the number that its text on the line gave (null when never set, 0 when cleared).
    // what is SET is kept whether the item is on the page or not, and outlives its element: the
    // line's setters retried a status every 250 ms until the item had its line, dropped a
    // progress for an item that had none, and lost both with the element
    // AN AGENT ABOUT TO ACT ON THIS ITEM: its words (html, as status is stored, through
    // statusHtml), or '' when none. in-tab state, never saved or synced. unlike status, the
    // getter always reads the record, whether the item has an element on the page or not; an
    // empty or missing value clears it. a change between none and some refreshes items and layout
    // via onEditorChange as `running` does (without affecting the item's rank or time); a change
    // of the words alone updates the ring in place
    get acting(): string {
      return items[indexFromId.get(this.id)]?.acting ?? ''
    }

    set acting(words: string) {
      const record = items[indexFromId.get(this.id)]
      if (!record) return
      const next = words == null || words === '' ? '' : statusHtml(words)
      const change = !!record.acting != !!next
      itemShowStatus(this.id, { acting: next })
      if (change) {
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange(editorText) // refresh items and layout (acting does not affect rank or time)
      }
    }

    get status(): string {
      if (!this.elem?.querySelector(':scope > .container')) return null
      return items[indexFromId.get(this.id)]?.status ?? ''
    }

    set status(status: string) {
      itemShowStatus(this.id, { status: statusHtml(status) })
    }

    get progress(): number {
      if (!this.elem?.querySelector(':scope > .container')) return null
      return items[indexFromId.get(this.id)]?.progress ?? null
    }

    // (the line's setter wrote the value's text as an attribute, and the getter parsed it: a
    // numeric string reads as its number, '' as null and NaN as NaN; a value beyond 0 to 1
    // throws, and so does one that has no text, null or undefined, on the page, where the line
    // was: off the page that setter returned before it got there, and this one does too)
    set progress(progress: number) {
      if (progress < 0 || progress > 1) throw new Error('invalid progress ' + progress)
      if (progress == null && !this.elem?.querySelector(':scope > .container')) return
      const text = progress.toString()
      itemShowStatus(this.id, { progress: !text ? null : parseFloat(text) })
    }

    show_status(status, progress) {
      if (status) this.status = status
      if (progress) this.progress = progress
    }

    clear_status() {
      this.status = ''
      this.progress = 0
    }

    // "touches" item by updating its time
    // if save=false, change is not saved, a.k.a. "soft touch"
    // NOTE: this does not respect #log items, so any relevant checks must be done externally
    touch(save = false) {
      item(this.id).time = Date.now()
      lastEditorChangeTime = 0 // force immediate update
      onEditorChange(editorText) // item time has changed
      if (save) saveItem(this.id)
    }

    // selects item: the view of this item, as a plain click on its number gives while the item is not
    // already selected (see selectItem: the query becomes the item's unique label, else its id reference
    // by its saved id,
    // in a history entry of its own; the page scrolls to the item and the MindBox gives up the focus; no
    // save is asked for)
    // returns true, or false where nothing is selected (a shared page; an item deleted meanwhile)
    select() {
      return selectItem(this.id)
    }

    // triggers a save to persistent store, even if item is not modified
    save() {
      return saveItem(this.id, null, true)
    }

    // evaluates given code in context of this item
    eval(evaljs: string = '', options: object = {}) {

      // disallow deep recursive eval on same item to prevent infinite recursion and stack overflow
      const evalStackCount = _.sumBy(evalStack, id => (id == this.id ? 1 : 0))
      if (evalStackCount >= 3) throw new Error(`eval item ${this.name} already on stack ${evalStackCount}x`)

      // initialize items if not already done (usually due to macros at first render)
      // note should no longer be needed since initialize invokes initItems before renderRange
      // initItems()
      if (!itemInitTime) throw new Error('eval before initItems')

      // throw error if there are missing dependencies
      // _direct_ missing dependencies should be already indicated visibly
      // macros should be re-run as soon as missing dependencies are installed/restored
      const missing_deps = missingDeps(items[this.index])
      if (missing_deps.length > 0)
        throw new Error('eval missing dependencies: ' + missing_deps.map(t => t.slice(1)).join(', '))

      // set up options used to read prefix below
      // used both to read prefix for eval, and to read items returned by eval macros
      const prefix_read_options = Object.assign(
        {
          // async deps are excluded by default, i.e. unless async:true in options
          // this affects ALL default eval, including e.g. 'macro_*' evals (see Item.svelte)
          // notable exceptions are async runs, commands, listeners, etc
          exclude_async_deps: !options['async'],
          // other options are same as used to read prefix in read_input
          replace_ids: true,
          remove_empty_lines: true,
          remove_comment_lines: true,
          remove_tests_and_benchmarks: true,
        },
        options
      )

      const evaljs_orig = evaljs // original evaljs passed to eval()
      const context_binding = 'const __eval_context = window._item_eval_context[window._item_eval_context.length - 1];'
      let deps_unreplaced = '' // a token-free dependency part, spliced in at DEPS_MARK after the replacement passes

      // no wrapping or context prefix in debug mode (since already self-contained and wrapped)
      if (!options['debug']) {
        // remove comment lines
        evaljs = evaljs.replace(/(^|\n)(?:\s*\/\/.*?(?:\n|$))+/g, '$1').trim() // trim for last \n

        // apply _returning_ wrapper for evaljs for additional scoping
        // this is an inner wrapper that excludes any context prefix (see below for outer wrapper)
        // we attempt to insert return to last returnable (+balanced) expression to maintain ~eval semantics
        // NOTE: we can be conservative about returns since can be added manually if missed here

        const expr_returnable = expr =>
          // check for reserved keywords, see https://www.w3schools.com/js/js_reserved.asp
          // NOTE: we include ALL reserved words except true|false|null|undefined|new|this|await|eval|typeof which are obviously sensible
          // NOTE: some of these keywords passed the variable name test ("let X = 0"), but we include them anyway; these were: (abstract|await|boolean|byte|char|double|final|float|goto|int|long|native|short|synchronized|throws|transient|volatile)
          // NOTE: any variable can still be returned by wrapping in parentheses, e.g. (goto)
          !expr.match(
            /^(?:\s*[})\].,:]|(?:abstract|arguments|boolean|break|byte|case|catch|char|class|const|continue|debugger|default|delete|do|double|else|enum|export|extends|final|finally|float|for|function|goto|if|implements|import|in|instanceof|int|interface|let|long|native|package|private|protected|public|return|short|static|super|switch|synchronized|throw|throws|transient|try|var|void|volatile|while|with|yield)(?:\W|$))/
          )

        // do not insert return if js ends with a semicolon
        if (!evaljs.match(/;\s*$/)) {
          // first try to insert return at partial-line (semicolon) level ...
          // regex looks for last semicolon OR _unindented_ new line OR whole js code block
          // regex takes any whitespace into prefix so it does not split return statement
          // then we check expression for being balanced+returnable
          let try_lines // try full lines below?
          evaljs = evaljs.replace(/(.*(?:\n(?! )|;|^)\s*)(.+?)$/s, (m, pfx, expr) => {
            if (!isBalanced(expr)) {
              // if not balanced, try finding an expression at line level (see below)
              try_lines = true
              return pfx + expr
            }
            return pfx + (expr_returnable(expr) ? 'return ' : '') + expr
          })
          if (try_lines) {
            // same as above, except exclude semicolons in regex (i.e. lines only)
            // also try expanding expression to include lines above to balance expression
            const try_last_line = (js, lines_below = '') =>
              js.replace(/(.*(?:\n(?! )|^)\s*)(.+?)$/s, (m, pfx, expr) => {
                expr += lines_below
                if (!isBalanced(expr)) try_last_line('' + pfx, '' + expr)
                else evaljs = pfx + (expr_returnable(expr) ? 'return ' : '') + expr
                return m
              })
            try_last_line(evaljs) // modifies evaljs directly
          }
        }
        const async = options['async']
        evaljs = [`return (${async ? 'async ' : ''}() => {`, evaljs, '})()'].join('\n')

        // prepend context prefix (if not excluded), through read_deep's own semantics. when the
        // memoized dependency part carries no code macro and no $ token (recorded once per memo
        // key, depsPrefix.tokens), the replacement passes below run over the item's own part and
        // the code only: the item is read as read_deep reads it (every option branch as before,
        // deps_placeholder) with a marker standing in for the dependency part, which is spliced in
        // afterwards — the passes are no-ops on a token-free text, and a macro cannot span the
        // join (the dependency part holds no macro start and the newline between the parts stops
        // an escape from reaching across, since skipEscaped looks at the preceding character only)
        if (!options['exclude_prefix']) {
          const type = options['type'] || 'js'
          const read_options = Object.assign({ include_deps: true }, prefix_read_options) // as read_deep
          // the dependency part is inspected only when it is memoizable (depsPrefixKey: no
          // eval_macros, no replace_items) and wanted: otherwise read_deep is taken at once, so a
          // transient read (a dependency's macro) runs once, as before
          const deps =
            read_options['include_deps'] && !read_options['eval_macros'] && !read_options['replace_items']
              ? depsPrefix(items[this.index], type, _.merge({}, read_options, { include_deps: false }))
              : null
          if (!deps || deps.tokens || !deps.text.trim()) evaljs = [this.read_deep(type, prefix_read_options), evaljs].join(';\n').trim()
          else {
            deps_unreplaced = deps.text.replace(/^\s+/, '') // the whole-prefix trim removed its leading whitespace
            const prefix = this.read(type, Object.assign({}, read_options, { deps_placeholder: DEPS_MARK }))
            evaljs = [prefix, evaljs].join(';\n').trim()
          }
        }

        // the strict directive sits INSIDE the wrapper (the prefix, the item's code and everything
        // they declare run strict as before) while the script's own top level — the bindings
        // below and the wrapper expression — stays sloppy: for this script shape and indirect
        // eval.call, V8's compilation cache served a repeated identical script only when the
        // script was sloppy at its top level (the cache-variant probe, tmp/init_perf: a measured
        // shape, not a general V8 property), so a re-evaluation whose generated text is identical
        // (a re-render, a repeated hook or run with constant code) skips the parse of the whole
        // prefix, 0.6 ms of a 0.9 ms evaluation at desktop speed on a 1600-item corpus; the
        // script's top level declares only consts and the expression
        if (async) {
          // async wrapper
          if (options['async_simple']) {
            // use light-weight wrapper without output/logging into item
            // note this also disables running state, error handling, cache invalidation, etc
            evaljs = ['(async () => {', "'use strict';", evaljs, '})()'].join('\n')
          } else evaljs = ['_this.start(async () => {', "'use strict';", evaljs, '}) // _this.start'].join('\n')
        } else {
          // sync wrapper
          // wrap evaljs in anonymous function for scoping AND performance
          // e.g. benchmark(()=>Math.random()) is 10-20x faster with this wrapper
          evaljs = ['(() => {', "'use strict';", evaljs, '})()'].join('\n')
        }

        if (options['trigger']) evaljs = [`const __trigger = '${options['trigger']}';`, evaljs].join('\n')
        evaljs = [
          'undefined;',
          `const _id = '${this.id}';`,
          `const _name = '${this.name}';`,
          // overload window._item for read_only access to item itself (e.g. via _this) in lexical scope
          !options['read_only'] ? [] : ['const _item = (n,s,ro) => window._item(n,s,ro,_id);'],
          'const _this = _item(_id);',
          'const __this = __item(_id);',
          // capture options.context synchronously at script entry (only when requested by
          // bind_context) so async items/deps still see their arguments after eval() pops the stack
          !options['bind_context'] ? [] : [context_binding],
          evaljs,
        ]
          .flat()
          .join('\n')
      }

      // evaluate inline @{code_macros}@
      let macroIndex = 0
      const replaceMacro = (m, js) => {
        if (!isBalanced(js)) return m // skip unbalanced macros that are probably not macros, e.g. ((x @{ 2) }@ 2)
        try {
          let out = this.eval(js, {
            trigger: 'code_macro_' + macroIndex++,
            exclude_prefix: true /* avoid infinite recursion */,
          })
          // if output is an item, read(*_macro) by default, where * is the prefix type
          // (using _macro suffix allows item to be a dependency without importing same code as prefix)
          // read options are same as those used to read prefix above
          if (out instanceof _Item) out = out.read_deep((options['type'] || 'js') + '_macro', prefix_read_options)
          return out
        } catch (e) {
          console.error(`code_macro error in item ${this.name}: ${e}`)
          throw e // stop eval and throw error
        }
      }
      // evaljs = evaljs.replace(/<<(.*?)>>/g, skipEscaped(replaceMacro));
      evaljs = evaljs.replace(/@\{(.*?)\}@/g, skipEscaped(replaceMacro))

      // replace any remaining $id, $name, $hash, $deephash, just like in _html(_*) blocks in Item.svelte
      evaljs = evaljs.replace(/\$id/g, skipEscaped(this.id))
      evaljs = evaljs.replace(/\$name/g, skipEscaped(this.name))
      evaljs = evaljs.replace(/\$hash/g, skipEscaped(this.hash))
      evaljs = evaljs.replace(/\$deephash/g, skipEscaped(this.deephash))
      if (options['cid']) evaljs = evaljs.replace(/\$cid/g, skipEscaped(options['cid']))

      // the token-free dependency part, at its place in the script (see the prefix step above)
      if (deps_unreplaced) {
        const at = evaljs.indexOf(DEPS_MARK)
        evaljs = evaljs.slice(0, at) + deps_unreplaced + evaljs.slice(at + DEPS_MARK.length)
      }

      // if skipping eval, just return the js code
      if (options['skip_eval']) return evaljs

      // store eval text under item.debug_store[trigger] for debugging, including a reverse stack string
      let stack = evalStack
        .map(id => item(id).name)
        .concat(this.name)
        .reverse()
        .join(' < ')
      // the stored text is built on demand (a numbered copy of the whole prefix on every
      // evaluation was a fifth of an evaluation's cost, tmp/init_perf): an enumerable getter, so
      // the store lists its triggers and reads as before
      const debug_text = evaljs
      const debug_context = !options['debug'] && options['bind_context'] ? options['context'] : undefined
      Object.defineProperty(this.debug_store, options['trigger'] || 'other', {
        get: () => {
          let text = debug_text
          if (debug_context !== undefined) {
            // inline the serialized tuple only in the lazy debug script so /debug remains
            // self-contained on Run (which passes no context); escape $ and @ because debug runs
            // still repeat the macro and $token passes above
            const literal = JSON.stringify(debug_context)
              .replace(/\$/g, '\\u0024')
              .replace(/@/g, '\\u0040')
              .replace(/\u2028/g, '\\u2028')
              .replace(/\u2029/g, '\\u2029')
            text = text.replace(context_binding, () => `const __eval_context = ${literal};`)
          }
          return appendBlock(`\`eval(…)\` on ${stack}`, 'js_input', addLineNumbers(text))
        },
        enumerable: true,
        configurable: true,
      })
      // run eval within try/catch block
      item(this.id).lastEvalTime = Date.now()
      if (options['trigger'] == 'run') {
        item(this.id).lastRunTime = Date.now()
        item(this.id).log_options = null
      }
      const trackBusy = evalStack.length == 0
      if (trackBusy) busyRecord.start(busyItemLabel(this.id))
      evalStack.push(this.id)
      try {
        // note we pass along eval js and custom 'context' via window using push/pop to allow nested evals
        ;(window['_item_eval_js'] ??= []).push(evaljs_orig)
        ;(window['_item_eval_js_full'] ??= []).push(evaljs)
        ;(window['_item_eval_context'] ??= []).push(options['context'])
        let out = eval.call(window, evaljs)
        // if eval returns promise, attach it and set up default rejection handler
        // note rethrowing errors triggers outer try/catch block via invoke wrapper (see attach/invoke)
        if (out instanceof Promise)
          out = this.attach(out).catch(e => {
            throw e // handled & rethrown in outer catch block
          })
        // throw error for macros (macro_* trigger) that return a function (that is likely missing arguments)
        if (options['trigger']?.startsWith('macro_') && typeof out == 'function')
          throw new Error(`function-valued macro may be missing arguments`)
        return out
      } catch (e) {
        console.error(e)
        // drop cached elements without promoting live entries to force_render (as Item.svelte
        // script teardown does): an erroring macro on an item with cached elements (e.g. math)
        // otherwise triggers version++ / items = items every second forever
        invalidateElemCache(this.id)
        throw e
      } finally {
        // ensure cleanup of stack of window state
        if (evalStack.pop() != this.id) console.error('invalid eval stack')
        if (window['_item_eval_js']?.pop() != evaljs_orig) console.error('invalid _item_eval_js')
        if (window['_item_eval_js_full']?.pop() != evaljs) console.error('invalid _item_eval_js_full')
        if (window['_item_eval_context']?.pop() != options['context']) console.error('invalid _item_eval_context')
        if (trackBusy) busyRecord.end()
      }
    }

    // starts an async evaluation in context of this item
    // item may not be on stack unless added explicitly (see below)
    // log messages are NOT associated with item while it is off the stack
    // _this is still defined in lexical context as if item is top of stack
    // returns promise resolved/rejected once evaluation is done (w/ output) or triggers error
    start(async_func, log_options) {
      log_options = _.merge({ since: Date.now() }, log_options) // set default 'since' for write_log below
      this.running = true
      return update_dom().then(() =>
        this.resolve(withBusy(busyItemLabel(this.id), () => async_func()))
          .then(output => {
            if (output !== undefined) this.write(output)
            return output
          })
          .catch(e => {
            console.error(e)
            invalidateElemCache(this.id) // drop cache without forcing a re-render loop (see eval)
          })
          .finally(() => {
            this.write_log(log_options) // can also be customized via _this.log_options
            this.running = false
          })
      )
    }

    // invokes given (sync or async) function after pushing item onto stack
    // re-returns any return value, rethrows (after logging) any errors
    invoke(func) {
      const trackBusy = evalStack.length == 0
      if (trackBusy) busyRecord.start(busyItemLabel(this.id))
      evalStack.push(this.id)
      try {
        let out = func()
        // if function returns promise, attach it and set up default rejection handler
        // note rethrowing errors triggers outer try/catch block via _another_ invoke wrapper (see attach below)
        if (out instanceof Promise)
          out = this.attach(out).catch(e => {
            throw e // handled & rethrown in outer catch block
          })
        return out
      } catch (e) {
        console.error(e)
        invalidateElemCache(this.id) // drop cache without forcing a re-render loop (see eval)
        throw e
      } finally {
        if (evalStack.pop() != this.id) console.error('invalid stack')
        if (trackBusy) busyRecord.end()
      }
    }

    // "attaches" given function or promise to item such that it will go through _this.invoke()
    // promises are wrapped to auto-attach any functions passed to then/catch/finally
    attach(thing: any) {
      if (thing instanceof Promise) {
        const promise = thing
        const _item = this // for use in functions below
        promise.then = function (onFulfilled, onRejected) {
          // if (!onRejected) onRejected = console.error; // log errors by default
          return _item.attach(Promise.prototype.then.call(this, _item.attach(onFulfilled), _item.attach(onRejected)))
        }
        // Promise.catch internally calls Promise.then(undefined, onRejected) so no need to double-wrap
        // promise.catch = function (onRejected) {
        //   return _item.attach(Promise.prototype.catch.call(this, _item.attach(onRejected)));
        // };
        promise.finally = function (onFinally) {
          return _item.attach(Promise.prototype.finally.call(this, _item.attach(onFinally)))
        }
        return promise
      } else if (typeof thing == 'function') {
        const func = thing
        return ((...args) => this.invoke(() => func(...args))).bind(this)
      } else {
        return thing // return as is
      }
    }

    // dispatch = setTimeout on attached function
    // note function is invoked even if item is deleted before timeout
    dispatch(func, delay_ms = 0) {
      return setTimeout(this.attach(func), delay_ms)
    }

    // dispatches function as a named task that can be cancelled or repeated
    // if repeat_ms>=0, repeats function as long as item is not deleted
    // cancels any previously dispatched task under given name
    // cancels task if function returns null or throws error
    // cancels task (w/o invoking function) if item is deleted
    // modifies repeat_ms (once) if function returns number>=0
    // function can be async or return promise
    // returns task object (dispatched wrapper function)
    // _on_cancel, _on_done(out), or _on_error(e) can be set on task object
    // (exactly one of these will always get invoked for every dispatched task)
    dispatch_task(name, func, delay_ms = 0, repeat_ms = -1) {
      const _item = item(this.id)
      _item.tasks ??= {}
      // convenience function to finish a task
      const finish_task = (task, method, ...args) => {
        if (_item.tasks[name] != task) return // already cancelled
        task[method]?.(...args) // otherwise already cancelled
        delete _item.tasks[name]
      }
      const task = () => {
        if (_item.tasks[name] != task) return // already cancelled
        if (!_exists(this.id)) {
          // item deleted, cancel
          task['_on_cancel']?.()
          delete _item.tasks[name] // just in case, since we still have pointer to deleted item
          return // item deleted
        }
        // use promise chain (_item.running_tasks) to serializes all runs
        // note it is important that func returns a promise that resolves/rejects when it is finished
        _item.running_tasks ??= {}
        const promise = (_item.running_tasks[name] = Promise.allSettled([_item.running_tasks[name]]).then(() => {
          try {
            if (_item.tasks[name] != task) return // already cancelled
            return this.resolve(withBusy(busyItemLabel(this.id), () => func()))
              .then(out => {
                if (_item.tasks[name] != task) return // already cancelled (output is ignored, _on_done skipped)
                if (out === null)
                  finish_task(task, '_on_cancel') // cancelled
                else if (out >= 0)
                  this.dispatch(task, out) // dispatch repeat
                else if (repeat_ms >= 0)
                  this.dispatch(task, repeat_ms) // dispatch repeat
                else finish_task(task, '_on_done', out) // done!
              })
              .catch(e => {
                if (_item.tasks[name] != task) return // already cancelled (error is ignored, _on_error skipped)
                console.error(`stopping task '${name}' due to error: ${e}`)
                finish_task(task, '_on_error', e)
              })
          } catch (e) {
            // handle error in sync func
            if (_item.tasks[name] != task) return // already cancelled (error is ignored, _on_error skipped)
            console.error(`stopping task '${name}' due to error: ${e}`)
            finish_task(task, '_on_error', e)
          }
        })).finally(() => {
          // clean up running_tasks once promise chain is fully resolved
          if (_item.running_tasks[name] == promise) delete _item.running_tasks[name]
        })
      }
      _item.tasks[name]?.['_on_cancel']?.() // cancel any existing task
      _item.tasks[name] = task // store new task as pending first run
      this.dispatch(task, delay_ms) // dispatch first run (w/ optional delay)
      return task // can be used to set _on_cancel, _on_done(out), _on_error(e)
    }

    // cancels any previously dispatched task under given name
    cancel_task(name) {
      const _item = item(this.id)
      if (!_item.tasks?.[name]) return // missing or already cancelled
      _item.tasks[name]['_on_cancel']?.()
      delete _item.tasks[name]
    }

    // returns true if any task under given name is currently pending completion (may be waiting or running)
    pending_task(name) {
      return !!item(this.id).tasks?.[name]
    }

    // promise = new Promise attached (see above) to item
    // the given executor function (resolve[,reject])=>{} is also attached
    promise(func) {
      return this.attach(new Promise(this.attach(func)))
    }

    // resolve = same as Promise.resolve but with the returned promise attached
    resolve(thing) {
      return this.attach(Promise.resolve(thing))
    }

    // console logging functions pre-attached to this item
    debug(...args) {
      this.invoke(() => console.debug(...args))
    }
    info(...args) {
      this.invoke(() => console.info(...args))
    }
    log(...args) {
      this.invoke(() => console.log(...args))
    }
    warn(...args) {
      this.invoke(() => console.warn(...args))
    }
    error(...args) {
      this.invoke(() => console.error(...args))
    }
    fatal(...args) {
      const stack = new Error().stack.split('\n').join(' <- ').replace(/\s+/g, ' ') // normalize whitespace
      // also log error directly to console for better stack traces (esp. in Safari, Chrome handles traces better)
      // disable this extra log message if we are testing for throws, indicated via window._testing_throws flag
      // also use _error (w/ ...args) to log only the browser console and not to mindpage console or items
      if (!window['_testing_throws']) console['_error']('[error @' + this.name + ']', ...args)
      throw new Error(`${args.join(' ')} @ ${this.name}; STACK: ${stack}`)
    }

    // delay = promise resolved after specified time
    delay(ms) {
      return this.promise(resolve => this.dispatch(resolve, ms))
    }

    // return array of uploaded private image srcs, urls ({output:"url"}), or blobs ({output:"blob"})
    // returns promise for urls or blobs as they require download and decryption
    // can be restricted to specified srcs if options.srcs is provided
    // other options are passed to this.read('', options)
    images(options = {}) {
      const srcs =
        options['srcs'] ??
        _.uniq(
          Array.from(
            (
              this.read('', options)
                .replace(/(?:^|\n) *```(\S*).*?\n *```/gs, (m, type) => {
                  if (type.match(/^(?:_html|_md|_markdown)(?:_|$)/)) return m // keep embeds
                  return ''
                }) // remove multi-line blocks (except embedded _html|_md|_markdown blocks)
                // NOTE: currently we miss indented blocks that start with bullets (since it requires context)
                .replace(/(?:^|\n)     *[^-*+ ].*(?:$|\n)/g, '') // remove 4-space indented blocks
                .replace(
                  /`.*?`/g,
                  skipEscaped('') // remove inline code spans
                ) as any
            ).matchAll(/<img\s(?:"[^"]*"|[^>"])*?src\s*=\s*"([^"]*)"(?:"[^"]*"|[^>"])*>/gi),
            m => m[1]
          ).map(src =>
            src.replace(/^https?:\/\/www\.dropbox\.com/, 'https://dl.dropboxusercontent.com').replace(/\?dl=0$/, '')
          )
        ).filter(src => src.match(new RegExp('^(?:' + user.uid + '\\/images\\/)?[0-9a-fA-F]+$')))
      const output = options['output'] || 'src'
      if (!['src', 'url', 'blob'].includes(output)) {
        console.error(`images: invalid output '${output}', should be src, url, or blob`)
        return srcs
      }
      if (output == 'src') return srcs
      return Promise.all(
        srcs.map(src => {
          // prefix <uid>/images/ automatically for hex src
          if (src.match(/^[0-9a-fA-F]+$/)) src = user.uid + '/images/' + src
          const start = Date.now()
          if (images[src]) {
            const url = images[src]
            return output == 'url' ? url : fetch(url).then(r => r.blob()) // local fetch should be fast
          }
          return getBlob(ref(getStorage(firebase), src)).then(blob => {
            if (src.startsWith('anonymous/') || src.startsWith(`${sharer}/uploads/public/images/`)) {
              // user is anonymous OR image is public, so we can use blob as is ...
              console.debug(
                `downloaded unencrypted image ${src} (${blob.type}, ${blob.size} bytes) in ${Date.now() - start}ms`
              )
              return output == 'blob' ? blob : (images[src] = URL.createObjectURL(blob))
            } else {
              // we need to decrypt the image blob using personal secret ...
              return blob.arrayBuffer().then(buffer => {
                const decrypt_start = Date.now()
                return decrypt_bytes(new Uint8Array(buffer)).then((array: Uint8Array<ArrayBuffer>) => {
                  let type = blob.type
                  if (type == 'application/octet-stream') {
                    // image type is prefixed (older images only)
                    type = byteArrayToString(array.subarray(0, array.indexOf(';'.charCodeAt(0))))
                    array = array.subarray(array.indexOf(';'.charCodeAt(0)) + 1)
                  }
                  blob = new Blob([array], { type }) // decrypted blob
                  console.debug(
                    `downloaded encrypted image ${src} (${type}, ${array.length} bytes) in ${Date.now() - start}ms ` +
                      `(decryption took ${Date.now() - decrypt_start}ms)`
                  )
                  return output == 'blob' ? blob : (images[src] = URL.createObjectURL(blob))
                })
              })
            }
          })
        })
      )
    }

    // invalidates element cache for item
    // often invoked from error handling code
    // otherwise can force re-render even if deephash/html are unchanged
    // note forced re-render also forces re-eval of macros at re-render time
    // force render is delayed to prevent accidental tight render<->trigger loops that could crash browser
    invalidate_elem_cache({ force_render = false, render_delay = 1000 } = {}) {
      // an invalidated element that was already adopted into the live item is exactly the stale
      // state the caller wants gone, so a render is forced even when not requested; this closed a
      // race (common under svelte 5, e.g. charts skipped at zero width) where a stale-render
      // timeout invalidated the cache only after its empty element had been adopted, leaving it
      // displayed indefinitely
      if (invalidateElemCache(this.id)) force_render = true
      if (force_render)
        this.dispatch_task(
          'force_render',
          () => {
            item(this.id).version++
            items = items // trigger svelte render
          },
          render_delay
        )
    }
  }

  function itemTimeString(time: number, round_up = false) {
    const round = round_up ? Math.ceil : Math.floor
    time = (Date.now() - time) / 1000
    if (time < 60) return round_up ? '1m' : 'now'
    if (time < 3600) return round(time / 60).toString() + 'm'
    if (time < 24 * 3600) return round(time / 3600).toString() + 'h'
    return round(time / (24 * 3600)).toString() + 'd'
  }

  function resizeHiddenColumn() {
    // programmatically size hidden column to match first column
    if (document.querySelector('.column.hidden'))
      (document.querySelector('.column.hidden') as HTMLElement).style.width =
        (document.querySelector('.column:not(.hidden)') as HTMLElement).offsetWidth + 'px'
    // size the element cache the same way: pending renders can complete inside it (e.g. charts
    // generated in a delayed callback after their element was cached, see adoptCachedElem), and
    // should come out sized for the column they get adopted into
    const cachediv = document.getElementById('cache-div')
    if (cachediv && document.querySelector('.column:not(.hidden)'))
      cachediv.style.width = (document.querySelector('.column:not(.hidden)') as HTMLElement).offsetWidth + 'px'
  }

  // ITEM STORAGE on the isolated shared origin is memory-only. every owner's page runs on that
  // one origin, so anything an earlier page persisted there is readable by the next owner's
  // code — the origin protects account state, it is not a boundary between owners. keeping item
  // storage in memory means there is simply nothing of one owner's for another to read, without
  // needing an origin per owner
  const itemStorePersists = isClient && !isSharedOrigin(hostname)
  const itemStore = {
    get: key => (itemStorePersists ? localStorage.getItem(key) : (memoryItemStore.get(key) ?? null)),
    set: (key, value) => (itemStorePersists ? localStorage.setItem(key, value) : void memoryItemStore.set(key, value)),
    remove: key => (itemStorePersists ? localStorage.removeItem(key) : void memoryItemStore.delete(key)),
  }
  const memoryItemStore = new Map()

  let storeSaveWaitSeq = 0

  // wake store-save retries that parked on a missing savedId, in the order their current retries
  // parked, going through each task's own scheduler wrapper so identity, serialization, options
  // and completion handling are preserved. a signed-in global save stays parked until initialized
  function wakeStoreSaves(raw) {
    if (!raw?.savedId) return
    const eligible: Array<{ task: (() => void) & { _waiting_for_saved_id?: number }; seq: number }> = []
    for (const name of ['save_local_store', 'save_global_store'] as const) {
      if (name == 'save_global_store' && !anonymous && !initialized) continue
      const task = raw.tasks?.[name]
      const seq = task?.['_waiting_for_saved_id']
      if (!seq) continue
      eligible.push({ task, seq })
    }
    eligible.sort((a, b) => a.seq - b.seq)
    // the first runs now; a second gets a turn of its own, as two separately fired retries had
    // (in the same turn it replaced the first one's task while that completion was still queued,
    // and the first was told it was cancelled after its write had succeeded)
    for (const [index, { task }] of eligible.entries()) {
      delete task['_waiting_for_saved_id']
      if (index === 0) task()
      else _item(raw.id).dispatch(task, 0)
    }
  }

  // the query scrollToTopWithHistory settled on its way to the top: the layouts of THAT query (the one run
  // synchronously in onEditorChange, and the ones that follow as its newly revealed items render) must
  // not queue their scroll to the query's target or movers, since the explicit scroll to the top would be
  // undone a few frames later; the next query clears it, and its layouts scroll as usual (scroll_top
  // reviews 1-2, 2026-10-03)
  let explicitScrollQuery: string | null = null
  // the query of an entry just restored (onPopState), for as long as the layouts that restoring it causes
  // are still running (updateItemLayout): they yield to the entry's position as to an explicit scroll, and
  // unlike one, no layout after them does
  let restoredScrollQuery: string | null = null
  // no-target top-mover auto-scroll is armed only by intentional query changes and local creations,
  // staying active through their settling layouts unless reader scroll input intervenes
  let allowNoTargetScroll = false
  let allowNoTargetScrollSeq = 0
  const armNoTargetScroll = () => {
    allowNoTargetScroll = true
    allowNoTargetScrollSeq = readerScrollSeq
  }

  // the factor that the items' container has applied: its computed `zoom`, read back where the
  // zoom is set (updateItemLayout); 1 without one
  let appliedZoom = 1
  // an element's offset in its column, in the body's pixels: `offsetTop` times the zoom's factor
  // (the header, the items and the toggles live inside the zoomed container, whose layout offsets
  // are local, unzoomed pixels; the body that scrolls is not zoomed). Without a zoom this IS
  // `offsetTop`, whole numbers included, and it keeps what the column does not count, such as
  // the 10 px that the camera view adds above the column (a rectangle would include them)
  function scrollTopOf(elem: Element | null): number {
    return elem ? (elem as HTMLElement).offsetTop * appliedZoom : 0
  }

  // Measured system top band (100vh - 100lvh, clamped to [4, 60] px) active only in Page mode with
  // "Hide iOS top edge" on (never in Body mode, with the option off, or on translucent /t/ icons).
  // Cached until viewport/padding resize; optional window._measure_top_band override shares the cache.
  let measuredTopBand: number | null = null
  let appliedTopBand = 0
  let appliedTopBandElem: HTMLElement | null = null

  function invalidateTopBand() {
    measuredTopBand = null
  }

  function topBand(): number {
    if (!isClient || !pageScrollMode || !scrollerTrial.hideTopEdge || translucent) return 0
    if (measuredTopBand === null) {
      const override = window['_measure_top_band']
      try {
        measuredTopBand = clampTopBand(typeof override === 'function' ? override() : measureTopBandDiff())
      } catch {
        measuredTopBand = 0
      }
    }
    const band = measuredTopBand
    if (itemsdiv && (appliedTopBand !== band || (band > 0 && appliedTopBandElem !== itemsdiv))) {
      appliedTopBand = band
      appliedTopBandElem = itemsdiv
      if (band > 0) itemsdiv.style.setProperty('--top-band', `${band}px`)
      else itemsdiv.style.removeProperty('--top-band')
    }
    return band
  }

  // effective resting top of the page: header top plus active top band (header's first `band` px above viewport)
  function pageTop(): number {
    if (!headerdiv) return 0
    const band = topBand()
    return scrollTopOf(headerdiv) + band
  }

  // whether the page shows its top (the header; 2 px on either side: scrollTo lands a fractional scrollTop)
  function scrolledToTop() {
    return !headerdiv || Math.abs(scroller.scrollTop - pageTop()) <= 2
  }

  // pair a scroll position with the page's top at that moment so restoring or comparing it survives
  // changes in the 85vh padding above the header (undefined clears any previous stamp on overwrite)
  function scrollStamp(scrollPosition: number | undefined): {
    scrollPosition: number | undefined
    scrollBase: number | undefined
  } {
    return {
      scrollPosition,
      scrollBase: scrollPosition === undefined || !headerdiv ? undefined : pageTop(),
    }
  }

  // scroll to the top with a HISTORY ENTRY, so Back returns to the position (the owner, 2026-10-03):
  // the current state keeps the live position (the scroll listener's copy can be 250 ms stale), a
  // copy of it at the top is pushed as a final state like a tag click's, then the page scrolls;
  // nothing when the top is already in view. With `push: false` (an entry already owned by Clear in
  // resetToTop), scroll to the header and stamp its destination onto that entry without pushing a
  // second step. Returns whether it scrolled
  function scrollToTopWithHistory({
    push = true,
    toggleBox = null,
  }: { push?: boolean; toggleBox?: HTMLTextAreaElement | null } = {}) {
    if (scrolledToTop()) {
      if (!headerdiv || !toggleBox) return false
      if (document.activeElement === toggleBox) {
        toggleBox.blur()
        forgetMindboxRestore()
        return document.activeElement !== toggleBox
      }
      toggleBox.focus({ preventScroll: true })
      return document.activeElement === toggleBox
    }
    // header beyond the scroll range: nothing to scroll to, so push no entry and leave the key to its caller
    const headerTop = pageTop()
    if (scroller.scrollTop < headerTop && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 2) return false
    noteReaderScroll()
    if (!push) {
      scrollTo(headerTop)
      if (headerScrolled) updateState(scrollStamp(headerTop))
      return true
    }
    if (historyOffEntry() || launchKeeps()) {
      scrollTo(headerTop) // no entry where the session has no place in the browser's history
      return true
    }
    // a query still debouncing (typed within 500 ms with the MindBox focused) is settled first, so
    // the entry left describes the query as shown and the pending update pushes no third entry
    if (editorChangePending) {
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      explicitScrollQuery = editorText // this query's layouts yield to the scroll below
      onEditorChange(editorText)
    }
    const current = updatedEntry(currentState(), scrollStamp(scroller.scrollTop))
    replaceState(current)
    const targetTop = pageTop()
    const top = Object.assign(_.cloneDeep(current), {
      scrollPosition: targetTop,
      scrollBase: headerdiv ? targetTop : undefined,
      final: true,
      scrolledToTop: true, // the entry Down undoes (scrollBackWithHistory)
    })
    pushState(top)
    scrollTo(targetTop)
    return true
  }

  // clear the MindBox and scroll to the header as ONE history step (for the key bar's Reset button):
  // one Back returns to the last applied query and live reading position, one Forward returns to
  // empty at the header; an unapplied draft over an empty entry is discarded and delegated to Up
  function resetToTop(options?: { toggleFocus?: boolean }): boolean {
    if (!initialized || modal.visible() || fixed || !userInput()) return false
    const box = textArea(-1)
    const hasLiveText = !!box?.value
    if (!hasLiveText && !editorChangePending)
      return scrollToTopWithHistory(options?.toggleFocus ? { toggleBox: box } : undefined)

    const appliedText =
      returning() && stopView?.index === null ? (window['_mindboxApplied'] ?? '') : (currentState().editorText ?? '')
    const clearsAppliedQuery = appliedText !== ''

    if (clearsAppliedQuery) {
      if (headerScrolled && !popStateScrollPending) updateState(scrollStamp(scroller.scrollTop))
      forceNewStateOnEditorChange = true
      finalizeStateOnEditorChange = true
      replaceStateOnEditorChange = false
    } else {
      forceNewStateOnEditorChange = false
      finalizeStateOnEditorChange = false
      replaceStateOnEditorChange = true
    }

    lastEditorChangeTime = 0
    if (hasLiveText) {
      if (!editor?.clear()) {
        forceNewStateOnEditorChange = false
        finalizeStateOnEditorChange = false
        replaceStateOnEditorChange = false
        return false
      }
    } else {
      onEditorChange('')
    }

    if (clearsAppliedQuery) {
      scrollToTopWithHistory({ push: false })
      return true
    }
    return scrollToTopWithHistory() || true
  }

  // the inverse (the owner, 2026-10-03): Down UNDOES an Up. Back when the current entry is the one an Up
  // pushed (scrolledToTop) and the page is still at the top it brought it to: the cursor returns to the
  // previous entry, the position Up left, and Down adds no entry (the top entry stays reachable by
  // Forward). Nothing otherwise: a page seen away from that top by a scroll event has lost the undo for
  // good (the scroll listener clears the entry's mark at once, so a return to the top by hand, a later Up
  // or a traversal back to the entry does not revive it; the fallback below takes over), another entry is never a Back candidate (a jump's entry is pushed unmarked) (the owner, 2026-10-04: the
  // earlier rule, Back whenever the previous entry showed the same query below, made a jump to the named
  // item's own entry a candidate, so Down toggled between the item and the position, and a scroll by hand
  // after the jump sent Down back to the old position instead of the item), an arrow never changes the
  // query (a tag click's entry is another text; a query typed and still debouncing has a live text the
  // entry lacks: review 0 B1 of scroll_back, Back would have discarded it). history.back() is
  // asynchronous, so a second press before its popstate lands is ignored (the flag is cleared by
  // onPopState, and after a second if no popstate comes). Returns whether it navigated or is navigating
  let scrollBackPending = false
  let scrollBackTimer: ReturnType<typeof setTimeout> | undefined
  // a traversal's restore pending (onPopState): the page still shows the departed view under the
  // destination's index until the early frame lands, so the scroll listener reads no departure from
  // an Up's top before then (after the early frame lands, new reader input clears the Up mark at once)
  let popStateScrollPending = false
  let popStateScrollToken = 0
  let popStateEarlySeq: number | null = null
  function cancelPopStateScroll() {
    popStateScrollToken++
    popStateScrollPending = false
    popStateEarlySeq = null
  }
  function scrollBackWithHistory() {
    if (scrollBackPending) return true
    if (historyOffEntry()) return false // the browser's previous position is not the session's previous entry
    const entry = (i: number) => sessionStateHistory.get(i)
    const current = entry(sessionStateHistoryIndex)
    const previous = entry(sessionStateHistoryIndex - 1)
    if (!current?.scrolledToTop || !scrolledToTop()) return false // only the undo of an Up, at its top
    if (!previous || (previous.editorText || '') != (current.editorText || '')) return false
    if ((editorText || '') != (current.editorText || '')) return false // a query typed, not yet in the entry
    const previousTop = headerdiv ? adjustedScrollPosition(previous, pageTop()) : previous.scrollPosition
    if (!((previousTop ?? -Infinity) > scroller.scrollTop + 2)) return false
    noteReaderScroll()
    scrollBackPending = true
    scrollBackTimer = setTimeout(() => (scrollBackPending = false), 1000)
    history.back()
    return true
  }

  // the FALLBACK of Down (the owner, 2026-10-04): when Back does not apply, Down scrolls to the item the
  // query NAMES (the target: the listing item whose label is the query, or an id: match; the item a tag
  // click lands on), exactly as a tag click's last step does (targetScrollPosition: the item brought to the
  // upper middle of the view when it sits above or below the view, nothing when it is in view), with a
  // history entry when it moves, as Up records one (the current entry keeps the position left, a copy at
  // the new position is pushed as a final state), so the browser's Back returns to the position; the entry
  // is no Back candidate for Down itself (not an Up's), so a further Down does nothing with the item in view.
  // The query, the focus and the item's time stay as they are (a tag click would touch the time and push
  // the query's state).
  // Nothing when the query names no item, or while a typed query is not yet applied (its live text differs
  // from the current entry's, the test scrollBackWithHistory makes: its own layout scrolls to its target
  // when it settles; a re-rank's pending debounce is no typed query). Returns whether it scrolled
  function scrollToTargetWithHistory() {
    const entry = sessionStateHistory.get(sessionStateHistoryIndex)
    if ((editorText || '') != (entry?.editorText || '')) return false
    const y = targetScrollPosition()
    // a destination that is the position (a short view: the in-view rule's lower band and the destination's
    // quarter disagree there, so the item can count as below the view at the very position it was brought
    // to) moves nothing and gets no entry (review 0 B1: a push per press otherwise)
    if (y == null || Math.abs(y - scroller.scrollTop) <= 2) return false
    noteReaderScroll()
    if (historyOffEntry() || launchKeeps()) {
      scrollTo(y) // no entry where the session has no place in the browser's history
      return true
    }
    const current = updatedEntry(currentState(), scrollStamp(scroller.scrollTop))
    replaceState(current)
    const moved = Object.assign(_.cloneDeep(current), {
      ...scrollStamp(y),
      final: true,
      scrolledToTop: false, // never an Up's entry, whatever the entry it was cloned from (review 0 B1)
    })
    pushState(moved)
    scrollTo(y)
    return true
  }

  const JUMP_EVENT = 'mindpage-jump'

  function scrollTo(y, { announce = true } = {}) {
    // NOTE: we add scrollOffset(...) = innerHeight * pinchScale - document.body.offsetHeight on ios
    //       (pinchScale from layout/visual widths rather than visualViewport.scale so page zoom
    //       <100% keeps the delta at 0 while pinch zoom and old-iOS keyboard height deltas hold)
    const dest =
      y + scrollOffset(innerHeight, document.body.offsetHeight, document.documentElement.clientWidth, visualViewport)
    shiftHost?.active?.noteAppJump()
    if (pageScrollMode && announce) window.dispatchEvent(new Event(JUMP_EVENT))
    scroller.scrollTo(0, dest)
    if (ios && headerScrolled && headerdiv && trackedHeaderTop !== null) {
      const headerTop = pageTop()
      if (headerTop === trackedHeaderTop) restedAtHeader = sampleAtTop(headerTop)
    }
    // console.trace()
  }

  let padding = 0
  let lastViewHeight = 0
  function updateVerticalPadding(skip_scroll = false) {
    if (ios) return // disabled on ios due to scrolling inconsistencies before/after focus (i.e. virtual keyboard)
    if (!itemsdiv) return
    // replace "vh" units with "px" which is better supported on android (and presumably elsewhere also)
    // in particular on android "vh" units can cause jitter or flicker during scrolling tall views
    // as a nice side effect this ensures header stays in view (precisely) on ios
    // we use visualViewport.height since it is also used for scrolling
    // note viewport height can change frequently, e.g. for virtual keyboards
    const viewHeight = visualViewport.height * visualViewport.scale
    if (viewHeight == lastViewHeight) return
    // console.debug(`updating vertical padding for new height ${viewHeight} != ${lastViewHeight}`)
    const prevScrollTop = scroller.scrollTop
    const prevPadding = itemsdiv.querySelector('.column-padding').offsetHeight
    padding = 0.85 * viewHeight // matches .items padding-bottom and .column-padding height
    // console.debug(`updating vertical padding to ${padding} for viewHeight ${viewHeight}, was ${lastViewHeight}`)
    // padding += Math.max(0, 20 - (prevScrollTop + padding - prevPadding))
    itemsdiv.querySelectorAll('.column-padding').forEach((div: HTMLElement) => (div.style.height = padding + 'px'))
    // adjust bottom padding and then scroll position to prevent jumping
    itemsdiv.style.paddingBottom = padding + topBand() / appliedZoom + 'px'
    itemsdiv.style.setProperty('--view-height', viewHeight + 'px') // (the first column's least height, in the styles)
    lastViewHeight = viewHeight
    if (!skip_scroll) scrollTo(prevScrollTop + (padding - prevPadding) * appliedZoom, { announce: false }) // both paddings are local pixels
  }

  // On iOS, keep a page resting at the header aligned when the first column's padding changes.
  // Rest is established only by the headerScrolled latch, zoom sync, and scrolling while the
  // header's top matches `trackedHeaderTop`; the observer only keeps or clears it.
  let trackedHeaderTop: number | null = null
  let restedAtHeader = false
  let atTop = false
  let lastScrollTop: number | null = null

  function sampleAtTop(top: number, scrollTop = scroller.scrollTop): boolean {
    lastScrollTop = scrollTop
    atTop = Math.abs(scrollTop - top) <= 2
    return atTop
  }

  function syncHeaderTop() {
    if (!ios || !headerdiv) return
    trackedHeaderTop = pageTop()
    restedAtHeader = sampleAtTop(trackedHeaderTop) && headerScrolled
  }

  function holdHeaderOnPaddingChange() {
    if (!headerdiv) return
    invalidateTopBand()
    const prevHeaderTop = trackedHeaderTop
    const nextHeaderTop = pageTop()
    trackedHeaderTop = nextHeaderTop
    if (lastScrollTop !== null) atTop = Math.abs(lastScrollTop - nextHeaderTop) <= 2
    if (!restedAtHeader) return
    if (!headerScrolled || prevHeaderTop === null || nextHeaderTop === prevHeaderTop) return
    const active = document.activeElement
    const fieldFocused = !!active && active !== document.body && active !== document.documentElement
    const vv = window.visualViewport
    const pinched = !!vv && vv.width > 0 && Math.abs(document.documentElement.clientWidth - vv.width) >= 1
    if (
      !popStateScrollPending &&
      !fieldFocused &&
      !pinched &&
      Math.abs(scroller.scrollTop - prevHeaderTop) <= 2 &&
      Math.abs(scroller.scrollTop - nextHeaderTop) > 0.5
    ) {
      shiftHost?.active?.noteAppJump()
      scroller.scrollTo(0, nextHeaderTop)
    }
    restedAtHeader = sampleAtTop(nextHeaderTop)
  }

  function observeHeaderPadding(node: HTMLElement, active: boolean) {
    if (!active || typeof ResizeObserver == 'undefined') return
    syncHeaderTop()
    const observer = new ResizeObserver(holdHeaderOnPaddingChange)
    observer.observe(node)
    return {
      destroy() {
        observer.disconnect()
        trackedHeaderTop = null
        restedAtHeader = false
      },
    }
  }

  function getDocumentWidth() {
    // we use document width because it is invariant to zoom scale but sensitive to font size
    // also window.outerWidth can be stale after device rotation in iOS Safari
    // we divide by the validated zoom factor (never appliedZoom, which refreshes inside layout)
    return document.documentElement.clientWidth / (zoom?.factor ?? 1)
  }

  let indexFromId = new Map<string, number>() // present and empty before the first indexing: the receipt path's `visibleNow` reads it during initialization (see hiddenItems)
  let itemsdiv
  let lastZoomElem = null
  let lastAppliedZoom = ''
  let headerdiv
  let consolediv
  let headerScrolled = false
  const nativeShellAtLoad = isClient && readNativeAuthHandler(window, fixed) !== null
  let nativeAttemptStarted = false, nativePageHidden = false, nativeNeedsReload = false, authStateReceived = false
  let confirmedUid: string | null = null
  let nativeSignIn: { id: string; phase: 'waiting' | 'submitted'; handler: NativeAuthHandler } | null = null
  let nativeSignInPhase: 'waiting' | 'submitted' | null = null
  let nativeDeferredRestoreStamp: (() => void) | null = null
  let reloadAfterExternalAuth: ReturnType<typeof createExternalAuthReloader> | null = null
  $: useNativeShellUi = nativeShellAtLoad || nativeAttemptStarted
  $: nativeGuardActive = useNativeShellUi && (nativeSignInPhase === 'submitted' || nativeNeedsReload || signingOut || signedOut)
  let loadingVisible = true
  let signInRecovery = false
  $: loadingVisible = !user || !initialized || !headerScrolled || renderingVisibleItems || signingIn || signingOut || reloading || nativeNeedsReload || (useNativeShellUi && signedOut)
  $: showSignInWaitingBar = loadingVisible && (nativeNeedsReload || ((signingIn || signInRecovery) && !signingOut))
  $: showSignInBar =
    showSignInWaitingBar ||
    (isClient && !loadingVisible && !!signInTrialLabel && !signedin && !fixed && !isSharedOrigin(location.hostname))
  $: if (isClient && scrollerRemembered && !loadingVisible && modal && signedin && !anonymous && !admin && !fixed && user?.uid === PUBLISHER_UID && !clearingFirestoreCache && !firestore_shutdown_prompted) {
    scrollerRemembered = false
    if (staleScrollerLabels) {
      const labels = staleScrollerLabels.join(', ')
      staleScrollerLabels = null
      _modal_alert(literalText(`Remembered Page mode: outdated items (${labels}). Update them, or use /_scroller to reset to Body, then reload.`))
    }
  }
  let dotCount = 0
  let columnCount = 0
  let toggles = []
  let newestTime = 0
  let oldestTime = Infinity
  let oldestTimeString = ''
  let defaultHeaderHeight = 0
  let defaultItemHeight = 0 // if zero, initial layout will be single-column
  let totalItemHeight = 0
  let lastFocusedEditElement = null
  let lastScrolledTarget
  let disableScrollingOnLayout = false
  let lastLayoutTime = 0
  let showDotted = false
  const separatorHeight = 80

  // THE WIDTH THE CURRENT LAYOUT WAS COMPUTED AT, owned by updateItemLayout because that is what
  // invalidates it. It used to be checkLayout's private memo of the last width it OBSERVED, which
  // wedged the page whenever a layout ran from another trigger (onItemResized/tryLayout, a _resize
  // handler) while checkLayout was inside its 250ms scroll/resize suppression: a 1200 -> 900 -> 1200
  // round trip that fits in one window left columnCount at 1 with the memo still reading 1200, so
  // every later check said "width-same" and nothing ever relaid out. Diagnosed from the decision
  // trace below; see issues/MindPage Column Layout Stalls After Growing Back.md
  let lastDocumentWidth = 0
  // THE TIME OF THE LAST LAYOUT AT A NEW DOCUMENT WIDTH (a window resize, a rotation, a zoom) and the position
  // the last target scroll left: a reflow is corrected by the layouts of its window (reflowCorrecting below)
  let widthChangeTime = 0
  let reflowScrollTop = null
  let layoutCount = 0 // exposed as window.__layoutCount for tests
  // the time rows regroup when the APPLIED ranking's query changed (set where onEditorChange sorts, so a
  // layout during the editor's debounce or before the items are initialized certifies no query: time_rows
  // review 0 B1/B2), unless the regroup would move the target in view (the owner, 2026-10-07: the arrow
  // keys navigate through a query change, and a row inserted above the item being read pushed it down;
  // see updateItemLayout), on the owner's explicit time change (onItemTouch, forced: the groups follow
  // whatever moves) and on a column change; the first layout regroups (see updateItemLayout and
  // regroupTimeRows in src/layout.ts)
  let regroupTimeRowsPending = true
  let regroupTimeRowsForced = true // the pending regroup runs whatever it moves
  let lastLayoutTarget = null // the target of the last layout: the item the reader was on at a query change
  let lastRankedQuery = null
  let lastTimeRowsColumns = null

  // whether a layout corrects the target's position for a reflow: within 2 s of the layout at the new document
  // width, a bound that covers the layouts its re-measured heights trigger (a multi-column reflow distributes
  // the items by the heights measured at the old width first; the bound is a safety net, not a proof that the
  // reflow settled), and only while nobody scrolled away from the position the last target scroll left (the
  // owner's scroll, an Up, a Back, a clamp: a newer scroll supersedes the correction, which neither the
  // mover rule nor explicitScrollQuery covers for a settled query; the correction's own scroll lands on that
  // position and keeps the window). Checked at the layout and again when its flush completes
  function reflowCorrecting() {
    return Date.now() - widthChangeTime < 2000 && (reflowScrollTop == null || Math.abs(scroller.scrollTop - reflowScrollTop) <= 2)
  }

  function updateItemLayout(earlyReaderScrollTime: number | null = null, queryChanged = false) {
    busyRecord.start(BUSY_STEPS.layout)
    try {
      return _updateItemLayout(earlyReaderScrollTime, queryChanged)
    } finally {
      busyRecord.end()
    }
  }
  function _updateItemLayout(earlyReaderScrollTime: number | null = null, queryChanged = false) {
    // NOTE: first layout is via checkLayout w/ 0 items, 0 height
    //       second is via initialize -> onEditorChange w/ >0 items, 0 height
    //       subsequent layouts are via onItemResized -> tryLayout w/ >0 items, >0 height
    // console.debug('updateItemLayout', items.length, _.sum(items.map(item => item.height)))
    editingItems = []
    focusedItem = -1
    indexFromId = new Map<string, number>()
    dotCount = 0

    // set zoom (if any) on items div, keeping a page resting at the header aligned to its new position
    const nextZoom = zoom?.text ?? ''
    if (itemsdiv && (itemsdiv != lastZoomElem || nextZoom != lastAppliedZoom)) {
      const prevZoom = itemsdiv.style.zoom
      const wasAtTop = headerScrolled && scrolledToTop()
      itemsdiv.style.zoom = nextZoom
      appliedZoom = parseFloat(getComputedStyle(itemsdiv).zoom) || 1
      itemsdiv.style.setProperty('--zoom-factor', String(appliedZoom)) // (the `t` icon's inset, below, is divided by it)
      ownCaret.update(s => (s.zoom === appliedZoom ? s : { ...s, zoom: appliedZoom }))
      // the first column's floor (in the styles) is for a window that has had a zoom (including a
      // nonempty startup setting that now resolves to 1, such as `calc(85%)` or `100%`), and stays
      // for it: a short page must still reach the header when a zoom is cleared or ignored. A window
      // that started with no setting and never had a zoom keeps its geometry as it was
      if (appliedZoom != 1 || hasStartupZoom) itemsdiv.classList.add('zoomed')
      lastZoomElem = itemsdiv
      lastAppliedZoom = nextZoom
      if (wasAtTop && headerdiv && itemsdiv.style.zoom != prevZoom) scrollTo(pageTop(), { announce: false })
      if (ios && itemsdiv.style.zoom != prevZoom) syncHeaderTop()
      if (shellEdges && itemsdiv.style.zoom != prevZoom) cutHeaderButtons()
    }
    const documentWidth = getDocumentWidth()
    // a reflow (a window resize, a rotation, a zoom): the layouts of its window correct the target's position
    // (see the scrolling below), and the items re-render below so their heights are re-measured at once
    const reflow = lastDocumentWidth > 0 && documentWidth != lastDocumentWidth
    if (reflow) {
      widthChangeTime = Date.now()
      reflowScrollTop = null
      shiftHost?.active?.onReflow()
    }
    if (queryChanged) shiftHost?.active?.onNavigation()
    const minColumnWidth = 700 // the column-count divisor: one column per 700 px of document width (columns grow to .column max-width)
    columnCount = Math.max(1, Math.floor(documentWidth / minColumnWidth))
    let target = null
    lastLayoutTime = Date.now()
    layoutCount++
    // record the heights this layout used: onItemResized triggers the next layout on cumulative
    // drift from THESE values, since per-event deltas can each stay under the threshold (e.g.
    // images loading one by one) while the layout drifts arbitrarily far from reality
    items.forEach(item => (item.layoutHeight = item.height))
    // showDotted = false; // auto-hide dotted
    resizeHiddenColumn()
    // when columnCount changes the column divs are recreated by the each block after this pass,
    // dropping the inline width, so it is re-applied post-flush (a zero-width hidden column makes
    // off-screen renders measure zero, e.g. charts skip rendering; see tests/e2e/layout.spec.ts)
    tick().then(resizeHiddenColumn)
    updateVerticalPadding()

    // bookkeeping pass (component state the layout does not depend on)
    items.forEach((item, index) => {
      item.index = index
      indexFromId.set(item.id, index)
      if (item.dotted) dotCount++
      if (item.editing) editingItems.push(index)
      if (item.dotted && item.editing) showDotted = true
      if (item.focused) focusedItem = index
      if (item.target) target = item
    })

    // the per-item layout pass is extracted and table-tested with synthetic heights (see
    // layoutItems in src/layout.ts); it mutates the items' layout fields and returns the
    // aggregates used for scrolling below. those mutations are NOT assignments to `items`, so
    // nothing invalidates the each blocks that render them: the column a change assigns is
    // otherwise only picked up when some later update happens to invalidate items (the periodic
    // time-string pass, a resize, an edit), which is why a page could compute its wrap in under
    // two seconds and show it ten seconds later. the signature below re-renders when — and only
    // when — a rendered layout field actually changed
    const layoutSignature = () => items.map(item => `${item.column},${item.nextColumn},${item.timeString},${item.timeOutOfOrder ? 1 : 0}`).join('|')
    const layoutBefore = layoutSignature()
    // the time rows are regrouped on a QUERY CHANGE (the applied ranking's, see regroupTimeRowsPending) or a
    // change of the columns, the explicit inputs a reader expects to re-lay the page out; every other
    // layout (an item's render or resize, a remote change, a re-ranking soft-touching the named item)
    // keeps each row as it is, its text refreshed (see regroupTimeRows in src/layout.ts). the shown count
    // plays no part: the grouping runs over every item, hidden ones included, so a "show more" reveals
    // rows already grouped, and the count itself follows the time groups a soft touch changes
    const config = {
      columnCount,
      headerHeight: headerdiv ? headerdiv.offsetHeight : defaultHeaderHeight,
      screenHeight: outerHeight / appliedZoom, // (in the zoomed container's own pixels, as the heights it is compared with)
      defaultItemHeight,
      separatorHeight,
      hideIndex,
      fixed,
      timeString: itemTimeString,
    }
    let regroupTimeRows = columnCount != lastTimeRowsColumns
    const previousTarget = lastLayoutTarget
    lastLayoutTarget = target
    if (regroupTimeRowsPending && items.length) {
      // a query change's regroup is decided here, once: skipped when it would move what the owner is
      // reading (regroupMovesReader: the target in view in its place, or the previous target in view,
      // whose place the target takes or which keeps its own; an element on the page, in the band the
      // navigation's scroll leaves alone; the owner, 2026-10-07: the arrow keys navigate through a query
      // change too, and a row the regroup put above the item being read, or took from it, shifted it),
      // unless forced (an explicit time change, the initial grouping); an empty corpus consumes nothing
      regroupTimeRows ||= regroupTimeRowsForced || !regroupMovesReader(items, config, target ? target.index : -1, items.indexOf(previousTarget), targetInView)
      regroupTimeRowsPending = regroupTimeRowsForced = false
    }
    const layout = layoutItems(items, { ...config, regroupTimeRows })
    lastTimeRowsColumns = columnCount
    // a reflow re-renders the items whatever the signature: the heights are re-measured in their afterUpdate
    // (onItemResized), and a drift past the threshold lays out again within the correction window above;
    // a layout that kept the distribution otherwise left the model's heights stale until the time-string
    // pass below re-rendered the items, up to 10 s later
    if (layoutSignature() != layoutBefore || reflow) items = items // render the new layout
    const topMovers = layout.topMovers
    newestTime = layout.newestTime
    oldestTime = layout.oldestTime
    oldestTimeString = layout.oldestTimeString
    totalItemHeight = layout.totalItemHeight

    checkIfRenderingVisibleItems()
    // THE LAYOUT CORE SUCCEEDED, so certify the width it ran at (see lastDocumentWidth). stamping
    // it at the top -- next to columnCount, where it reads naturally -- would certify a layout that
    // then threw, and checkLayout would report width-same forever exactly as before. everything
    // below is scrolling, which is allowed to fail without invalidating the layout
    lastDocumentWidth = documentWidth

    // as soon as header is available, scroll down to header and set flag gating page visibility.
    // the flag latches only if the scroll actually LANDED: this runs before the items have been
    // measured, so the document can still be shorter than the target and the browser silently
    // clamps the scroll — leaving the header a little below the top with the column padding
    // visible above it, permanently, since nothing tried again. it is only visible on short
    // columns (a new account, a page with few items) because a tall one already exceeds the
    // target at first layout. retrying on the next layout pass costs nothing and self-corrects
    if (headerdiv && !headerScrolled) {
      const headerTop = pageTop()
      scrollTo(headerTop)
      // on an active `t` icon (100vh body), if innerHeight starts shorter than body at boot,
      // scrollTo's offset undershoots headerTop and a later resize alone does not re-lay
      // out; try scrolling straight to the header once and keep the landing check below
      if (translucent && scroller.scrollTop < headerTop - 2) {
        scroller.scrollTo(0, headerTop)
      }
      // 2px tolerance, not 1: scrollTo lands a FRACTIONAL scrollTop (device-pixel
      // quantization) while target can be fractional/rounded, so the gap can reach ~2px --
      // observed live 2026-08-31 (scrollTop 1251.82 vs offsetTop 1253), which left
      // headerScrolled false forever and the loading overlay opaque over a fine page
      const scrollTop = scroller.scrollTop
      headerScrolled = scrollTop >= headerTop - 2
      sampleAtTop(headerTop, scrollTop)
      if (ios && headerScrolled) syncHeaderTop()
    }

    // from this point we try to auto-scroll for layout changes
    // we need to be careful as layout updates are often triggered in the background
    const toggled = toggleResized // (a toggle's tap, and no input of the owner's since: see onItemResized)
    const collapsed = collapsedToggle
    collapsedToggle = null
    if (disableScrollingOnLayout) return // scrolling disabled explicitly
    const noTargetScrollSeq =
      allowNoTargetScroll && readerScrollSeq === allowNoTargetScrollSeq ? allowNoTargetScrollSeq : null
    if (allowNoTargetScroll && (!renderingVisibleItems || noTargetScrollSeq === null)) allowNoTargetScroll = false

    // first question for scrolling is whether we are actively editing an item
    // this should be focusedItem, but we check for consistency with document.activeElement as well
    // note the editing element (textarea) can change due to layout changes, esp. when items switch columns
    // we scroll to caret when the textarea changes (since last layout) OR when editing item moves
    // we cancel if there is any other scrolling during dispatch
    let activeEditItem
    if (focusedItem >= 0) {
      const div = document.querySelector('#super-container-' + items[focusedItem].id) as HTMLElement
      if (!div) console.warn('focusedItem missing on page')
      else if (!div.contains(document.activeElement)) console.warn('focusedItem does not contain activeElement')
      else activeEditItem = items[focusedItem].id
    }
    // on the early layout path (onItemResized), yield deferred scrolls if a reader scroll arrived since layout started
    const readerScrolledSince = () => earlyReaderScrollTime != null && lastReaderScrollTime != earlyReaderScrollTime
    if (activeEditItem) {
      // console.debug('detected edit item')
      const dispatchTime = Date.now()
      update_dom().then(() => {
        if (lastScrollTime > dispatchTime || readerScrolledSince() || modal.visible() || deleteConfirmPending) return // cancel on scroll or open modal since dispatch
        // the edited item can be gone by now (a child created by Ctrl+Enter and deleted at once
        // with Ctrl+Backspace): its id resolves to no index, and there is nothing to scroll to
        const index = indexFromId.get(activeEditItem)
        if (index == undefined) return
        const textarea = textArea(index)
        if (textarea && (!textarea.isSameNode(lastFocusedEditElement) || __item(activeEditItem).mover)) {
          // console.debug('scrolling to edit item')
          textarea.focus({ preventScroll: toggled }) // ensure focus on textarea
          if (!toggled) restoreItemEditor(activeEditItem)
        }
        lastFocusedEditElement = textarea // prevent scroll-to-caret on next layout
        scrollCollapsedToggle(collapsed)
      })
    } else if (collapsedToggleActive(collapsed)) {
      update_dom().then(() => scrollCollapsedToggle(collapsed))
    } else {
      // at this point we know we are not actively editing any item
      // if target (highlighted) item exists and has moved, we scroll it back into view if needed
      // we do not scroll to unchanged target except while still rendering visible items (e.g. page init)
      // or while a reflow is corrected (reflowCorrecting; the owner, 2026-10-11): a change of the document
      // width moves the items under a scroll position that stays, so the target is brought back into view
      // when the reflow pushed it out (scrollToTarget is a no-op for a target in view); the no-target branch
      // below is as it was
      // if no target & no narration, we scroll to the top (upper-most) mover across all columns
      // we do NOT cancel for other scrolling during dispatch as multiple layouts/scrolls are common (e.g. page init)
      // the layouts that restoring an entry causes yield to the entry's position (onPopState): this one is
      // the last of them once the query has changed or its visible items are rendered, and the entry's
      // position then stands for the target's scroll. A later reflow corrects the target again: marked as an
      // explicit scroll, which lasts until the query changes, a restored view was never corrected (Back to a
      // named item, then a rotation, and the item could leave the view: review 4 of scroll_history)
      const restored = restoredScrollQuery === editorText
      if (restoredScrollQuery !== null && (!restored || !renderingVisibleItems)) {
        restoredScrollQuery = null
        if (restored && target) lastScrolledTarget = target.id
      }
      const moved = target?.mover && (target.id != lastScrolledTarget || renderingVisibleItems)
      if (target && (moved || reflowCorrecting())) {
        // console.debug('target moved')
        const dispatchTime = Date.now()
        const explicit = restored || explicitScrollQuery === editorText // an explicit scroll, or a restore's, won for this query
        const dispatchActive = document.activeElement
        const withholdAtDispatch = shouldWithholdTargetScroll({
          queryChanged,
          now: dispatchTime,
          widthChangeTime,
          activeElement: dispatchActive,
          inDialog: Boolean(modal?.contains(dispatchActive)),
        })
        update_dom().then(() => {
          // if (lastScrollTime > dispatchTime) return // cancel on scroll since dispatch
          if (readerScrolledSince()) return
          if (!moved && !reflowCorrecting()) return // the correction superseded while the layout flushed
          // console.debug('scrolling to target')
          const flushActive = document.activeElement
          const withhold =
            withholdAtDispatch ||
            shouldWithholdTargetScroll({
              queryChanged,
              now: Date.now(),
              widthChangeTime,
              activeElement: flushActive,
              inDialog: Boolean(modal?.contains(flushActive)),
            })
          if (!explicit) scrollToTarget({ move: !withhold })
          lastScrolledTarget = target.id
          reflowScrollTop = scroller.scrollTop // the position this scroll left (reflowCorrecting)
        })
      } else if (!target && !narrating && noTargetScrollSeq !== null && _.min(topMovers) < items.length) {
        // console.debug('detected movers', !!target)
        const explicit = restored || explicitScrollQuery === editorText // an explicit scroll, or a restore's, won for this query
        update_dom().then(() => {
          if (explicit || readerScrolledSince() || readerScrollSeq !== noTargetScrollSeq) return
          // if (lastScrollTime > dispatchTime) return // cancel on scroll since dispatch
          const itemTop = _.min(
            topMovers.map(index => {
              if (index == items.length) return Infinity // nothing in this column
              const div = document.querySelector('#super-container-' + items[index].id)
              if (!div) return Infinity // item hidden, have to ignore
              return scrollTopOf(div)
            })
          )
          // console.debug('scrolling to top mover', itemTop, document.body.scrollTop, topMovers.toString(), !!target)
          // scroll up to item if needed, bringing it to ~upper-middle, snapping to header (if above mid-screen)
          if (itemTop < scroller.scrollTop)
            scrollTo(Math.max(pageTop(), itemTop - visualViewport.height / 4))
        })
      }
    }
  }

  let images // permanent fname to temporary url map
  let images_loading // images being loaded
  if (isClient) {
    images = window['_images'] = {}
    images_loading = window['_images_loading'] = {}
  }

  function onPastedImage(url: string, file: File, size_handler = null) {
    // note inserted images also trigger this function via Modal.svelte
    // console.debug('pasted image', url)
    const start = Date.now()
    return new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.readAsArrayBuffer(file) // returns code points <= 255
      reader.onload = e => {
        const bytes = new Uint8Array(e.target.result as ArrayBuffer)
        if (size_handler) size_handler(bytes.length)
        const file_hash = hash(bytes)
        const fname = `${user.uid}/images/${file_hash}` // short fname is just hash
        if (readonly) images[fname] = url // skip upload
        if (images[fname]) {
          resolve(file_hash)
          return
        }
        if (anonymous) {
          console.debug(`uploading image ${fname} (${bytes.length} bytes) ...`)
          uploadBytes(ref(getStorage(firebase), `${user.uid}/images/${file_hash}`), file) // mime type from file
            .then(snapshot => {
              console.debug(`uploaded image ${fname} (${bytes.length} bytes) in ${Date.now() - start}ms`)
              images[fname] = url
              resolve(file_hash)
            })
            .catch(e => {
              console.error(e)
              reject(e)
            })
        } else {
          const encrypt_start = Date.now()
          // the FENCED byte path (review 93 §2.3): the built-in image publication carries the
          // identity fence to uploadBytes; the value-only _encrypt_bytes wrapper remains for
          // programmatic callers, whose publication is outside the application guarantee
          const prepare: Promise<{ value: Uint8Array; fence: () => undefined }> = kdfWriteEnabled()
            ? encryptV1ForWrite(key => encryptV1Bytes(bytes, key))
            : acquireV0Secret(true /* new_phrase */).then(async v0secret => ({
                value: await encryptBytesWithSecret(bytes, v0secret),
                fence: () => undefined,
              }))
          prepare
            .then(({ value: cipher, fence }) => {
              const encrypt_time = Date.now() - encrypt_start
              console.debug(`uploading encrypted image ${fname} (${cipher.length} bytes, ${bytes.length} original) ...`)
              fence() // immediately before the upload enqueue (review 92 §2)
              return uploadBytes(ref(getStorage(firebase), `${user.uid}/images/${file_hash}`), cipher, {
                contentType: file.type,
              }).then(snapshot => {
                console.debug(
                  `uploaded encrypted image ${fname} (${cipher.length} bytes) in ${Date.now() - start}ms ` +
                    `(encryption took ${encrypt_time}ms)`
                )
                images[fname] = url
                resolve(file_hash)
              })
            })
            .catch(e => {
              // acquisition, encryption, fence AND upload failures all REJECT (review 93 §2.3):
              // swallowing them left the image insertion hanging forever
              console.error(e)
              reject(e)
            })
        }
      }
      reader.onerror = e => {
        console.error(e)
        reject(e)
      }
    })
  }
  function onImageRendering(src: string): any {
    // drop any protocol/hostname that may have been added by browser for relative names
    const url_base = location.protocol + '//' + location.host + '/'
    if (src.startsWith(url_base)) src = src.replace(url_base, '')
    // drop existing <uid|sharer>/images/ prefix if any
    src = src.replace(new RegExp('^(?:' + user.uid + '|' + sharer + ')\\/images\\/([0-9a-fA-F]+)$'), '$1')
    // prefix <uid>/images/ automatically for hex src or (<sharer>/uploads/public/images/ in fixed/shared mode)
    if (src.match(/^[0-9a-fA-F]+$/)) {
      if (fixed) src = `${sharer}/uploads/public/images/${src}`
      else src = `${user.uid}/images/${src}`
    }
    if (
      !src.startsWith(`${user.uid}/images`) &&
      !src.startsWith('anonymous/images/') &&
      !src.startsWith(`${sharer}/uploads/public/images/`)
    )
      return { src } // external image, leave as is
    if (images[src]) return { src: images[src] } // image ready, replace src immediately
    return {
      /* transparent pixel suitable for css animation */
      src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII',
      _src: src,
      _pending: Date.now(),
    } // image pending download from _src via onImageRendered
  }

  function onImageRendered(img: HTMLImageElement) {
    // console.debug("image rendered", img.src);
    if (!img.hasAttribute('_pending')) return // nothing to do
    let src = img.getAttribute('_src')
    // prefix <uid>/images/ automatically for hex src or (<sharer>/uploads/public/images/ in fixed/shared mode)
    src = src.replace(new RegExp('^(?:' + user.uid + '|' + sharer + ')\\/images\\/([0-9a-fA-F]+)$'), '$1') // drop existing prefix
    if (src.match(/^[0-9a-fA-F]+$/)) {
      if (fixed) src = `${sharer}/uploads/public/images/${src}`
      else src = `${user.uid}/images/${src}`
    }
    if (images[src]) {
      img.src = images[src]
      img.removeAttribute('_pending') // done loading alternate _src
          img.removeAttribute('_failed'), img.removeAttribute('_retries') // recovered
      return img.src // return url directly, no need to wrap in a promise
    }
    function onImageFailed(e) {
      // the FIRST failure releases the page (owner-directed 2026-08-29): the img is counted as
      // rendered in its failed state, so item.pendingElems stops holding the page-level loading
      // overlay while any retries continue underneath (a later success repaints the img). before
      // this, one invalid src (e.g. an image hash pasted from another account, which resolves
      // under this account's prefix and 404s forever) held the overlay over the whole page
      img.setAttribute('_failed', Date.now().toString())
      if (!img.hasAttribute('_rendered')) {
        img.setAttribute('_rendered', Date.now().toString())
        img.onload?.(new Event('load')) // the rendering path's completion hook: resize + pendingElems recount
      }
      if (!img.hasAttribute('_pending')) return // already resolved or terminal
      // EXACT-code terminal set (review 135 §2.3 — substring matching accidentally caught
      // storage/unauthorized-app, and unauthenticated can recover after token refresh since
      // every attempt fetches fresh tokens): a missing (404) or forbidden (403) object cannot
      // appear by retrying, and cipher failures (CipherError, or the raw v0 OperationError)
      // are deterministic for the same bytes and key. everything else — unauthenticated,
      // unauthorized-app, retry-limit, unknown — takes the bounded retry path: the existing
      // backoff (1x TOTAL time since pending), capped at 5 retries, which with the 15s sdk
      // window means surfaced failures at ~15s/45s/105s/225s/465s/945s — give-up after ~16
      // minutes of quiet background retrying (the page was already released at first failure)
      const terminal =
        e?.code == 'storage/object-not-found' ||
        e?.code == 'storage/unauthorized' ||
        e instanceof CipherError ||
        e?.name == 'OperationError'
      const retries = parseInt(img.getAttribute('_retries') ?? '0')
      if (terminal || retries >= 5) {
        console.error(`image ${src} failed ${terminal ? 'terminally' : `after ${retries} retries`}`, e)
        img.removeAttribute('_pending') // give up: img stays in its failed (_failed) state
        return
      }
      img.setAttribute('_retries', (retries + 1).toString())
      const delay = Date.now() - parseInt(img.getAttribute('_pending'))
      console.debug(`retrying downloading image ${src} (${retries + 1}/5) after ${delay}ms ...`)
      setTimeout(() => onImageRendered(img), delay)
    }
    // ONE raw load per source, kept in images_loading WITHOUT a catch so it rejects with the
    // ORIGINAL storage/cipher error for EVERY coalesced consumer (review 135 §2.1: a catch
    // here fulfilled with undefined, converting a terminal 404 into a retryable generic error
    // for the second image of the same source). each consuming image attaches its own
    // success/failure handling below
    let load = images_loading[src]
    if (!load) {
      console.debug(`downloading image ${src} ...`)
      const start = Date.now()
      const storage = getStorage(firebase)
      // bound the sdk's INTERNAL 5xx/network retry window (default 2 minutes) so transient
      // failures surface to onImageFailed promptly. REQUEST-SCOPED: getBlob captures the value
      // synchronously into its request before any async token work, so restoring immediately
      // after the call cannot race, and every other storage operation keeps the default policy
      const prev_retry_time = storage.maxOperationRetryTime
      storage.maxOperationRetryTime = 15_000
      let blob_promise: Promise<Blob>
      try {
        blob_promise = getBlob(ref(storage, src))
      } finally {
        storage.maxOperationRetryTime = prev_retry_time
      }
      load = images_loading[src] = blob_promise.then(blob => {
        if (src.startsWith('anonymous/') || src.startsWith(`${sharer}/uploads/public/images/`)) {
          // user is anonymous OR image is public, so we can use blob as is ...
          console.debug(
            `downloaded unencrypted image ${src} (${blob.type}, ${blob.size} bytes) in ${Date.now() - start}ms`
          )
          const url = URL.createObjectURL(blob)
          images[src] = url // add to cache
          return { url, type: blob.type }
        } else {
          // we need to decrypt the image blob using personal secret ...
          return blob.arrayBuffer().then(buffer => {
            const decrypt_start = Date.now()
            return decrypt_bytes(new Uint8Array(buffer)).then((array: Uint8Array<ArrayBuffer>) => {
              let type = blob.type
              if (type == 'application/octet-stream') {
                // image type is prefixed (older images only)
                type = byteArrayToString(array.subarray(0, array.indexOf(';'.charCodeAt(0))))
                array = array.subarray(array.indexOf(';'.charCodeAt(0)) + 1)
              }
              const decrypted = new Blob([array], { type }) // decrypted blob
              console.debug(
                `downloaded encrypted image ${src} (${type}, ${array.length} bytes) in ${Date.now() - start}ms ` +
                  `(decryption took ${Date.now() - decrypt_start}ms)`
              )
              const url = URL.createObjectURL(decrypted)
              images[src] = url // add to cache
              return { url, type }
            })
          })
        }
      })
      // identity-guarded cleanup: only THIS load removes its entry (a later reload of the same
      // source must not be deleted by this settling), and the branch never leaks a rejection
      const this_load = load
      void this_load
        .finally(() => {
          if (images_loading[src] === this_load) delete images_loading[src]
        })
        .catch(() => {})
    }
    return load
      .then(({ url, type }) => {
        img.src = url
        img.setAttribute('_type', type)
        img.removeAttribute('_pending') // done loading alternate _src
        img.removeAttribute('_failed'), img.removeAttribute('_retries') // recovered
        return img.src
      })
      .catch(onImageFailed)
  }

  function onEditorFocused(focused: boolean) {
    // NOTE: this does not capture cmd-tilde switching, and in fact none of the window/document focus events seem to fire in that case (e.g. see http://output.jsbin.com/rinece), and indeed document.activeElement and document.hasFocus() remain unchanged; a workaround is to hit a modifier key such as Shift or Alt post-switch to be detected by editor keydown handlers below
    if (focused && !ios && !android) focus() // on mobile, element focus stays local (trusted press/key claims app focus)
  }

  // editor keydown handlers have same logic as in window onKeyDown (see below)
  function onEditorKeyDown(e: KeyboardEvent) {
    if (!e.metaKey && ((!ios && !android) || focusInputActive())) focus()
  }
  function onItemEditorKeyDown(e: KeyboardEvent) {
    if (!e.metaKey && ((!ios && !android) || focusInputActive())) focus()
  }

  function isSpecialTag(tag) {
    return (
      tag == '#log' || // visible
      tag == '#todo' || // visible, no special behavior, just want to exclude from missingTags
      tag == '#menu' ||
      tag == '#context' ||
      tag == '#init' ||
      tag == '#welcome' ||
      tag == '#listen' ||
      tag == '#async' ||
      tag == '#debug' ||
      tag == '#autorun' ||
      tag == '#autodep' ||
      tag == '#style' ||
      tag == '#spell' ||
      tag == '#nospell' ||
      !!tag.match(/^#pin(?:\/|$)/) ||
      !!tag.match(/\/pin(?:\/|$)/) ||
      specialTagFunctions.some(f => f(tag))
    )
  }

  // returns "alternative tags" for dependency analysis and tag search/highlights
  function altTags(tag) {
    // note #log and #todo are visible special tags and do not need alts
    // note #todo tag (unlike #log) does not toggle any special behavior; we just want to exclude it from missingTags
    if (tag == '#log') return []
    else if (tag == '#todo') return []
    else if (tag == '#menu') return ['#features/_menu']
    else if (tag == '#context') return ['#features/_context']
    else if (tag == '#init') return ['#features/_init']
    else if (tag == '#welcome') return ['#features/_welcome']
    else if (tag == '#listen') return ['#features/_listen']
    else if (tag == '#async') return ['#features/_async']
    else if (tag == '#debug') return ['#features/_debug']
    else if (tag == '#autorun') return ['#features/_autorun']
    else if (tag == '#autodep') return ['#features/_autodep']
    else if (tag == '#style') return ['#features/_style']
    else if (tag == '#spell') return ['#features/_spell']
    else if (tag == '#nospell') return ['#features/_nospell']
    else if (tag.match(/(?:\/|#)pin(?:\/|$)/)) return ['#features/_pin']
    else
      return specialTagFunctions
        .map(f => f(tag))
        .filter(Array.isArray)
        .flat()
        .filter(t => typeof t == 'string' && tagRegex.test(t))
  }

  function tagPrefixes(tag) {
    let pos
    let prefixes = []
    while ((pos = tag.lastIndexOf('/')) >= 0) prefixes.push((tag = tag.slice(0, pos)))
    return prefixes
  }

  function urlForState(state) {
    if (!initialized) return undefined // maintain url if initializing
    const text = state.editorText?.trim() || ''
    const base = location.href.replace(/#.*$/, '')
    if (text.match(/^#\S+$/) && _exists(text))
      return base + '#' + encodeURIComponent(text.slice(1)).replace(/%2F/g, '/')
    else if (text.match(/^id:\w+$/)) return base + '#' + encodeURIComponent(text.slice(3))
    else return base
  }

  function pushState(state) {
    // console.debug('pushState', state)
    if (historyUnsettled()) return
    if (!selectingNativeTap && !launchStateOnEditorChange && window['_launch_fragment_done'] === true) pushController.onNavigation()
    // a navigation from a position that holds no entry of the notebook's (onPopState) starts a new run of
    // entries: how far the position is from the entries held is not known, and the browser drops whatever
    // lay ahead of it
    if (positionUnknown) {
      sessionStateHistory = new SessionEntries()
      sessionStateHistoryIndex = -1
      sessionRun = Date.now()
      positionUnknown = false
    }
    const occupy = fragmentPosition // the position a native fragment navigation made is taken, not followed
    fragmentPosition = false
    // every entry the app writes carries the notebook it belongs to and its place: its run and the next
    // index, the session's entries at and past it dropped as the browser drops its branch ahead
    state.index = ++sessionStateHistoryIndex
    state.owner = historyOwner
    state.run = sessionRun
    sessionStateHistory.truncate(state.index)
    // the launch's first view is gone with the branch this push drops (its index in its run, or one before
    // it): the entry now at that index is another one, and a re-ranking there is that entry's own (review 0
    // of reload_rerank: Back from the reloaded list onto a tag's view and a click on the tag's own label
    // open the list again at the same run and index, and the next re-ranking was written over the new entry
    // as if it were the launch's, so Back skipped the list as it had been opened). A traversal alone drops
    // nothing, and keeps the mark (see record in onEditorChange)
    if (launchView && launchView.run === sessionRun && launchView.index >= state.index) launchView = null
    if (state.index == 0) state.intro = true // force intro at 0 index
    // replace invalid history from prior sessions by going back to second entry before replaceState
    // note we can not go back to first entry since that could be chrome://newtab, about:blank, etc
    // note we disabled this since it is not clear we can guarantee that the history is on same app/domain
    // if (state.index == 1 && history.length > 2) history.go(-history.length + 2)
    if (occupy) history.replaceState(state, state.editorText || '(clear)', urlForState(state))
    else history.pushState(state, state.editorText || '(clear)', urlForState(state))
    sessionEntryKey = historyKey() // the browser is on the session's entry (see onPopState, the stop)
    sessionStateHistory.set(state.index, _.cloneDeep(history.state))
    sessionStateHistory = sessionStateHistory // trigger svelte update
    cancelPopStateScroll() // a new entry supersedes any pending traversal scroll restore
  }

  // an update of the entry of a VIEW (`view`: the view shown now, or the one a scroll's timer was armed in:
  // see viewEntry), written over that entry's state as it is when the write is made (updatedEntry), and
  // dropped when the session is on another entry by then. While a stop's return is on its way (onPopState)
  // the write is KEPT and made in its turn (see stopWork): a scroll's write that came due during a return was
  // dropped, and the return left the live position with the old one saved (review 6 of scroll_history); kept
  // for the HELD entry's index, an update of a view shown since (a query changed during the return, then
  // scrolled or shown more of) was dropped once that query's entry was pushed (review 7)
  function updateState(update, view = viewEntry()) {
    if (launchKeeps()) return // nothing of the launch's temporary first view is written on the entry it keeps (see launchQueryPending)
    const write = () => {
      if (sessionStateHistoryIndex === view.index && sessionRun === view.run) replaceState(updatedEntry(currentState(), update))
    }
    if (returning()) stopWork.push(write)
    else write()
  }

  function replaceState(state, skip_reset = false) {
    // console.debug('replaceState', state)
    if (historyOffEntry()) return // nothing of the session's is stamped on a position that is not its entry's
    state.index = sessionStateHistoryIndex // the entry the session is on, under this notebook (see pushState)
    state.owner = historyOwner
    state.run = sessionRun
    if (state.index == 0) state.intro = true // force intro at 0 index
    // replace invalid history from prior sessions by going back to second entry before replaceState
    // note we can not go back to first entry since that could be chrome://newtab, about:blank, etc
    // note we disabled this since it is not clear we can guarantee that the history is on same app/domain
    // if (state.index == 0 && history.length > 2 && !skip_reset) history.go(-history.length + 2)
    history.replaceState(state, state.editorText || '(clear)', urlForState(state))
    sessionEntryKey = historyKey() // the browser is on the session's entry (see onPopState, the stop)
    sessionStateHistory.set(state.index, _.cloneDeep(history.state))
    sessionStateHistory = sessionStateHistory // trigger svelte update
  }

  // NOTE: Invoke onEditorChange only editor text and/or item content has changed.
  //       Invoke updateItemLayout directly if only item sizes have changed.
  let sessionTime = Date.now()
  // the session's copy of the page's history entries: the ones it wrote or landed on, by their index
  // (src/history_entries.ts), never a slot per index (a tab's index outgrows the entries its browser
  // holds, and a state the app has not verified is not its to size anything by). The session takes its
  // place when the notebook is known (initialize): on an entry the browser KEPT (a reload, a restored or
  // duplicated tab) that is this notebook's own it continues at that entry's index, on any other it starts
  // at 0 as a first launch does; an entry it has not seen is unknown until Back or Forward lands on it
  // (onPopState). A session that restarted at 0 beside its own kept entries read them by their old indexes
  // (the owner, 2026-11-17: after a reload Back and Forward warned, left the page where it was and
  // overwrote the browser's entry with a session copy)
  let sessionStateHistory = new SessionEntries()
  let sessionStateHistoryIndex = 0
  // the account and the notebook this page shows, set when the session takes its place (initialize): every
  // entry the app writes carries it (pushState, replaceState), and nothing of a state read from the
  // browser is used before it matches (ownEntry): the browser keeps the entries of an account that signed
  // out in this tab, each with the whole text of its query
  let historyOwner: string | null = null
  // the browser's state when it is this notebook's entry: null for any other (and after a native fragment
  // navigation, which leaves none)
  const ownState = () => (ownEntry(history.state, historyOwner) ? history.state : null)
  // the current entry's state as the base of a write: the browser's when it is this notebook's, else the
  // session's copy, never another state as it is found (the scroll listener, the scroll shortcuts and the
  // shown count's write copy the whole base into what they write)
  const currentState = () =>
    ownState() ?? sessionStateHistory.get(sessionStateHistoryIndex) ?? { index: sessionStateHistoryIndex, editorText: '' }
  // the identity of the entry the page was created on (its owner, run and index), kept to tell whether the
  // browser has moved since (compared, never used), and whether a traversal arrived before the page could
  // apply it (onPopState, initialize)
  const launchEntry = isClient ? launchIdentity(history.state) : null
  let popStateDeferred = false
  // no history write before the session has its place, nor while a deferred traversal waits: the session's
  // index is not the browser's entry then
  const historyUnsettled = () => !historyOwner || popStateDeferred
  // the run the session's entries are numbered in (src/history_entries.ts), and whether the browser is on a
  // position that holds NO entry of the notebook's (onPopState cleared what it held): the page still shows
  // the entry at the session's index, but how far the browser is from it cannot be said, so no link is
  // offered from there and nothing is written there (a write would give two of the browser's positions the
  // same index: review 2 of scroll_history, a link from the copy landed one entry short)
  let sessionRun = 0
  let positionUnknown = false
  const historyOffEntry = () => historyUnsettled() || positionUnknown
  // THE STOP (onPopState): the position of the browser's that holds the entry the session is on, by the
  // Navigation API's key (null without the API, and while the session holds no entry at a position it knows),
  // noted whenever the browser is on that entry (the two writers, a traversal the page follows, a launch on
  // its own kept entry); the position the page was created on; and the return of a stop that is on its way
  // (`key`: where to, `forward`: the side of the held position the browser landed on, `since`: when asked)
  const historyKey = (): string | null => window['navigation']?.currentEntry?.key ?? null
  const launchKey = isClient ? historyKey() : null
  let sessionEntryKey: string | null = null
  let stopPending: { key: string; forward: boolean; since: number } | null = null
  // the history writes asked for while a return is on its way, in order: the editor's push-or-replace
  // decision (onEditorChange) and the updates of the held entry (updateState). They are the HELD ENTRY's:
  // made from it when the return arrives (onPopState), under the rules of a position that holds no entry when
  // the return is refused (refuseReturn), and dropped when another navigation takes over (retireReturn)
  let stopWork: (() => void)[] = []
  // THE ENTRY OF A VIEW, by its run and index: the session's entry, except while a return is on its way and
  // an edit is kept. The view shown then is not the held entry's any more, and which entry it gets is decided
  // only when the edit is recorded (a push, a replacement, nothing): `stopView` stands for it until then,
  // one object per kept edit, filled in when that edit is recorded. An update asked for meanwhile, and a
  // scroll's timer armed meanwhile, carry the object of the view they were asked in, so they reach the entry
  // their edit produced and no other (a timer armed before a kept edit that turns out to be a push is
  // dropped, as one is when the index moves)
  type ViewEntry = { run: number | null; index: number | null }
  let stopView: ViewEntry | null = null
  const viewEntry = (): ViewEntry => (returning() && stopView) || { run: sessionRun, index: sessionStateHistoryIndex }
  const sameView = (view: ViewEntry) => {
    const shown = viewEntry()
    return view === shown || (shown.index !== null && view.index === shown.index && view.run === shown.run)
  }
  // a return that ends without arriving. REFUSED: the browser rejects it, or it has neither arrived nor been
  // rejected two seconds on when an edit, a write or a click asks (`returning`: no timer; a return is a
  // same-document traversal of a few milliseconds, and one that never settled would otherwise keep every
  // later edit waiting and the list above the header shown and inert; `_stop_return_limit_ms` is the rows'
  // seam). The page is then on a position that holds no entry, as before the stop, and the writes kept are
  // made under that position's rules: a new query is a new entry there, nothing else is written
  function refuseReturn(attempt: typeof stopPending) {
    if (!attempt || stopPending !== attempt) return
    stopPending = null
    stopView = null
    for (const work of stopWork.splice(0)) work()
  }
  // SUPERSEDED: another navigation took over while the return was on its way (a traversal the page follows, a
  // native fragment navigation, the page hidden: one restored from the back/forward cache keeps its
  // variables). The attempt is retired and the writes kept, which belonged to the entry left, are dropped. Left
  // set, a later ordinary visit to the position it was going back to was taken for its arrival, and showed
  // the note over a real change of view (review 6 of scroll_history)
  function retireReturn() {
    // a kept edit is dropped here and stays SHOWN (its view was never an entry's: stopView still unfilled): the
    // page is then not the held entry's view any more, so that entry's position is no return address until
    // the browser is on an entry again. Kept, the next stop went back to it WITHOUT a restore (the page
    // "shows" the entry it returns to): the box held the dropped query over the entry's own, the next
    // re-ranking took the difference for an edit, and from a final entry that is a push, which dropped the
    // entry ahead (review 8 of scroll_history). Without it the browser stays on the next position it cannot
    // take, as before the stop, and a landing on the entry restores it as any entry reached
    if (stopView?.index === null) sessionEntryKey = null
    if (stopPending) stopPending = null
    if (stopWork.length) stopWork = []
    stopView = null // (a view left unfilled is no entry's: what still carries it is dropped)
  }
  const returning = () => {
    if (stopPending && Date.now() - stopPending.since > (window['_stop_return_limit_ms'] ?? 2000)) refuseReturn(stopPending)
    return !!stopPending
  }
  // a native fragment navigation's own position, for as long as its handler reads the fragment: the query
  // the fragment names takes the position instead of adding one after it (onPopState, pushState)
  let fragmentPosition = false
  const editorDebounceTime = 500
  let lastEditorChangeTime = 0
  let matchingItemCount = 0
  let textLength = 0
  let editorChangePending = false
  let editorChangeTimer: ReturnType<typeof setTimeout> | undefined
  // the RAW QUERY of the change pending in the debounce, when that change was asked for within the user's input
  // (typing): the origin is that text's. A passive re-ranking that applies the same text early keeps it; a write
  // that supersedes the text (item code's select within the debounce) has its own origin (review 1 of
  // phantom_steps: as a boolean it gave the keystroke's origin to whatever write came next, so a timer's select
  // pushed over the Forward branch and the typed query never got an entry)
  let editorChangeInput: string | null = null
  let forceNewStateOnEditorChange = false
  let finalizeStateOnEditorChange = false
  let replaceStateOnEditorChange = false
  let ignoreStateOnEditorChange = false
  let launchStateOnEditorChange = false // the launch's own writes (initialize's first view, the address's query after it): see record in onEditorChange
  // the entry of the launch's own first view, by its run and index: the one the launch wrote or took over, or
  // the kept one it left as it was (null when the launch could write none): see record in onEditorChange
  let launchView: { run: number; index: number } | null = null
  // THE USER'S INPUT (the owner, 2026-11-19: "changes that are not triggered by a user action should not add
  // new steps"; the decision is writeMode, src/history_entries.ts, asked by record in onEditorChange): a write
  // is the user's by its ORIGIN alone, never by what it asks for (a new query, a forced entry). The origin: a
  // trusted event of a key, a pointer, a touch or typed text that the page is handling (inputActive: noted at
  // the window before any handler of the page's sees it, each for as long as its dispatch lasts; and the event
  // a callback of this window is handling, which takes in a notification's click, whose target is no node, or a
  // service worker's relayed notificationclick message), or
  // a CARRY of one (carryInput: the intent captured AT the action that starts a wait of the app's own and
  // handed to the one delayed write or run that continues it, never a flag held over the wait: a snapshot, a
  // preview's fetch or a save's echo that lands meanwhile stays passive). Item code carries its own waits the
  // same way (window._carry_input: the todoer's drop into the agent bin awaits its command before it writes).
  // WHAT THIS ESTABLISHES, and no more (review 0 of phantom_steps): an event's phase is reset when its
  // dispatch ends, so a noted event is not active afterwards; a script can dispatch a noted event again (it is
  // untrusted then, and not counted); a trusted `submit` can come from a script's requestSubmit(); promise
  // callbacks that are settled while a dispatch lasts run within it. For a service worker's relayed click
  // message (`notificationClickActive`), a trusted `message` event establishes browser delivery, NOT proof of
  // a physical click (the worker's IndexedDB store shares the origin with page code, and this check inspects
  // target and message type rather than the sending worker): treat it as an application history convention
  // among cooperating code; browser focus and `openWindow` still enforce their own activation rules.
  // For a linked window's BroadcastChannel ask (`carryChannelInput`, exposed as `window._carry_channel_input`;
  // asking windows read `window._user_input()`): `channelMessageActive(window.event)` establishes ONLY that
  // this window is synchronously handling a trusted `message` event of some `BroadcastChannel` (`eventPhase`
  // is 2 during dispatch and reset to 0 afterwards, so independent timers, snapshots, scheduled hooks and
  // synthetic `dispatchEvent` calls capture `false`, whereas a synchronous callback invoked during a real
  // channel listener can still capture its event), and does NOT enter `userInput()` on its own (unasked marks,
  // heartbeats and non-partner or non-user asks stay passive unless item code explicitly opens through the
  // seam). It does NOT prove a physical click in the sending window (same-origin code in another tab can post
  // any payload, and the sender self-reports `user` via `window._user_input()`), nor which channel or partner
  // sent it (the item validates partner, account, deadline and `user === true`), nor that a captured wrapper is
  // invoked only once (a deliberately retained wrapper can be reused; one capture for the one delayed open,
  // such as `_send_take`'s 2 s wait, is a convention of use, as with `window._carry_input`). Treat it as the
  // same application history convention among cooperating code. A query change made inside a carried channel
  // call (`channelStepCarried`, e.g. `MindBox.set` for a relayed tag search) is forced and finalized like
  // `selectItem` when the query differs from the current entry's, recording an eligible departure scroll
  // position immediately before the push. The rows ran in Chromium alone
  let inputEvents: Event[] = []
  let focusInputEvents: Event[] = []
  let inputCarried = false
  let channelStepCarried = false
  const notificationClickActive = (e: Event | null | undefined): boolean =>
    !!e &&
    e.isTrusted === true &&
    e.type === 'message' &&
    e.eventPhase !== 0 &&
    typeof navigator !== 'undefined' &&
    !!navigator.serviceWorker &&
    e.target === navigator.serviceWorker &&
    (e as MessageEvent).data?.type === NOTIFICATION_CLICK_TYPE
  const eventInputActive = (e: Event | null | undefined): boolean => inputActive(e) || notificationClickActive(e)
  const userInput = () => inputCarried || inputEvents.some(eventInputActive) || eventInputActive(window.event)
  const focusInputActive = () => focusInputEvents.some(focusInputEventActive) || focusInputEventActive(window.event)
  const carryInput = <A extends unknown[], R>(f: (...args: A) => R) => {
    const carried = userInput()
    return (...args: A): R => {
      const outer = inputCarried
      inputCarried = carried
      try {
        return f(...args)
      } finally {
        inputCarried = outer
      }
    }
  }
  const carryChannelInput = <A extends unknown[], R>(f: (...args: A) => R) => {
    const carried = channelMessageActive(window.event)
    return (...args: A): R => {
      const outer = inputCarried
      const outerStep = channelStepCarried
      inputCarried = carried
      channelStepCarried = carried
      try {
        return f(...args)
      } finally {
        inputCarried = outer
        channelStepCarried = outerStep
      }
    }
  }
  if (isClient) {
    for (const type of INPUT_EVENTS)
      window.addEventListener(
        type,
        e => {
          if (!eventInputActive(e)) return
          inputEvents = [...inputEvents.filter(eventInputActive), e]
          pushController.onUserInput()
        },
        { capture: true }
      )
    window.addEventListener('compositionstart', e => void (e.isTrusted && pushController.onUserInput()), { capture: true })
    navigator.serviceWorker?.addEventListener('message', e => {
      if (!notificationClickActive(e)) return
      inputEvents = [...inputEvents.filter(eventInputActive), e]
      pushController.onUserInput()
    })
    // Strict handshake with the active service worker (protocol v2, src/notification_click.ts):
    // accepts `relay` ONLY from the exact worker asked, sets `window._notification_click_relay`
    // and `window._notification_click_worker`, and notifies item code on each newly confirmed
    // worker. Never asks on isolated shared-page origins.
    if (navigator.serviceWorker && durableNotificationRelay(location.hostname)) {
      attachNotificationRelayHandshake(navigator.serviceWorker, window as unknown as RelayWindowLike)
    }
    for (const type of ['keydown', 'pointerdown', 'mousedown']) window.addEventListener(type, () => { toggleResized = false; toggleInputSeq++ }, { capture: true }) // (see toggleResized)
    // trusted local press/key/click/dictation dispatch tracking; mobile/tablet only (desktop follows document focus unchanged)
    if (isIOS() || isAndroid()) {
      for (const type of FOCUS_INPUT_EVENTS)
        window.addEventListener(
          type,
          e => {
            if (!focusInputEventActive(e)) return
            focusInputEvents = [...focusInputEvents.filter(focusInputEventActive), e]
            focus()
          },
          { capture: true, passive: true }
        )
    }
    // reader's own scroll input (wheel, touchmove; scroll keys in onMount and app key scrolls in onKeyDown)
    for (const type of ['wheel', 'touchmove'])
      window.addEventListener(
        type,
        e => {
          noteReaderScroll((!ios && !android) || e.isTrusted)
          if (e.isTrusted) pushController.onUserInput()
        },
        { capture: true, passive: true }
      )
    window['_user_input'] = userInput
    window['_carry_input'] = carryInput
    window['_carry_channel_input'] = carryChannelInput
  }
  // THE LAUNCH'S QUERY (reviews 0 and 1 of phantom_steps, blocker 3): a non-empty address has its query applied
  // after the welcome and the frames that follow initialization, and the page shows its first view until then
  // (`launchQueryPending`, whether or not the address names an item yet: a sync or an item's `_init` can bring
  // or remove the item in between). It is applied ONCE, resolved then against the items as they are, while the
  // launch still owns the view: a click or an edit of the user's supersedes it at once, typing included
  // (applied afterwards, it was written over the entry the click had just pushed), as a traversal does
  // (onPopState). And on an entry of the notebook's (`launchQueryKept`) that entry is LEFT AS IT IS for as long
  // as the page shows the launch's temporary first view: the first view is not written, and nothing of it is
  // (a passive re-ranking, a scroll's position, the shown count; the Up and Down shortcuts scroll without an
  // entry meanwhile, as on a position that holds none: a step recorded there would copy the kept entry's state
  // under a view that is not shown). The keep ends when the query is applied (or, when the address names
  // nothing by then, when the first view is written over the entry: the view shown), when the query that
  // replaces it is applied, or when a traversal restores an entry. A Back onto a position the app cannot take
  // cancels the query but restores nothing: the keep lasts through the stop, whose return then RESTORES the kept
  // entry (taken for a view already shown, the box stayed empty over an entry that held the query, and the next
  // passive re-ranking wrote the empty query over it). So a cancelled address alone does not say that the kept
  // entry has been replaced: `launchQueryReplaced` does, set where the USER's input cancels it. Their query can
  // still wait in the debounce then, and the keep ends where a query is next APPLIED, whoever supplied its final
  // text: a select or a set of item code's within the debounce is written over the kept entry as any query that
  // is not the user's is (left to the user's own write alone, the keep never ended: the release had no address
  // left to apply, the box showed item code's query over an entry that held the address's, and no scroll was
  // written again: review 3 of phantom_steps)
  let launchQueryPending = false
  let launchQueryKept = false
  let launchQueryReplaced = false
  const launchKeeps = () => launchQueryKept
  let hideIndex = 0
  let hideIndexExpanded = false
  let hideIndexFixed = 0
  let hideIndexMinimal = 0
  let hideIndexFromRanking = 0
  let hideIndexForSession = 0
  let restoredHideIndex = 0
  let restartTextModified = false
  let renderingVisibleItems = false
  let itemIdsOnLastEditorChange = []
  let editorChangesWithTimeKept = new Set()
  let keptTimesQuery: string | null = null // trimmed query last applied with keep_times=true; passive re-rankings keep times while the box holds it
  let ignoreEditorChanges = false
  let recentWalk: RecentWalk | null = null // Option+Down/Up/PageDown/PageUp walk (see onKeyDown); ended by Option release, window focus loss, or any other change of the box
  let skipNarrationJump = false // true while applyWalkStep settles a pending debounce before pushing the walk step

  // the key inert_blocks tracks the active search under (trimmed lowercase query plus whether a
  // leading slash disables search): shared by onEditorChange (forgetSearch) and
  // upgradeSettledQuery (renameSearch)
  const inertSearchKey = (raw: string, normalized = raw.toLowerCase().trim()) => (raw.startsWith('/') ? '/' : ' ') + normalized

  // update the MindBox session history entry (replacing in place when upgrading a settled query)
  function recordSessionHistory(text: string, replaceFrom?: string) {
    if (replaceFrom !== undefined && sessionHistory[sessionHistoryIndex] === replaceFrom) {
      sessionHistory[sessionHistoryIndex] = text
      return
    }
    sessionHistoryIndex = 0
    if (sessionHistory.length == 0) sessionHistory = [text]
    else sessionHistory[0] = text
  }

  // invoke a MindBox listener hook (_on_change or _on_search) on all #_listen items; shared by
  // onEditorChange and upgradeSettledQuery so both deliver the same contract
  function notifyMindboxListeners(hook: '_on_change' | '_on_search') {
    setTimeout(() => {
      items.forEach(item => {
        if (!item.listen) return
        if (!itemDefinesFunction(item, hook)) return
        Promise.resolve(
          _item(item.id).eval(`${hook}(\`${editorText.replace(/[`\\$]/g, '\\$&')}\`)`, {
            trigger: 'listen',
            async: item.deepasync, // run async if item is async or has async deps
            async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
          })
        ).catch(e => {}) // already logged
      })
    })
  }

  // upgrade an already-settled query in place (at save acknowledgement when an unnamed creation's
  // `id:<tabId>` becomes `id:<savedId>`): returns false when a change is pending or the ranked
  // query differs so the caller falls back to full onEditorChange. keeps ranking, layout, scroll
  // and open toggles untouched while advancing query keys, history entry, and both listener hooks
  function upgradeSettledQuery(from: string, to: string, targetItem): boolean {
    const oldLower = from.toLowerCase().trim()
    if (ignoreEditorChanges || editorChangePending || lastRankedQuery !== oldLower) return false
    const newLower = to.toLowerCase().trim()
    editorText = to
    window['_mindboxApplied'] = editorText // the applied query follows the in-place upgrade (exact case), as where a query is applied in onEditorChange
    if (recentWalk && to !== recentWalk.query) recentWalk = null
    recordSessionHistory(to, from)
    lastRankedQuery = newLower
    if (explicitScrollQuery === from) explicitScrollQuery = to
    if (restoredScrollQuery === from) restoredScrollQuery = to
    renameSearch(inertSearchKey(from, oldLower), inertSearchKey(to, newLower))
    const matchIdx = targetItem.matchingTerms?.indexOf(oldLower) ?? -1
    if (matchIdx >= 0) targetItem.matchingTerms[matchIdx] = newLower
    notifyMindboxListeners('_on_change')
    updateState({ editorText: to })
    notifyMindboxListeners('_on_search')
    return true
  }

  function searchItem(item) {
    const e = item.expanded
    return e?.item && e.deephash === item.deephash && e.version === item.version ? e.item : item
  }

  function onEditorChange(text: string, keep_times?: boolean) {
    // console.debug('onEditorChange', text, keep_times)
    if (ignoreEditorChanges) return
    if (channelStepCarried) forgetMindboxRestore()
    // a click or an edit of the user's supersedes the launch's query that is yet to be applied (see
    // launchQueryPending); the entry the launch keeps stays kept until the query that replaces it is applied
    // (below), which a typed one is when its debounce ends
    if ((launchQueryPending || launchQueryKept) && !launchStateOnEditorChange && userInput()) {
      url_fragment = null
      launchQueryReplaced = launchQueryKept
    }
    // in fixed mode, navigating to the item at shared index 0 (e.g. by clicking its label) is
    // treated as the main page, instead of a lone-item view without even the back triangle
    if (fixed && text.trim()) {
      const root = items.find(item => item.shared?.indices?.[shared_key] == 0)
      if (root?.labelText && text.trim().toLowerCase() == root.labelText.toLowerCase()) text = ''
    }
    if (recentWalk && text !== recentWalk.query) recentWalk = null // (a walk's own step holds its query already)
    editorText = text // in case invoked without setting editorText
    if (keep_times && text.trim()) editorChangesWithTimeKept.add(text.trim())
    else editorChangesWithTimeKept.clear()
    const keptStep = stepKeptTimes(keptTimesQuery, text, keep_times)
    keptTimesQuery = keptStep.kept
    keep_times = !keptStep.touch

    if (narrating) {
      // if non-empty editorText matches top history entry, then go back to top (not during an
      // active Option+Down/Up/PageDown/PageUp walk or its debounce settle, where the walk step promises a
      // history entry and stays active, and not on a same-query refresh of the entry already shown —
      // e.g. a remote edit or soft-touch after Option is released on entry 2; a popstate traversal onto
      // such an entry sets ignoreStateOnEditorChange, and a change that replaces a different typed draft
      // still pending (a tag's click over it, or typing back to the query) is told by the draft the
      // debounce recorded: both still hop to entry 0. The shared ...OnEditorChange flags are not read
      // here: one can outlive an ignored call, as a creation's does into the restore of the box)
      if (
        !recentWalk &&
        !skipNarrationJump &&
        editorText.trim() &&
        sessionStateHistoryIndex > 0 &&
        !positionUnknown && // no distance can be said from a position that holds no entry
        (ignoreStateOnEditorChange ||
          (editorChangePending && editorChangeInput !== null && editorChangeInput.trim() !== editorText.trim()) ||
          editorText.trim() != (currentState().editorText?.trim() ?? '')) &&
        editorText.trim() == (sessionStateHistory.get(0)?.editorText.trim() ?? '')
      ) {
        scrollToTopOnPopState = true
        history.go(-sessionStateHistoryIndex)
        return
      }

      // if non-empty editorText does not match top history entry, then end intro mode
      if (
        intro &&
        editorText.trim() &&
        (sessionStateHistory.get(0)?.editorText.trim() ?? '') &&
        editorText.trim() != (sessionStateHistory.get(0)?.editorText.trim() ?? '')
      )
        intro = false
    }

    // editor text is considered "modified" if there is a change from sessionHistory OR from history.state, which works for BOTH for debounced and non-debounced updates; this is used when considering auto-hide/show (hideIndex change) below
    // note history.state is null after a browser-native hash navigation (e.g. a ##fragment link)
    const editorTextModified =
      restartTextModified || text != sessionHistory[sessionHistoryIndex] || text != ownState()?.editorText
    restartTextModified = false

    // if editor text is cleared while a target is selected, we force new state just as in onTagClick
    // only exception is when replaceStateOnEditorChange is set, e.g. to clear query for deleted items in deleteItem
    if (!text.trim() && document.querySelector('.container.target') && !replaceStateOnEditorChange) {
      forceNewStateOnEditorChange = true // force new state
      finalizeStateOnEditorChange = true // finalize state
    }

    // keep history entry 0 updated, reset index on changes
    // NOTE: these include rapid changes, unlike e.g. history.state.editorText, but not debounces (editorText has already changed)
    if (text != sessionHistory[sessionHistoryIndex]) {
      recordSessionHistory(text)
      // update highlighting state used in Item.svelte
      window['_mindboxLastModified'] = Date.now()
      window['_mindboxDebounced'] = true
      window['_highlight_counts'] = {}

      // invoke _on_change on all _listen items
      notifyMindboxListeners('_on_change')
    }

    // if editor is non-empty, has focus, and it is too soon since last change/return, debounce
    // NOTE: non-empty condition is dropped if last call was debounced, otherwise backspace can stall on first char
    text = text.toLowerCase().trim() // trim editor for search/navigation purposes
    if (
      (text.length > 0 || lastEditorChangeTime < Infinity) &&
      document.activeElement == textArea(-1) &&
      Date.now() - lastEditorChangeTime < editorDebounceTime
    ) {
      lastEditorChangeTime = Date.now() // reset timer at each postponed change
      // the pending query is the user's when they typed it (see record); a DIFFERENT query that supersedes it
      // without their input ends that (item code setting the box within the debounce: set back to the typed
      // text afterwards, the query was taken for the user's again, review 2 of phantom_steps)
      if (userInput()) editorChangeInput = editorText
      else if (editorChangeInput !== editorText) editorChangeInput = null
      if (!editorChangePending) {
        editorChangePending = true
        pushController.onBlockerStateChange()
        editorChangeTimer = setTimeout(() => {
          if (!editorChangePending) return // change handled via debounce-bypass
          editorChangePending = false
          onEditorChange(editorText)
        }, editorDebounceTime)
      }
      return
    }
    editorChangePending = false
    // ONE pending timer: left to run, the timer of a change applied early (a re-ranking, a key that settles the
    // query) met the next typing's own, and the two postponed each other for as long as the box kept the focus
    clearTimeout(editorChangeTimer)
    const typedInput = editorChangeInput !== null && editorChangeInput === editorText // the user's pending query is applied by this call, whoever makes it
    editorChangeInput = null
    // a passive call that settles the user's pending text writes it as their TYPING is written: what that caller
    // asks of its own write is no part of it (a timer's select of the very name typed brought its forced, final
    // entry: a push over the Forward branch, where typing replaces an entry that is not final; review 2 of
    // phantom_steps). Typing's own flags are the ones of a query cleared while a target is shown (above).
    // Not a native fragment's query, which claims the position the browser made as a FINAL entry, whatever was
    // being typed: with the very query typed and pending, the fragment's entry was left not final, the next
    // typed query replaced it and Back skipped the fragment (review 3 of phantom_steps)
    if (typedInput && !userInput() && !fragmentPosition) {
      replaceStateOnEditorChange = false
      forceNewStateOnEditorChange = finalizeStateOnEditorChange = !editorText.trim() && !!document.querySelector('.container.target')
    }
    lastEditorChangeTime = Infinity // force minimum wait for next change
    window['_mindboxDebounced'] = false
    const prevMindboxApplied = typeof window['_mindboxApplied'] === 'string' ? window['_mindboxApplied'] : ''
    window['_mindboxApplied'] = editorText // applied query as written (exact case), for item code while a newer draft is debounced
    if (!selectingNativeTap && !launchStateOnEditorChange && window['_launch_fragment_done'] === true && editorText !== prevMindboxApplied) {
      pushController.onNavigation()
    }
    if (explicitScrollQuery !== null && explicitScrollQuery !== editorText) explicitScrollQuery = null // a new query: its layouts scroll as usual
    if (editorTextModified) armNoTargetScroll()
    const keepNoTargetScroll = allowNoTargetScroll && readerScrollSeq === allowNoTargetScrollSeq
    const start = Date.now()
    return withBusy(BUSY_STEPS.search, () => {
    forgetSearch(inertSearchKey(editorText, text)) // the search, where it is applied (its text, and whether a first slash turns it off, below): a change of it forgets the inert sections' manual toggles (src/inert_blocks.ts)

    const parsed = parseSearch(text)
    const tags = parseTags(parsed.unquoted)
    let terms = _.uniq(
      parsed.terms
        .concat(tags.raw)
        .concat(tags.all) // include visible version of hidden tags
        .concat(_.flattenDeep(tags.all.map(altTags)))
        // .concat(_.flatten(tags.all.map(tagPrefixes)))
        // NOTE: for tags that do not match (or not sufficiently), we allow matching tag as non-tag with many variations, but we still prioritize/highlight tag matches and tag prefix (secondary) matches
        .concat(
          _.flattenDeep(
            tags.all.map(t => {
              if (tagCounts.get(t) > 0) return []
              // if (idsFromLabel.get(t)?.length > 0) return [];
              return [t.substring(1)].concat(tagPrefixes(t.substring(1))).concat(t.split('/'))
            })
          )
        )
    ).filter(t => t)

    // disable search for (untrimmed) editor text starting with '/' (as it also required for command parsing), to provide a way to disable search, and to ensure search results do not interfere with commands that create new items or modify existing items
    if (editorText.startsWith('/')) terms = []
    const needles = terms.map(termText)

    // expand tag prefixes into termsContext
    let termsContext = _.flatten(tags.all.map(tagPrefixes))

    matchingItemCount = 0
    let target
    textLength = 0
    let listing = []
    let context = []
    let listingItemIndex = -1
    let idMatchItemIndices = []

    // determine "listing" item w/ unique label matching first term
    // (in reverse order w/ listing item label last so larger is better and missing=-1)
    if (terms[0] != '#log' && idsFromLabel.get(terms[0])?.length == 1) {
      listingItemIndex = indexFromId.get(idsFromLabel.get(terms[0])[0])
      let item = items[listingItemIndex]
      context = [item.label].concat(item.ancestors) // lower index means lower in ranking; the tree's levels
      listing = item.tagsVisible
        .filter(t => t != item.label)
        .slice()
        .reverse()
        .concat(item.label)
      // console.debug(listing);
    } else if (context.length == 0 && terms[0] != '#log' && idsFromLabel.get(terms[0])?.length > 1) {
      // for non-unique first-tag-matching items, still use label + the label's levels as context
      // (the levels of the LABEL: nothing item-specific at level zero, so the context does not
      // depend on which duplicate comes first)
      context = [terms[0]].concat(lineage?.ancestorsOfLabel(terms[0]) ?? []) // lower index means lower in ranking
    }

    // expand context to include "context" items that visibly tag other items in context
    // (also add their label+prefixes to context terms so they are highlighted as context as well)
    while (true) {
      const lastContextLength = context.length
      items.forEach(ctxitem => {
        if (ctxitem.index == listingItemIndex) return
        if (
          ctxitem.context &&
          ctxitem.labelUnique &&
          !context.includes(ctxitem.label) &&
          _.intersection(ctxitem.tagsVisible, context).length > 0
        ) {
          context.push(ctxitem.label)
          // NOTE: "context of context" should be at the end (top), so we do difference + concat
          if (ctxitem.ancestors.length > 0) context = _.difference(context, ctxitem.ancestors).concat(ctxitem.ancestors)
        }
      })
      if (context.length == lastContextLength) break
    }

    // restrict context to unique labels, since only unique labels are matched against context below
    context = context.filter(label => idsFromLabel.get(label)?.length == 1)

    // expand term context (tag prefixes) to include item context computed above
    termsContext = _.uniq(termsContext.concat(context))

    // parse regex terms; omit incomplete/invalid patterns so the rest of the query still ranks and
    // applies (keeping the page's target in agreement with window._mindboxApplied)
    const regexTerms: RegExp[] = []
    for (const t of terms) {
      if (!t.match(/^regex:\S+/)) continue
      try {
        regexTerms.push(new RegExp(t.substring(6)))
      } catch {
        // incomplete or invalid regex contributes no regex matches
      }
    }
    // active query/context tag sets for highlighting drawn child marks on the path from root
    // without touching item.matching, item.matchingTerms or ranking
    const tagTermSet = new Set(terms.filter(t => t[0] == '#'))
    const ctxTagTermSet = new Set(termsContext.filter(t => t[0] == '#'))

    items.forEach((item, index) => {
      textLength += item.text.length
      item.listing = index == listingItemIndex // note index != item.index at this point

      // destructure all read-only state (not read-write state) using item.expanded.item when available
      // some exceptions below (search for item.*) are id, savedId, and deps/dependentsString
      const {
        tagsVisibleExpanded,
        tagsVisible,
        label,
        labelPrefixes,
        header,
        tagsHidden,
        labelUnique,
        tagsAlt,
        lctext,
        lcsearch,
        tagsExpanded,
        text,
      } = searchItem(item)
      const searchText = lcsearch ?? lctext // decoded inert bodies are searchable

      // match query terms against visible tags (+prefixes) in item
      item.tagMatches = _.intersection(tagsVisibleExpanded, terms).length

      // match first term tag against visible tags (w/o prefixes)
      item.firstTagMatch = tagsVisible.includes(terms[0])

      // match query terms against item label
      item.labelMatch = !!label && terms.includes(label)

      // prefix-match first query term against item header text
      // (only for non-tags or unique labels, e.g. not #todo prefix once applied to multiple items)
      item.prefixMatch =
        !!terms[0] &&
        terms[0][0] !== '"' &&
        header.startsWith(terms[0]) &&
        (!terms[0].startsWith('#') || (idsFromLabel.get(terms[0]) || []).length <= 1)

      // find "pinned match" term = hidden tags containing /pin with prefix match on first term
      item.pinnedMatchTerm = tagsHidden.find(t => t.startsWith(terms[0]) && t.match(/\/pin(?:\/|$)/)) || ''
      item.pinnedMatch = item.pinnedMatchTerm.length > 0

      // set uniqueLabel for shortening code below
      // NOTE: doing this here is easier than keeping these updated in itemTextChanged
      item.uniqueLabel = labelUnique ? label : ''
      // item.uniqueLabelPrefixes = labelUnique ? labelPrefixes : [];

      // compute contextLabel as closest ancestor label from context (a SEGMENT boundary: #p/a is no
      // ancestor of #p/ab)
      item.contextLabel = !label ? '' : context.find(cl => label.startsWith(cl + '/')) || ''

      // the item's levels in the tree (the tree's ancestry: the textual levels with the tag parents
      // spliced in, so a renamed node's subtree sits under the tag parent; a level need not be an
      // item), of every labeled item (a duplicated label takes no override of its own but has the
      // ancestry its unique levels give it); a macro expansion that changes the label takes that
      // LABEL's levels, derived now (the raw graph and the cached expansion stay as they are, the
      // levels follow the current tree). The ranks below use them for unique labels only, as today
      const matchLevels = !label ? [] : label != item.label ? (lineage?.ancestorsOfLabel(label) ?? []) : (item.ancestors ?? [])
      const levels = item.uniqueLabel ? matchLevels : []

      if (!fixed) {
        // match tags against item tagsAlt (expanded using altTags), allowing prefix matches; a tag
        // term also matches an item one of whose levels starts with it (a nested label matches its
        // ancestors' queries by its text; a renamed node's tag-free child matches them by the tree)
        item.matchingTerms = terms.filter(t => t[0] == '#' && (tagsAlt.findIndex(tag => tag.startsWith(t)) >= 0 || levelsMatch(matchLevels, t)))

        // match all terms (tag or non-tag) anywhere in text
        item.matchingTerms.push(...terms.filter((_, i) => searchText.includes(needles[i])))

        // match regex:* terms as regex
        item.matchingTerms.push(...regexTerms.filter(t => searchText.match(t)))

        // match id:* terms against id
        const id = 'id:' + item.id.toLowerCase()
        const saved_id = 'id:' + (item.savedId?.toLowerCase() ?? 'unsaved')
        const idMatchTerms = terms.filter(t => t == id || t == saved_id)
        item.matchingTerms.push(...idMatchTerms)
        if (idMatchTerms.length > 0) idMatchItemIndices.push(index)
        item.matchingTerms = _.uniq(item.matchingTerms) // can have duplicates (e.g. regex:*, id:*, ...)

        // match "secondary terms" ("context terms" against expanded tags, terms against item deps/dependents)
        // skip secondary terms (for ranking and highlighting) for listing item to avoid distraction
        item.matchingTermsSecondary = item.listing
          ? []
          : _.uniq(
              _.concat(
                termsContext.filter(
                  t =>
                    tagsExpanded.includes(t) ||
                    item.depsString.toLowerCase().includes(t) ||
                    item.dependentsString.toLowerCase().includes(t)
                ),
                terms.filter(
                  t => item.depsString.toLowerCase().includes(t) || item.dependentsString.toLowerCase().includes(t)
                )
              )
            )
        // do not duplicate primary matching terms in secondary
        item.matchingTermsSecondary = _.difference(item.matchingTermsSecondary, item.matchingTerms)

        // item is considered matching if primary terms match
        // (i.e. secondary terms are used only for ranking and highlighting matching tag prefixes)
        // (this is consistent with .index.matching in Item.svelte)
        item.matching = item.matchingTerms.length > 0
        if (item.matching) matchingItemCount++

        // listing item and id-matching item are considered "target" items
        item.target = item.listing || idMatchTerms.length > 0
        item.target_context = !item.target && context.includes(item.uniqueLabel)
        if (item.target) target = item
        if (item.childLabels?.length) {
          const sel: string[] = []
          const sec: string[] = []
          for (const child of item.childLabels) {
            if (tagTermSet.has(child)) sel.push(child)
            else if (!item.listing && ctxTagTermSet.has(child)) sec.push(child)
          }
          item.childHighlightSelected = sel.join(' ')
          item.childHighlightSecondary = sec.join(' ')
        } else {
          item.childHighlightSelected = ''
          item.childHighlightSecondary = ''
        }
      } else {
        item.matchingTerms = []
        item.matchingTermsSecondary = []
        item.matching = false
        item.target = false
        item.target_context = false
        item.childHighlightSelected = ''
        item.childHighlightSecondary = ''
      }

      // compute nesting level (-depth) of item name under target name: the query label among the
      // item's levels (above), so a renamed node ranks under its tag parent
      item.target_nesting = item.target ? 0 : -Infinity
      if (!item.target && item.uniqueLabel) {
        const depth = levels.indexOf(terms[0])
        if (depth >= 0) item.target_nesting = -(depth + 1)
      }

      // compute minimum nesting level (max -depth) of item name under the _levels_ of target name
      item.target_prefix_nesting = -Infinity
      if (!item.target && item.uniqueLabel && listingItemIndex >= 0) {
        const target_item = items[listingItemIndex]
        const target_label = searchItem(target_item).label
        const ancestors = target_label != target_item.label ? (lineage?.ancestorsOfLabel(target_label) ?? []) : (target_item.ancestors ?? [])
        for (const level of ancestors) {
          const depth = levels.indexOf(level)
          if (depth >= 0) item.target_prefix_nesting = Math.max(-(depth + 1), item.target_prefix_nesting)
        }
      }

      // mark 'has error' on any logged errors or warnings
      // also mark if item has any failed _tests in its global store (set by #tester)
      // also mark if item has any macro errors
      // failed _tests get a DEDICATED flag (issues/MindPage Failed Tests Pop Items Up
      // With No Error Indication): unlike the other hasError sources they render NO
      // dom/console trace of their own, so the flag drives the red border in Item
      // (class:error) and the deduped console diagnostics below -- otherwise the item
      // inexplicably ranks/pops on every mindbox change
      const failedTests = _.pickBy(item.global_store?._tests, t => !t?.ok)
      item.failedTests = !_.isEmpty(failedTests)
      item.hasError =
        !!text.match(/^(?:ERROR|WARNING):/m) || item.failedTests || !!item.expanded?.error
      logFailedTests(item, failedTests) // always: the empty case clears the memo
    })

    // Update (but not save yet) times for editing non-log items to maintain ordering among
    // editing items within their sort level (see ordering logic below); running and acting items
    // keep their own time and place in the list
    let now = Date.now()
    items.forEach(item => {
      if (item.editing && !item.log) item.time = now
    })

    if (!keep_times) {
      // Update time for listing item (but not save yet, a.k.a. "soft touch")
      // NOTE: we may add a few ms to the current time to dominate other recent touches (e.g. tag clicks)
      if (listingItemIndex >= 0 && !items[listingItemIndex].log) items[listingItemIndex].time = now + 2 // prioritize

      // Update times for id-matching items (but not save yet, a.k.a. "soft touch")
      idMatchItemIndices.forEach(index => {
        if (!items[index].log) items[index].time = now + 1 // prioritize
      })
    }

    if (fixed) {
      const target = items.find(item => item.name == text)
      if (target) {
        items = [target, ..._.without(items, target)]
        hideIndexMinimal = hideIndexFixed = hideIndex = 1
      } else {
        items = _.sortBy(
          items,
          item => item.attr?.shared?.indices?.[shared_key] ?? (item.editing ? Number.MAX_SAFE_INTEGER : Infinity)
        )
        hideIndexMinimal =
          hideIndexFixed =
          hideIndex =
            _.sumBy(items, item => (item.shared?.indices?.[shared_key] >= 0 || item.editing ? 1 : 0))
      }
      updateItemLayout()
    } else {
      // RANK A FRESH ARRAY: the sort below is in place, and a ranking can be asked for in the
      // middle of a walk over `items` (a hook that a dispatch calls item by item sets another
      // item's `running` or `acting`, whose setters rank at once). That walk goes on over the
      // array it began with, each of its items once, in the order they had: sorting its array
      // under it made it pass over one item and visit another twice. The copy is made before
      // the dummy below is appended, so that the earlier array never holds it
      items = [...items]
      // insert dummy item to determine "tail" of items ranked _purely_ by time, i.e. below dummy w/ time==now
      // IMPORTANT: dummy should define all ranking-relevant attributes to avoid errors or NaNs (see note below)
      items.push({
        dotted: false,
        dotTerm: '',
        pinned: false,
        pinTerm: '',
        pinnedMatch: false,
        pinnedMatchTerm: '',
        log: false,
        uniqueLabel: '',
        target: false,
        editing: false,
        editingPromoted: false,
        running: 0, // a count (see initItemState); undefined, the criterion was skipped (NaN) for the dummy alone
        acting: '',
        hasError: false,
        failedTests: false,
        previewable: false,
        pushable: false,
        target_nesting: -Infinity,
        target_prefix_nesting: -Infinity,
        firstTagMatch: false,
        tagMatches: 0,
        labelMatch: false,
        prefixMatch: false,
        matchingTerms: [],
        matchingTermsSecondary: [],
        missingTags: [],
        danglingTags: [],
        time: now + 1000, // +1000 to dominate any time offsets used above
        id: null, // used below to find dummy after ranking
      })

      // returns position of minimum non-negative number, or -1 if none found
      // function min_pos(xJ) {
      //   let jmin = -1
      //   for (let j = 0; j < xJ.length; ++j) if (xJ[j] >= 0 && (jmin < 0 || xJ[j] < xJ[jmin])) jmin = j
      //   return jmin
      // }

      // the ranking applied for this query: a query change regroups the time rows at the next layout
      // and promotes any log item already being edited so it stays visible across the new search
      const rankedQuery = text.trim().toLowerCase()
      const queryChanged = rankedQuery != lastRankedQuery
      if (queryChanged) {
        lastRankedQuery = rankedQuery
        regroupTimeRowsPending = true
        items.forEach(item => {
          if (item.log && item.editing) item.editingPromoted = true
        })
      }

      // NOTE: this assignment is what mainly triggers toHTML in Item.svelte
      //       (even assigning a single index, e.g. items[0]=items[0] triggers toHTML on ALL items)
      //       (afterUpdate is also triggered by the various assignments above)
      // NOTE: undefined values produce NaN, which is treated as 0
      // NOTE: bool - bool is fine (even w/o parens), but true - undefined is NaN~0
      items = items.sort(
        (a, b) =>
          // dotted? (contains #_pin/dot or #_pin/dot/*)
          b.dotted - a.dotted ||
          // alphanumeric ordering on #_pin/dot/* term (see https://stackoverflow.com/a/38641281)
          comparePinTerm(a.dotTerm, b.dotTerm) ||
          // pinned? (contains #_pin or #_pin/*)
          b.pinned - a.pinned ||
          // alphanumeric ordering on #_pin/* term
          comparePinTerm(a.pinTerm, b.pinTerm) ||
          // pinned match? (contains /pin or /pin/*)
          b.pinnedMatch - a.pinnedMatch ||
          // alphanumeric ordering on #*/pin/* term
          comparePinTerm(a.pinnedMatchTerm, b.pinnedMatchTerm) ||
          // listing item context position (includes labelPrefixes)
          context.indexOf(b.uniqueLabel) - context.indexOf(a.uniqueLabel) ||
          // target item (listing item or id-matching item)
          b.target - a.target ||
          // editing mode (log items once the ranked query has changed during the edit)
          (b.editing && (!b.log || b.editingPromoted) ? 1 : 0) - (a.editing && (!a.log || a.editingPromoted) ? 1 : 0) ||
          // log items matching #log query ordered by time
          (text == '#log' && b.log ? b.time : 0) - (text == '#log' && a.log ? a.time : 0) ||
          // errors
          b.hasError - a.hasError ||
          // previewables
          b.previewable - a.previewable ||
          // pushables
          b.pushable - a.pushable ||
          // nesting (depth of nested label) under target item
          b.target_nesting - a.target_nesting ||
          // minimum nesting (depth of nested label) under prefixes of target item
          b.target_prefix_nesting - a.target_prefix_nesting ||
          // position of (unique) label in listing item (item w/ unique label = first term)
          // (listing is reversed so larger index is better and missing=-1)
          listing.indexOf(b.uniqueLabel) - listing.indexOf(a.uniqueLabel) ||
          // first term tag match
          b.firstTagMatch - a.firstTagMatch ||
          // # of matching (visible) tags from query
          b.tagMatches - a.tagMatches ||
          // label match (OR tag matches to prevent non-unique labels dominating tags)
          Math.max(b.labelMatch, b.tagMatches.length) - Math.max(a.labelMatch, a.tagMatches.length) ||
          // // // position of longest matching label prefix in listing item
          // // min_pos(listing.map((pfx) => b.uniqueLabelPrefixes.indexOf(pfx))) -
          // //   min_pos(listing.map((pfx) => a.uniqueLabelPrefixes.indexOf(pfx))) ||
          // prefix match on first term
          b.prefixMatch - a.prefixMatch ||
          // # of matching words/tags from query
          b.matchingTerms.length - a.matchingTerms.length ||
          // # of matching secondary words from query
          b.matchingTermsSecondary.length - a.matchingTermsSecondary.length ||
          // # of missing tags
          b.missingTags.length - a.missingTags.length ||
          // time (most recent first)
          b.time - a.time
      )

      // certain items need prominence to be considered in hide index and toggle point computations
      // note for editing items, log items which are edited "in place" and can be quite far down
      const needs_prominence = item =>
        item.target ||
        item.target_context ||
        item.editing ||
        item.hasError ||
        item.missingTags.length ||
        item.pushable ||
        item.previewable

      // determine "tail" index (see above for definition)
      let tailIndex = items.findIndex(item => item.id === null)
      items.splice(tailIndex, 1)
      tailIndex = Math.max(tailIndex, _.findLastIndex(items, needs_prominence) + 1)
      let tailTime = items[tailIndex]?.time || 0
      if (_.findIndex(items, (item, i) => item.time < (items[i + 1]?.time || 0), tailIndex) >= 0)
        console.error('items are not ordered by time above tail index', tailIndex)
      hideIndexFromRanking = tailIndex

      // update layout (used below, e.g. aboveFold, editingItems, etc)
      updateItemLayout(null, queryChanged)
      lastEditorChangeTime = Infinity // force minimum wait for next change

      // determine "toggle" indices (ranges) where item visibility can be toggled
      toggles = []

      // when hideIndexFromRanking is large, we use position-based toggle points to reduce unnecessary computation
      // we include target + everything included above in hideIndexFromRanking to ensure prominence
      // we also consider special cutoffs for first unpinned item, first non-matching item, and first below-fold item
      const find_index = (pred, start = 0) => (i => (i >= 0 ? i : items.length))(_.findIndex(items, pred, start))
      let unpinnedIndex = find_index(item => !item.pinned && !needs_prominence(item))
      let nonmatchingIndex = find_index(item => !item.pinned && !item.matching && !needs_prominence(item))
      // let belowFoldIndex = _.findLastIndex(items, item => item.aboveFold || needs_prominence(item)) + 1
      let belowFoldIndex = find_index(item => !item.aboveFold && !needs_prominence(item))
      if (unpinnedIndex < Math.min(nonmatchingIndex, belowFoldIndex, hideIndexFromRanking)) {
        toggles.push({
          start: unpinnedIndex,
          end: Math.min(nonmatchingIndex, belowFoldIndex, hideIndexFromRanking),
          positionBased: true,
          type: 'unpinned',
        })
      }
      if (nonmatchingIndex < Math.min(belowFoldIndex, hideIndexFromRanking)) {
        toggles.push({
          start: nonmatchingIndex,
          end: Math.min(belowFoldIndex, hideIndexFromRanking),
          positionBased: true,
          type: 'non-matching',
        })
      }
      if (belowFoldIndex < hideIndexFromRanking) {
        let lastToggleIndex = belowFoldIndex
        const blocks = [10, 30, 50] // + every 50 until past hideIndexFromRanking
        do {
          blocks.push(_.last(blocks) + 50)
        } while (belowFoldIndex + _.last(blocks) < hideIndexFromRanking)
        for (const size of blocks) {
          const start = lastToggleIndex
          const end = Math.min(belowFoldIndex + size, hideIndexFromRanking)
          // split toggle if it crosses first non-matching item
          if (start < nonmatchingIndex && end > nonmatchingIndex) {
            toggles.push({ start, end: nonmatchingIndex, positionBased: true, type: 'below fold, matching' })
            toggles.push({ start: nonmatchingIndex, end, positionBased: true, type: 'below fold, non-matching' })
          } else toggles.push({ start, end, positionBased: true, type: 'below fold' })
          // split toggle if it crosses nonmatchingIndex
          lastToggleIndex = belowFoldIndex + size
          if (lastToggleIndex >= hideIndexFromRanking) break
        }
      }

      // ensure contiguity of position-based toggles up to hideIndexFromRanking
      if (toggles.length > 0) toggles[toggles.length - 1].end = hideIndexFromRanking

      // merge position-based toggles smaller than 10 indices, starting at non-matching index
      for (let i = 1; i < toggles.length; i++) {
        if (toggles[i].start == nonmatchingIndex) continue // do not merge toggle at first non-matching item
        if (toggles[i - 1].end - toggles[i - 1].start < 10 || toggles[i].end - toggles[i].start < 10) {
          toggles[i - 1].end = toggles[i].end
          toggles.splice(i--, 1) // merged into last
        }
      }

      // console.debug(toggles.slice(), unpinnedIndex, nonmatchingIndex, belowFoldIndex, hideIndexFromRanking)

      // calculate "minimal" hide index used in certain situations, e.g. when window is defocused
      // minimal index is either the first time-ranked item, or the first position-based hidden item
      // w/o target item, first position toggle (first unpinned) is auto-opened to show most recently touched items
      hideIndexMinimal = toggles.length == 0 ? hideIndexFromRanking : target ? toggles[0].start : toggles[0].end
      // keep open editors above the cutoff on a toggle boundary; an unpromoted in-place log stays in
      // place when its step starts at or below hideIndex, and is promoted below only if still hidden
      const skippedLogs = []
      for (let i = editingItems.length - 1; i >= 0; i--) {
        const idx = editingItems[i]
        if (idx < hideIndexMinimal) break
        const step = toggles.find(t => idx >= t.start && idx < t.end)
        if (step && (!items[idx].log || items[idx].editingPromoted || step.start <= hideIndex)) {
          hideIndexMinimal = step.end
          break
        }
        if (step && items[idx].log && !items[idx].editingPromoted) skippedLogs.push(idx)
      }

      // trim position-based steps past the last target after the editor loop so in-place editors still
      // qualify against their original step starts, then raise hideIndexMinimal to at least afterTarget
      if (target && toggles.length > 0) {
        const afterTarget = _.findLastIndex(items, item => item.target, hideIndexFromRanking - 1) + 1
        toggles = toggles.filter(t => t.end > afterTarget)
        if (toggles.length > 0 && toggles[0].start < afterTarget) toggles[0].start = afterTarget
        if (hideIndexMinimal < afterTarget) hideIndexMinimal = afterTarget
      }

      const hiddenLogs = skippedLogs.filter(idx => idx >= Math.max(hideIndexMinimal, restoredHideIndex))
      if (hiddenLogs.length > 0) {
        for (const idx of hiddenLogs) items[idx].editingPromoted = true
        lastEditorChangeTime = 0
        if (typedInput) editorChangeInput = editorText
        restartTextModified = editorTextModified
        return onEditorChange(editorText, keep_times)
      }

      // enforce minimal hide index
      const prevHideIndex = hideIndex
      if (hideIndex < hideIndexMinimal) hideIndex = hideIndexMinimal

      // if ranking while unfocused, force retreat to minimal index
      // if (!focused) hideIndex = hideIndexMinimal

      // first time-based toggle point is the "session toggle" for items "touched" in this session (since first ranking)
      // note soft-touched items are special in that they can be hidden by going back, and will be reset upon loading
      // when items are ordered by a query (vs just time), we only consider up to first unpinned item untouched in session
      // otherwise touched items could be arbitrarily low in ranking and we would have to show many untouched items
      hideIndexForSession = find_index(item => !item.pinned && item.time < sessionTime, hideIndexFromRanking)

      // auto-show session items (incl. all ranked items) if no position-based toggles, otherwise revert to minimal
      const hideIndexIdeal = toggles.length == 0 ? hideIndexForSession : hideIndexMinimal

      // reset hide index to ideal if query was modified OR if visible item ranking is modified
      // (vs highlighting-only updates, e.g. via itemExpansionChanged)
      const itemIds = items.map(item => item.id)
      // compare over prevHideIndex so raising hideIndex solely for a newly prominent item
      // (e.g. pushable, missing tags) is not mistaken for a reorder that opens the session fold
      const visibleRankingModified = !_.isEqual(
        itemIds.slice(0, prevHideIndex),
        itemIdsOnLastEditorChange.slice(0, prevHideIndex)
      )
      if (editorTextModified || (ignoreStateOnEditorChange && visibleRankingModified)) {
        hideIndex = hideIndexIdeal
        hideIndexExpanded = false
      } else if (visibleRankingModified) {
        const preserved = hideIndexExpanded
          ? preserveExpandedHideIndex(prevHideIndex, itemIdsOnLastEditorChange, indexFromId, items.length)
          : 0
        hideIndex = hideIndexExpanded ? Math.max(hideIndex, hideIndexIdeal, preserved) : hideIndexIdeal
      }
      itemIdsOnLastEditorChange = itemIds

      if (hideIndexForSession > hideIndexFromRanking && hideIndexForSession < items.length) {
        toggles.push({
          start: hideIndexFromRanking,
          end: hideIndexForSession,
        })
        tailIndex = hideIndexForSession
        tailTime = items[hideIndexForSession].time
      }

      // add toggle points for "extended tail times"
      // we do this by time to have more intuitive toggles, but split further every 50 items as needed
      const blocks = [1, 3, 7, 14, 30] // + every 30d until past oldest item
      do {
        blocks.push(_.last(blocks) + 30)
      } while (Date.now() - _.last(blocks) * 24 * 3600 * 1000 >= oldestTime)
      for (let j = 0; j < blocks.length; ++j) {
        const extendedTailTime = Date.now() - blocks[j] * 24 * 3600 * 1000
        if (extendedTailTime >= tailTime) continue
        let extendedTailIndex = _.findIndex(items, item => item.time < extendedTailTime, tailIndex + 1)
        // restrict each toggle to 50 items max
        if (extendedTailIndex - tailIndex > 50) {
          extendedTailIndex = tailIndex + 50
          j-- // stay in current block
        }
        if (extendedTailIndex < 0) extendedTailIndex = items.length
        toggles.push({
          start: tailIndex,
          end: extendedTailIndex,
        })
        tailIndex = extendedTailIndex
        tailTime = items[extendedTailIndex]?.time || oldestTime
        if (tailIndex == items.length) break
      }

      // sanity check toggles are non-empty, contiguous, and complete
      for (let i = 0; i < toggles.length - 1; i++) {
        if (toggles[i].end <= toggles[i].start) console.error('toggles are not non-empty', toggles)
        if (toggles[i].end !== toggles[i + 1].start) console.error('toggles are not contiguous', toggles)
      }
      if (toggles.length && _.last(toggles).end != items.length) console.error('toggles are incomplete', toggles)

      // align hideIndex to next toggle.start (could be misaligned e.g. if there are no position-based toggles)
      // hideIndex = toggles.find(toggle => toggle.start >= hideIndex)?.start ?? items.length

      // insert toggle at hideIndex if needed
      if (hideIndex < items.length) {
        const hideToggleIndex = toggles.findIndex(toggle => toggle.start >= hideIndex)
        if (hideToggleIndex < 0) {
          const last = _.last(toggles)
          if (last && last.end == items.length) {
            last.end = hideIndex
            toggles.push({ ...last, start: hideIndex, end: items.length })
          } else {
            if (toggles.length > 0) console.error('invalid toggles', toggles) // should not happen given checks above
            toggles = [{ start: hideIndex, end: items.length }]
          }
        } else if (toggles[hideToggleIndex].start > hideIndex) {
          toggles.splice(hideToggleIndex, 0, { start: hideIndex, end: toggles[hideToggleIndex].start })
          if (hideToggleIndex > 0) toggles[hideToggleIndex - 1].end = hideIndex
        }
      } else if (hideIndex > items.length) {
        console.error('invalid hideIndex', hideIndex, items.length)
      }

      // console.debug(
      //   toggles,
      //   editorTextModified,
      //   visibleRankingModified,
      //   itemIds.slice(0, hideIndex),
      //   belowFoldIndex,
      //   hideIndexFromRanking,
      //   hideIndexForSession,
      //   hideIndexMinimal,
      //   hideIndexIdeal,
      //   hideIndex
      // )
    }

    // note this check is already done in updateItemLayout but is also necessary here in case hideIndex was increased
    // to avoid displaying .loading overlay multiple times, we only allow a one-way change unless query has changed
    if (renderingVisibleItems || (text && editorTextModified)) checkIfRenderingVisibleItems()
    if (keepNoTargetScroll) allowNoTargetScroll = hasUnrenderedVisibleItems() && readerScrollSeq === allowNoTargetScrollSeq

    // whether the view is asked for within the user's input, or applies a change of theirs that the debounce
    // held (see userInput)
    const input = userInput() || typedInput
    const channelStep = channelStepCarried
    // for a relayed query change (e.g. a Shift+clicked tag search via MindBox.set inside carryChannelInput),
    // capture the departed view's live scroll position WHILE the previous view's launch-keep and traversal
    // guards still apply (before `launchQueryKept` clears below, and leaving `selectItem`'s own write single
    // via `!forceNewStateOnEditorChange`). `record` writes it onto the entry actually being left immediately
    // before pushing a differing linked query, so both a kept entry across reload and a view queued in
    // `stopWork` during a pending return preserve the right scroll position (review 0 of linked_step_1129)
    const channelDepartureScroll =
      channelStep && !forceNewStateOnEditorChange && !replaceStateOnEditorChange && !launchStateOnEditorChange && !launchKeeps() && headerScrolled && !popStateScrollPending
        ? scrollStamp(scroller.scrollTop)
        : undefined
    // a launch's keep of its entry ends HERE, where the query that replaces the address's is APPLIED (accepted
    // as the page's view), and not at the user's input: a typed query waits in the debounce, and until one is
    // applied the entry holds what it held, its position included (review 2 of phantom_steps). The query applied
    // is the user's, or whichever followed their input (`launchQueryReplaced`: a select of item code's within the
    // debounce, review 3). Its WRITE comes after, below: none when the view equals the entry's, at once
    // otherwise, and at the return while a stop's return is on its way (stopWork). Nothing else of the temporary
    // first view is written while the entry is kept (see launchQueryPending)
    if (launchQueryKept && (input || launchQueryReplaced) && !launchStateOnEditorChange) launchQueryKept = false
    if (!ignoreStateOnEditorChange && !launchKeeps()) {
      // update history, replace unless current state is final (from tag click)
      const orderHash = hash(items.map(item => item.id).join())
      // the view as it is now, and how it asks to be written (a tag click and the like force a new entry)
      const text = editorText
      const force = forceNewStateOnEditorChange
      const final = finalizeStateOnEditorChange
      const replace = replaceStateOnEditorChange
      const launch = launchStateOnEditorChange
      // whether a traversal's restore has yet to scroll (onPopState): until it does the viewport is the
      // departed view's, under the index of the entry reached (see record). Read now, with the other flags:
      // a view kept through a stop's return is written later
      const restoring = popStateScrollPending
      const view = () => ({
        index: undefined, // set by pushState or replaceState
        editorText,
        unsavedTimes: items.filter(item => item.time != item.savedTime).map(item => _.pick(item, ['id', 'time'])),
        orderHash,
        hideIndex,
        // no position before the page has taken its first-load position (the scroll to the header, see
        // updateItemLayout): the entry that initialization writes comes before the header is on the page,
        // and the 0 it recorded stayed for good whenever another entry was pushed before the scroll
        // listener's write (250 ms after the first scroll) reached it: a remote change re-ranking the page
        // as it launched, or the address's query; Back to the first view then scrolled to the page's very
        // top, far above the MindBox (the owner, 2026-11-17). an entry without a position restores to the
        // header (onPopState)
        ...scrollStamp(headerScrolled ? scroller.scrollTop : undefined),
        final,
        intro,
      })
      // THE DECISION IS MADE FROM THE ENTRY THE BROWSER IS ON WHEN THE WRITE IS MADE (`state`: the view kept
      // from an earlier moment, else the view now)
      const record = (state: ReturnType<typeof view> | null = null) => {
        // the entry of the view shown: the browser's own, or the session's while the browser is on a position
        // that holds none (there a new query is always a new entry, and nothing else is written)
        const shown: {
          editorText?: string
          orderHash?: string
          final?: boolean
          run?: number
          index?: number
          scrollPosition?: number
          scrollBase?: number
          scrolledToTop?: boolean
          intro?: boolean
        } | null = positionUnknown
          ? (sessionStateHistory.get(sessionStateHistoryIndex) ?? { editorText: '' }) // none held yet: the launch's first view
          : ownState()
        // (a native fragment's own position is written whatever the view shown: an alias of the item shown names
        // the same query and order, and the position is its entry all the same, see onPopState)
        if (text != shown?.editorText || orderHash != shown?.orderHash || fragmentPosition) {
          // need to update history
          // console.debug(history.state.final ? "push" : "replace", state);
          // A STEP IS THE USER'S (the owner, 2026-11-19: "changes that are not triggered by a user action should
          // not add new steps"). The decision is writeMode (src/history_entries.ts, its table in
          // tests/unit/history_entries.spec.ts), from the write's ORIGIN (`input`: within the user's input or a
          // carry of it, see userInput) and never from what the write asks for: a new query or a forced entry
          // from item code's timer, a hook or a snapshot is no step (a select, MindBox.set, an autorun's /run
          // query, the query backed up from a deleted selection: taken for the user's by the query's difference
          // or by `force`, such a write pushed and threw the Forward branch away, review 0 of phantom_steps). A
          // write that is not the user's is written over the entry the browser is on, its query accepted, and the
          // entry keeps what is its own (`own`, below: its `final`, so that the next typed query still follows a
          // final entry); on a position that holds no entry it writes nothing, and the marker and the entries
          // ahead stay (a passive re-ranking under a dropped edit started a new run there). The launch's own
          // writes (its first view, the address's query) are never the user's: a reload adds no entry. A native
          // fragment takes the position the browser made for it, whoever asks. The user's writes are as they
          // were: a new query follows a final entry and replaces one that is not, a forced entry is pushed, and a
          // re-ranking is a step from a final entry, but from the launch's own first view (`first`: the same
          // query, with the browser on the entry the launch wrote, took over or left as it was, by its run and
          // index, while that entry is final and still holds the launch's own query, the EMPTY one), where it is
          // written over the entry. That entry is the launch's while it exists: a push that drops its branch
          // clears the mark (pushState). A query that item code has written over it is no first view (review 1 of
          // phantom_steps: recognized by run and index alone, the launch's entry under a shared label that a
          // timer had set took the user's re-ordering as a replacement, and Back could not restore the order)
          const same = text == shown?.editorText
          const step = channelStep && !launch && !replace && !same
          const first = !launch && !positionUnknown && !!shown?.final && same && text === '' && !!launchView && shown?.run === launchView.run && shown?.index === launchView.index
          const mode = writeMode({ user: input, launch, force: force || step, replace, same, final: !!shown?.final, first, unknown: positionUnknown, fragment: fragmentPosition })
          const next = state ?? view()
          if (step) next.final = true
          if (mode == 'push') {
            if (step && channelDepartureScroll !== undefined && !historyOffEntry()) replaceState(updatedEntry(currentState(), channelDepartureScroll))
            pushState(next)
          }
          else if (mode != 'none') {
            // a re-ranking written over the entry it is on (the same query), proposed while a traversal's
            // restore had yet to scroll: the position stays the one the entry holds, none included (it is
            // restored to the header). The view's own is the departed view's viewport, and written over the
            // entry reached it stayed there whenever that entry was left again before a scroll's write
            // corrected it (review 0 of reload_rerank: Back onto the launch's entry saved at 700 px from a
            // view at 200 px, a listener's touch in the frames before the restore scrolls, Forward, Back:
            // 200 px). The select's write of the position left keeps out of that interval too (selectItem)
            if (restoring && same) {
              next.scrollPosition = shown?.scrollPosition
              next.scrollBase = shown?.scrollBase
            }
            // and what the entry holds of its own stays with it when the write is not the user's, and on the
            // launch's first view (`first`): only the view is new. Its `final`, its mark of an Up
            // (scrolledToTop: without it Down no longer undoes the Up that made the entry) and the narration's
            // saved choice (intro), which a reload that writes nothing leaves on the entry while the page
            // starts with its own (review 0 of reload_rerank). On a state that is not the notebook's (the
            // launch's first write, a new run) there is none. Until 2026-11-19 the launch's take-over of an
            // entry whose order differs wrote its whole view, and dropped the two
            const own = shown ? { final: !!shown.final, intro: shown.intro ?? next.intro, ...(shown.scrolledToTop === undefined ? {} : { scrolledToTop: shown.scrolledToTop }) } : {}
            replaceState(mode == 'replace' ? next : { ...next, ...own })
          }
        }
        // the entry of the launch's first view, whatever the launch did to it (none where it could write none:
        // a traversal while the page was starting has the browser on another position; none once the
        // address's query is written over it, which is no first view: a user's re-ranking there is a step, as
        // on the query's own entry that the launch pushed until 2026-11-19)
        if (launch) launchView = historyOffEntry() || text.trim() ? null : { run: sessionRun, index: sessionStateHistoryIndex }
      }
      // while a stop's return is on its way (onPopState) the browser is on a position that holds no entry, for
      // a few milliseconds: decided there, a typed update of a query was a PUSH (a new query on such a
      // position is a new entry), which dropped the entry the reader was on and the entries ahead of it, and
      // a re-ranking was not written at all (review 6 of scroll_history). The view is kept as it is now, and
      // the decision is made when the browser is on the entry again (or under that position's own rules when
      // the return is refused): see stopWork
      if (returning()) {
        const state = view()
        const shown: ViewEntry = (stopView = { run: null, index: null }) // the entry this view gets: known when recorded
        stopWork.push(() => {
          record(state)
          shown.run = sessionRun
          shown.index = sessionStateHistoryIndex
        })
      } else record()
    }
    forceNewStateOnEditorChange = false // processed above
    finalizeStateOnEditorChange = false // processed above
    replaceStateOnEditorChange = false // processed above
    ignoreStateOnEditorChange = false // processed above
    launchStateOnEditorChange = false // processed above

    // invoke _on_search on all _listen items, but only if editor text was modified (i.e. not for ranking changes)
    if (editorTextModified) notifyMindboxListeners('_on_search')

    const elapsed = Date.now() - start
    if (elapsed > 250) {
      // dispatch warning to avoid writing to items if invoked synchronously, e.g. via _create
      setTimeout(() => console.warn(`onEditorChange took ${elapsed}ms`))
    }
    })
  }

  // deduped console diagnostics for items ranked/bordered by failed _tests (see
  // item.failedTests in updateItems): updateItems runs on every mindbox keystroke, so
  // log only when an item's failed-test set CHANGES -- and clear the memo on the
  // all-pass state, so the SAME set failing again after a healthy interval logs again
  // (review 192 §2.2). One replay per UNDERLYING test: tester stores the base result
  // under the STRIPPED name ('thing' for test function _test_thing) and per-function
  // alias entries (e.g. 'thing_helper') carrying `test: '_test_thing'` with the same
  // captured log, so both spellings normalize to one canonical stripped identity
  // (review 192 §2.1). The stored _tests[name].log is get_log's return: an array of
  // FORMATTED STRINGS (the transient in-item ERROR lines are long gone by the time
  // the item pops; non-string values would be malformed data, formatted defensively).
  const loggedFailedTests = new Map<string, string>()
  const canonicalTest = (name: string, t: any) => ((t?.test ?? name) as string).replace(/^_test_/, '')
  function logFailedTests(item, failed) {
    if (_.isEmpty(failed)) {
      loggedFailedTests.delete(item.id)
      return
    }
    const bases = _.uniq(_.map(_.entries(failed), ([name, t]) => canonicalTest(name, t))).sort()
    const fingerprint = JSON.stringify(bases)
    if (loggedFailedTests.get(item.id) == fingerprint) return
    loggedFailedTests.set(item.id, fingerprint)
    console.error(
      `[${item.name}] ranked as error due to ${bases.length} failed test${bases.length > 1 ? 's' : ''} ` +
        `in global_store._tests: ${bases.join(', ')} (re-run /test on the item to refresh, ` +
        `or clear _tests from its global store)`
    )
    for (const base of bases) {
      // one representative log per canonical identity (base or alias entry)
      const entry = _.find(_.entries(failed), ([name, t]) => canonicalTest(name, t) == base)?.[1] as any
      if (!entry?.log?.length) continue
      const lines = entry.log.map(e => (typeof e == 'string' ? e : JSON.stringify(e)))
      console.error(`[${item.name}] test '${base}' captured log:\n` + lines.join('\n'))
    }
  }

  function hasUnrenderedVisibleItems() {
    return hideIndex > 0 && _.findLastIndex(items, item => !item.rendered && !item.editing, hideIndex - 1) >= 0
  }

  function checkIfRenderingVisibleItems() {
    // console.debug('checkIfRenderingVisibleItems')
    // this needs to be done wherever either item layout OR hideIndex is updated
    // we can check for height==0 or !item.rendered if we want to also wait for images/scripts/math/etc
    // we allow editing items since the rendered item (item.elem) is not visible on page
    // we would also allow below-fold items, but unfortunately that is not reliable when heights are unknown
    cancelEarlyLayout()
    renderingVisibleItems = hasUnrenderedVisibleItems()
    // if (renderingVisibleItems) {
    //   console.debug(
    //     'still rendering',
    //     items
    //       .slice(0, hideIndex)
    //       .filter(item => !item.rendered && !item.editing)
    //       .map(item => item.name)
    //   )
    // }
  }

  function toggleItems(index: number) {
    hideIndexExpanded = index > hideIndex || (hideIndexExpanded && index > hideIndexMinimal)
    hideIndex = index
    checkIfRenderingVisibleItems()
    updateState({ hideIndex })
  }

  // cutoff for keyboard retreat: keep hideIndexMinimal, and also keep any visible editor opened
  // since the last ranking (e.g. Ctrl/Cmd+Down via editItem) above the cutoff on its step boundary
  function retreatHideIndex() {
    const lastVisible = Math.max(-1, ...editingItems.filter(i => i < hideIndex))
    if (lastVisible < hideIndexMinimal) return hideIndexMinimal
    const step = toggles.find(t => lastVisible >= t.start && lastVisible < t.end)
    return Math.min(hideIndex, step ? step.end : lastVisible + 1)
  }

  // whether an element's top stands in the band of the viewport a target is left alone in: at or below the
  // scroll position and above the lowest 200 px (a target outside it is brought to the upper quarter)
  function inScrollBand(elem: HTMLElement): boolean {
    const top = scrollTopOf(elem)
    return top >= scroller.scrollTop && top <= scroller.scrollTop + visualViewport.height - 200
  }
  // whether an item's element on the page stands in that band: the target or the previous target, the item
  // the owner is reading, which a regroup of the time rows must not move (updateItemLayout; at the query
  // change's layout the page still shows the layout before it, the DOM following a layout at the next
  // flush). an item the shown count hides has no element, and one rendered off-screen (the hidden column)
  // is not in view
  function targetInView(target): boolean {
    const elem = target && document.getElementById('super-container-' + target.id)
    if (!elem || elem.closest('.column')?.classList.contains('hidden')) return false
    return inScrollBand(elem)
  }
  // the position that brings the target item (the item the query names) into view, or null when there is
  // no target (can happen even under unique match, e.g. for #log items) or it is already in view: if the
  // target is too far up or down, it goes to ~upper-middle, snapping up to the header
  function targetScrollPosition(): number | null {
    const target = document.querySelector(`.super-container.target`) as HTMLElement
    if (!target || inScrollBand(target)) return null
    return Math.max(pageTop(), scrollTopOf(target) - visualViewport.height / 4)
  }
  function scrollToTarget(options?: { move?: boolean }) {
    // Sync a shown target's lastVisible with post-ranking hideIndex through a local record
    // reference (avoiding items[index] list invalidation): onEditorChange lays out before raising
    // hideIndex, so a newly revealed target otherwise keeps lastVisible=false and becomes a mover
    // on the next background layout even with unchanged geometry. Leave lastScrolledTarget alone so
    // real moves still scroll, and leave targets still measuring in .column.hidden untouched.
    const shownTarget = document.querySelector('.column:not(.hidden) .super-container.target') as HTMLElement | null
    if (shownTarget?.id.startsWith('super-container-')) {
      const index = indexFromId.get(shownTarget.id.slice('super-container-'.length))
      if (index !== undefined) {
        const record = items[index]
        if (record) record.lastVisible = index < hideIndex
      }
    }
    if (options?.move === false) return
    const y = targetScrollPosition()
    if (y != null) scrollTo(y)
  }
  // A NEW TARGET IS SCROLLED TO IN THE FRAME THAT FIRST SHOWS IT (the owner, 2026-11-28, of Up from a
  // child to its parent: "the child is removed and items below are shifted up and flicker momentarily
  // before the scroll up"). The page re-ranks at once, and the scroll came two animation frames later
  // (update_dom), so for those frames the rearranged list stood at the old position: on a test page
  // the parent was 3,000 px above the window for two frames. After the tick the DOM is updated and
  // nothing is painted yet: the target is scrolled to there, where it stands in a shown column (one
  // that is still being measured, in the hidden column, has no place yet), and again two frames later
  // as before, which moves nothing where the first scroll was right
  function scrollToNewTarget() {
    tick().then(() => {
      if (document.querySelector('.column:not(.hidden) .super-container.target')) scrollToTarget()
    })
    return update_dom().then(scrollToTarget)
  }

  function onTagClick(id: string, tag: string, reltag: string, e: MouseEvent) {
    if ((!ios && !android) || focusInputActive()) focus() // ensure window focus on tag click (mousedown)
    const index = indexFromId.get(id)
    if (index === undefined) return // deleted
    // "soft touch" item if not already newest and not pinned and not log
    // skip time change if alt is held
    if (!e.altKey) {
      // if (items[index].time > newestTime) console.warn('invalid item time')
      if (items[index].time > newestTime) newestTime = items[index].time
      else if (items[index].time < newestTime && !items[index].pinned && !items[index].log)
        items[index].time = Date.now()
      // console.debug(e.pageX, e.pageY, document.documentElement.scrollLeft, document.documentElement.scrollTop);
    }

    // NOTE: Rendered form of tag should be renderTag(reltag). We use common suffix to map click position.
    const rendered = renderTag(reltag)
    let suffix = rendered
    while (!tag.endsWith(suffix)) suffix = suffix.substring(1)
    let prefix_click = false
    if (suffix) {
      // calculate partial tag prefix (e.g. #tech for #tech/math) based on position of click
      let range = document.caretRangeFromPoint(
        e.pageX - document.documentElement.scrollLeft,
        e.pageY - document.documentElement.scrollTop
      )
      if (range) {
        // the caret's offset in the mark's text, whatever inline elements the label renders (a
        // search highlight, a bold component, nested emphasis): the mark's text up to the caret.
        // (the previous walk over the mark's DIRECT children took the caret's offset within its
        // own text node, so a click inside a nested element such as <em><strong> lost the text
        // before it -- review link_labels 0.) a caret outside the mark counts as its end.
        const tagNode = (e.target as Element).closest('mark') ?? (e.target as Node)
        let pos = tagNode.textContent.length
        if (tagNode.contains(range.startContainer)) {
          const before = document.createRange()
          before.setStart(tagNode, 0)
          before.setEnd(range.startContainer, range.startOffset)
          pos = before.toString().length
        }
        // adjust pos from rendered to full tag ...
        pos = Math.max(pos, rendered.length - suffix.length)
        pos = tag.length - suffix.length + (pos - (rendered.length - suffix.length))
        prefix_click = tag.includes('/', pos)
        // we only take partial tag if the current tag is "selected" (i.e. full exact match)
        // (makes it easier to click on tags without accidentally getting a partial tag)
        // if ((tagNode as HTMLElement).classList.contains("selected"))
        tag = tag.substring(0, pos) + tag.substring(pos).match(/^[^\/]*/)[0]
      } else {
        console.warn('got null range for tag click: ', tag, e)
      }
    } else {
      // NOTE: this can happen for link tags where rendered text is arbitrary, and without a common suffix we just take the full tag
      // console.warn("could not find matching suffix", tag, rendered);
    }
    tag = tag.replace(/^#_/, '#') // ignore hidden tag prefix

    if (editorText.trim().toLowerCase() == tag.toLowerCase() && !fixed) {
      if (prefix_click) {
        // assuming trying to go to a parent/ancestor
        if (!confirm(`Tag ${tag} already selected. Clear selection?`)) return
      } // else if (!confirm(`Tag ${tag} already selected. Clear selection?`)) return
      editorText = '' // assume intentional toggle (clear)
    } else {
      editorText = tag + ' ' // space in case more text is added
    }
    forceNewStateOnEditorChange = true // force new state
    finalizeStateOnEditorChange = true // finalize state
    tick().then(() => editor.setSelection(editorText.length, editorText.length))
    lastEditorChangeTime = 0 // disable debounce even if editor focused
    // maintain item times if altKey is held, e.g. with arrow-based navigation considered somehwat less "intentional"
    onEditorChange(editorText, e.altKey /* keep_times */)

    if (narrating) return
    // scroll to target item if needed
    if (items.some(item => item.target)) scrollToNewTarget()
  }

  function onLinkClick(id: string, href: string, e: MouseEvent) {
    const index = indexFromId.get(id)
    if (index === undefined) return // deleted
    // ##fragment links scroll to the (heading) id without navigating: a real anchor navigation
    // creates a history entry outside the app's own state management, and the app's next
    // replaceState (e.g. recording the scroll position) drops the anchor from the url anyway,
    // leaving the back button out of sync
    if (href.startsWith('##')) {
      e.preventDefault()
      const fragment = href.substring(2)
      const elem = _item(id, true)?.elem?.querySelector(`#${CSS.escape(fragment)}`) ?? document.getElementById(fragment)
      elem?.scrollIntoView()
    }
    // "soft touch" item if not already newest and not pinned and not log
    // if (items[index].time > newestTime) console.warn('invalid item time')
    if (items[index].time > newestTime) newestTime = items[index].time
    else if (items[index].time < newestTime && !items[index].pinned && !items[index].log) {
      items[index].time = Date.now()
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(editorText) // item time has changed
    }
  }

  // clear the mindbox (back to the main page): via the #mindbox item's controller when installed
  // (e.g. the anonymous account), else directly (e.g. shared pages, whose items define no globals)
  function clearMindbox() {
    if (window['MindBox']?.clear) window['MindBox'].clear()
    else {
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange('')
    }
  }
  function onLogSummaryClick(id: string) {
    let index = indexFromId.get(id)
    if (index === undefined) return
    items[index].showLogs = !items[index].showLogs
    items[index].showLogsTime = Date.now() // invalidates auto-hide
  }

  // returns whether the fragment names an item, whose query it has then asked for
  function handleFragment(fragment): boolean {
    // if fragment matches an item (by id or label), navigate to that item
    const index = indexFromId.get(fragment.substring(1).replace(/^id:/, ''))
    let unique = false
    if (index !== undefined) {
      unique = true
      // // finalize current state and force new one, just like onTagClick
      forceNewStateOnEditorChange = true // add to history like click-based nav
      finalizeStateOnEditorChange = true // finalize state
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(items[index].name + ' ')
    } else if (idsFromLabel.get(fragment.toLowerCase())?.length) {
      unique = idsFromLabel.get(fragment.toLowerCase())?.length == 1
      // // finalize current state and force new one, just like onTagClick
      forceNewStateOnEditorChange = true // add to history like click-based nav
      finalizeStateOnEditorChange = true // finalize state
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(fragment + ' ')
    } else return false // the fragment names no item
    // if fragment matches a unique item, scroll to that item if needed
    if (unique) scrollToNewTarget()
    return true
  }

  // the note of a stop (onPopState): why Back, or Forward, moved nothing. A PASSIVE note (.stop-note), shown
  // at every stop whatever has the focus, which takes nothing: no focus (the element is not focusable and
  // nothing is blurred, so what is being typed goes on), no key and no press (they are not stopped, and the
  // pointer passes through it to the page), no scroll (fixed in the window). It goes by itself after
  // stopNoteMs, and at the next key or press, which then does what it does; a second stop shows it again.
  // It also goes at the next TRAVERSAL (onPopState's entry: the browser's own Back and Forward are pressed
  // outside the document, where no listener of the page hears them, and the entry a traversal then reached
  // still said that there was nothing to go to; a stop's own return shows its words afresh), when the page
  // is hidden or left (a hidden page's timers can be held, and it would come back with the old note), and
  // with the component. What a screen reader says of it (role="status") is NOT verified: idle, the element
  // is `visibility: hidden` and so out of the accessibility tree, and a second stop of the same side sets
  // the same words.
  // Until 2026-11-19 it was the app's modal (the owner's ask of 2026-11-18: "a minimal modal (click outside
  // should dismiss ...)"), shown only while no modal was and no textarea had the focus: a modal blurs the
  // textarea, takes every key until it is dismissed and gives the focus back with a plain focus(), which
  // scrolls a MindBox out of view back into it (review 6 of scroll_history). But the MindBox keeps the focus
  // once it has been typed in or reached by a key from the window (Escape; by the code also Up, Tab,
  // Backspace), through tag clicks, Back and Forward, a window switch (restored at the first key or 250 ms
  // after the window's focus) and a scroll that takes it out of view, so those stops were silent (a probe for the owner's report
  // of 2026-11-19, a stop at the start without its note, which was not reproduced as such).
  // The words follow the SIDE of the held entry the browser landed on (stopReturn): after moves in between
  // (a jump by a long press, a second press before the first return landed) that can differ from the button
  // pressed last
  const stopNoteMs = 3000
  let stopNote = '' // the words shown, '' while no note is
  let stopNoteTimer = null
  function noteStop(forward: boolean) {
    stopNote = forward ? 'nothing to go forward to' : 'nothing to go back to'
    clearTimeout(stopNoteTimer)
    stopNoteTimer = setTimeout(endStopNote, stopNoteMs)
  }
  function endStopNote() {
    if (!stopNote) return
    stopNote = ''
    clearTimeout(stopNoteTimer)
    stopNoteTimer = null
  }
  onDestroy(endStopNote)

  let scrollToTopOnPopState = false
  let skipScrollForPopState = false
  function onPopState(e) {
    pushController.onNavigation()
    shiftHost?.active?.onNavigation()
    endStopNote() // the note of an earlier stop is not this traversal's (see noteStop)
    scrollBackPending = false // a navigation landed (see scrollBackWithHistory)
    clearTimeout(scrollBackTimer)
    readonly = (anonymous && !admin) || (fixed && sharer != user?.uid)
    if (!initialized) {
      // the browser has ALREADY moved (Back or Forward while the page starts; a restored tab can send a
      // popstate too): noted, and applied once the page can show an entry (initialize). Until 2026-11-17
      // this returned and nothing followed: the session stayed on the entry left, and its next write went
      // to the entry reached under the old index
      popStateDeferred = true
      return
    }
    // a link's traversal skips its scroll (onHistoryItemMouseDown), and narration's return to entry 0
    // scrolls to the header (onEditorChange): both marks are this traversal's, whatever it lands on, and
    // must be captured and cleared before onEditorChange can arm another for the next traversal
    const skipScroll = skipScrollForPopState
    skipScrollForPopState = false
    const toTop = scrollToTopOnPopState
    scrollToTopOnPopState = false
    if (!e?.state) {
      url_fragment = null // the launch's fragment, when still pending, is superseded (see below)
      const kept = launchQueryKept // (the entry a launch kept is left behind when this navigation's query takes the position: below)
      launchQueryKept = false
      retireReturn() // and so is a stop's return on its way
      // empty state indicates a change in url fragment, which we use to navigate if it matches an item; this seems to be due to hash change triggering a change in state (to null), see step 12 in https://developer.mozilla.org/en-US/docs/Web/API/Window/popstate_event#when_popstate_is_sent
      // the browser is then on a position of its own making: one more than the session's entries when the
      // fragment was just navigated to, an older one when it was traversed to, and which is not known. It is
      // dealt with BEFORE any distance is calculated: the position is no entry's (no link from it, nothing
      // written on it), and a fragment that names an item takes the position itself, as the first entry of a
      // new run (pushState replaces here: followed by a second position it gave [0, 1, null, 2] and a link
      // from 2 to 1 that landed on the null one; unnamed, the next scroll write gave [0, 1, 1]: review 3 of
      // scroll_history); a fragment that names none leaves it a cleared position, like a rejected state
      positionUnknown = true
      fragmentPosition = true
      try {
        handleFragment(decodedFragment(location.hash)) // a malformed fragment names nothing
      } finally {
        // the leave to take the position is this invocation's alone, however the handler ends: left set (a
        // malformed fragment's URIError was one way out), the next ordinary entry replaced the entry the
        // browser was then on (review 4 of scroll_history)
        if (fragmentPosition) {
          fragmentPosition = false
          // (a fragment that names nothing takes no entry, and the page still shows a launch's temporary first
          // view: the entry that launch kept stays kept, so that a stop's return to it restores it. Unkept here,
          // the return took its view for shown, and the box stayed empty over an entry that held the query:
          // review 2 of phantom_steps)
          launchQueryKept = kept
          // (`fragment`: the browser made this position after one of the notebook's entries, which Back still
          // reaches through it: no stop on it, below)
          history.replaceState({ owner: historyOwner, unknown: true, fragment: true }, '')
        }
      }
      return
    }

    // console.debug('onPopState', e.state, items.length + ' items')
    let state = e.state // can be replaced with state from history

    // note hash changes seem to produce a history entry with a numeric 'id', that then gets popped when user goes back, so we handle this by decrementing history index and replacing e.state with the state from history; not sure why this happens, could not find official docs on it, may have to do with sapper or svelte but could not confirm. however it seems to work in both chrome and safari
    if (typeof e.state.id != 'undefined' && sessionStateHistoryIndex > 0) {
      sessionStateHistoryIndex--
      state = { ...(sessionStateHistory.get(sessionStateHistoryIndex) ?? { index: sessionStateHistoryIndex, editorText: '' }) }
      replaceState(state, true /* skip reset while popping */)
    } else {
      // a state that is not this notebook's entry (ownEntry: another account's or another page's, one of
      // older code, which names no owner, another script's, a damaged one) is read no further, and the page
      // stays where it is: what the position held is CLEARED (a marker of the notebook's, with the address of
      // the view shown), and the position is held apart from the notebook's numbered entries
      // (positionUnknown), with nothing of the session's stamped on it. An integer index alone was taken as
      // proof until review 1 of scroll_history (2026-11-17): Back after a sign-out put the query of the
      // account that had signed out into this notebook's MindBox, its list above the header and its
      // listeners' input. Then the current state was written over the position, index included (review 2):
      // two positions of one index, and a link from the copy landed one entry short. Quiet for an entry
      // with an index (expected after a release and after a sign-out); nothing of the state is logged
      if (!ownEntry(e.state, historyOwner)) {
        const marker = e.state.unknown === true && e.state.owner === historyOwner
        if (!marker) {
          // (quiet either way: both are cleared as expected, and a stop leaves the console as it was; a state
          // without an index was a warning until review 6 of scroll_history)
          if (typeof e.state.index == 'undefined') console.debug('clearing onPopState w/ missing index')
          else console.debug('clearing onPopState of another notebook, or of older code')
          const shown = sessionStateHistory.get(sessionStateHistoryIndex)
          history.replaceState({ owner: historyOwner, unknown: true }, '', shown ? urlForState(shown) : undefined)
        }
        positionUnknown = true
        url_fragment = null // the launch's fragment, when still pending, is superseded (see below)
        // THE STOP (the owner, 2026-11-18: Back past the first entry the page can take moved the browser while
        // the page stayed, so Forward had to be pressed as often as Back had been). The browser has ALREADY
        // moved when the route hears of it here (the Navigation API lets a page cancel some same-document
        // traversals beforehand, under activation conditions: not used), so it goes back at once to
        // the position of the entry the session is on (stopReturn, src/history_entries.ts: by the Navigation
        // API's key, which also says which way the browser had moved), after what the position held is
        // cleared, above, as before. Until the return arrives the browser IS on a position that holds no
        // entry (positionUnknown: nothing is written there), and it stays one when no return can be said (no
        // Navigation API, no entry at a known position) or the return fails: then the page is where it was
        // left before the stop, with the list above the header hidden. The price, accepted by the owner: Back
        // no longer walks out of the app THROUGH such a position (a long press on Back, or closing the tab,
        // still leaves). Not at a native fragment's own position (`fragment`): that one lies between the
        // notebook's own entries, and a stop there would keep Back from the entries before it
        const landed = historyKey()
        const stop = marker && e.state.fragment === true ? null : stopReturn(window['navigation']?.entries() ?? null, landed, sessionEntryKey)
        if (landed === sessionEntryKey) sessionEntryKey = null // what that position held has been replaced
        // a landing while an earlier return is still on its way: the new attempt takes its place (the writes
        // kept are the held entry's all the same). Where none is made, ANOTHER NAVIGATION HAS TAKEN OVER, as at
        // a fresh fragment: the earlier attempt is retired and its writes are dropped. Made from here instead
        // (the refusal's way), a kept query was pushed from this position, a fragment's own behind the held
        // entry, and the held entry and everything ahead of it were gone (review 7 of scroll_history)
        if (!stop) retireReturn()
        else {
          stopView ??= { run: sessionRun, index: sessionStateHistoryIndex } // the held entry's view, until an edit is kept
          const attempt = (stopPending = { ...stop, since: Date.now() })
          const failed = () => refuseReturn(attempt)
          try {
            const { committed, finished } = window['navigation'].traverseTo(stop.key)
            committed.catch(failed)
            finished.catch(failed)
          } catch {
            failed()
          }
        }
        return
      }
      // the return of a stop has arrived (the position it went back to, by its key). The entry the session
      // is on, which the page shows: the page stays EXACTLY as it is (no restore: its view is that entry's,
      // and its position the reader's, which a scroll's write may not have recorded yet); the writes kept
      // while the browser was away are made now, from this entry and in their order (stopWork); and the note
      // says why nothing moved. While a page starts it shows no entry yet (initialize): the entry it was
      // created on is restored below as any entry reached, and nothing kept is its own
      const returned = stopPending && stopPending.key === historyKey() ? stopPending : null
      if (returned) {
        stopPending = null
        // (not while a launch keeps this entry under its temporary first view: that view was never the
        // entry's, so the entry is restored below as any entry reached, see launchQueryPending)
        // (unless a query waits in the debounce over that view: one the user typed, or one that has replaced
        // theirs since, as item code's set in the focused box does (`launchQueryReplaced`, with a change pending).
        // The page stays, and the query is applied from this entry when its debounce ends. Read from the typed
        // origin alone, which such a set rightly ends, the return restored the kept entry into the box and
        // cancelled the pending query, which the release of 2026-11-19 keeps: review 4 of phantom_steps. An
        // untouched temporary view has neither, and is restored)
        if (!(launchQueryKept && editorChangeInput === null && !(launchQueryReplaced && editorChangePending)) && e.state.run == sessionRun && e.state.index == sessionStateHistoryIndex && sessionStateHistory.get(e.state.index)) {
          positionUnknown = false
          stopView = null
          for (const work of stopWork.splice(0)) work()
          noteStop(returned.forward)
          return
        }
        stopWork = []
        stopView = null
        noteStop(returned.forward)
      }
      // an entry of another run of the notebook's (numbered before a launch on a state that was not its own,
      // or before a navigation from a position that held none): the session moves to that run, and holds
      // nothing of the one it leaves, whose distances from this one are not known
      if (e.state.run != sessionRun) {
        sessionStateHistory = new SessionEntries()
        sessionRun = e.state.run
      }
      // this notebook's entry that the session does not hold as the browser does is TAKEN as the browser
      // holds it: every entry carries its whole state, and the ones from before a reload are known to the
      // session by nothing else (see sessionStateHistory). Until 2026-11-17 such an entry was replaced with
      // the session's copy at its index, or with the current state when its index was past the session's,
      // with a warning each (out-of-bounds index, inconsistent state, then current index): Back and Forward
      // across a reload left the page where it was and overwrote the browser's entries, duplicates of the
      // session's among them. History links stay based on history.go: the session continues the kept
      // entry's numbering, so the difference of two indexes is the distance between two entries numbered
      // one after the other
      if (!_.isEqual(e.state, sessionStateHistory.get(e.state.index))) {
        sessionStateHistory.set(e.state.index, _.cloneDeep(e.state))
        sessionStateHistory = sessionStateHistory // trigger svelte update
      } else if (e.state.index == sessionStateHistoryIndex && !positionUnknown) {
        // the current entry as the session holds it, reached from itself: there is nothing to do (reached
        // from a position that holds no entry, it is restored below like any other)
        console.warn('ignoring onPopState for current index')
        return
      }
      positionUnknown = false
    }

    // a traversal that the page follows supersedes the launch's fragment when that is still pending (it is
    // handled after the welcome and the frames that follow initialization): handled later, it pushed the
    // departed entry's query over the entry reached and dropped the entries ahead (review 2 of scroll_history)
    url_fragment = null
    launchQueryKept = false // (the view restored below is its entry's own: a launch's temporary first view is gone)
    retireReturn() // and a stop's return still on its way, to another entry than this one
    // update session history index to the popped state
    // note we could be going back or forward w/ jumps allowed
    sessionStateHistoryIndex = state.index
    sessionEntryKey = historyKey() // the browser is on the session's entry (the stop, above)

    // restore intro mode for narration
    intro = state.intro

    // restore editor text and unsaved times
    recentWalk = null
    editorText = state.editorText || ''
    if (state.unsavedTimes) {
      items.forEach(item => (item.time = item.savedTime))
      state.unsavedTimes.forEach(entry => {
        const index = indexFromId.get(entry.id)
        if (index === undefined) return // item was deleted
        items[index].time = entry.time
      })
    }
    // the entry's position is the reader's: the layouts that restoring it causes (its query applied, its
    // items rendering) yield to it, as to an explicit scroll (they scroll to the item the query names
    // whenever its items are still rendering: a view restored at 1012 px stood at the named item, 418 px
    // on, a few seconds later; review 3 of scroll_history). Only those layouts: see updateItemLayout
    if (!skipScroll) restoredScrollQuery = editorText
    lastEditorChangeTime = 0 // disable debounce even if editor focused
    ignoreStateOnEditorChange = true // do not update history when going back
    restoredHideIndex = typeof state.hideIndex == 'number' ? state.hideIndex : 0
    try {
      onEditorChange(editorText, true /* keep_times */)
    } finally {
      restoredHideIndex = 0
      ignoreStateOnEditorChange = false
    }

    // restore (lower) hide index _after_ onEditorChange which sets it to default index given query
    if (!skipScroll) allowNoTargetScroll = false
    const savedHideIndex = typeof state.hideIndex == 'number' ? Math.min(state.hideIndex, items.length) : -1
    if (savedHideIndex > hideIndex) {
      hideIndex = savedHideIndex
      hideIndexExpanded = true
    }
    // sync lastVisible with the restored hideIndex via local record references (avoiding `items`
    // invalidation): onEditorChange laid out at the departed entry's hideIndex before raising it
    // here, leaving items revealed by this traversal with lastVisible=false so a later background
    // layout (e.g. renderRange completing) marked the first one a mover and scrolled back up to it
    for (let i = 0; i < items.length; i++) {
      const record = items[i]
      if (record) record.lastVisible = i < hideIndex
    }

    cancelPopStateScroll() // supersede any earlier traversal's pending scroll restore
    if (!skipScroll) {
      // scroll to state.scrollPosition (unless toTop was captured at entry from scrollToTopOnPopState);
      // the position is read NOW, since the state object is shared with history.state and a writer could
      // reach it before the frames below (see onScroll). Apply in one animation frame after tick() — after
      // popstate listeners finish (so a listener re-ranking before the scroll still sees the departed
      // viewport while popStateScrollPending holds the entry's position) and before the reached list's
      // first paint — then run the two-frame update_dom() pass afterwards to correct late-arriving layouts
      // or stale queued scrolls unless new reader scroll input intervened (readerScrollSeq)
      const scrollPosition = state.scrollPosition
      const scrollBase = state.scrollBase
      const token = popStateScrollToken
      popStateScrollPending = true // no departure is read off the departed view before the early scroll lands (onScroll)
      const applyScroll = () => {
        const headerTop = pageTop()
        scrollTo(
          toTop
            ? headerTop
            : ((headerdiv ? adjustedScrollPosition({ scrollPosition, scrollBase }, headerTop) : scrollPosition) ?? headerTop)
        )
      }
      tick().then(() => {
        if (token != popStateScrollToken) return
        requestAnimationFrame(() => {
          if (token != popStateScrollToken) return
          applyScroll()
          popStateEarlySeq = readerScrollSeq
        })
      })
      update_dom().then(() => {
        if (token != popStateScrollToken) return // a newer entry or traversal took over (cancelPopStateScroll)
        // scroll to last recorded scroll position at this state unless new reader input moved the page
        // after the early scroll landed; an entry that never recorded one (written before the page's
        // first-load scroll, see onEditorChange) is at the header, where that scroll left it
        if (popStateEarlySeq === null || readerScrollSeq === popStateEarlySeq) applyScroll()
        popStateScrollPending = false
        popStateEarlySeq = null
      })
    }
  }

  // an edit is unsaved when an item's text differs from its saved text or when its OPEN editor
  // holds typed text: the editor writes the textarea into item.editorText live (ZWSP-augmented,
  // see Editor.svelte onInput), while item.text is assigned only when editing ends
  // (onItemEditing), so the first test alone is false mid-edit. the one predicate behind the tab
  // close's discard prompt (onBeforeUnload) and the page-cache restore's (onPageShow)
  const editorUnsaved = item =>
    item.editing && item.editorText != null && removeZWSP(item.editorText) != removeZWSP(item.text)

  const changedAttrs = item => hasChangedAttrs(item, { readonly, fixed, equal: _.isEqual })
  const itemWritePending = item => hasPendingItemWrite(item, hasLocalIntent(item))
  const attrNeedsSave = item => hasUnsavedAttr(stripAttrToken(item.attr), item.savedAttr, item.unackedWrites, _.isEqual)

  function unsaved(item) {
    return (
      item.text != item.savedText ||
      // both sides stripped: a legacy item's stored text can carry a ZWSP (every save path strips them now)
      editorUnsaved(item) ||
      changedAttrs(item) ||
      itemWritePending(item)
    )
  }

  // set by the page-cache restore's reload (onPageShow) and by a reload asked for on the page (reloadOnRequest):
  // the discard was confirmed in the app's modal, or there was nothing to lose
  let reloading_after_restore = false
  // set only after the user confirms Discard on a voluntary sign-out; suppresses a second
  // beforeunload prompt and the kept-page notice without changing ordinary unload or forced flows
  let voluntarySignOutConfirmed = false

  // in-memory register of reload holds taken by item code (window._hold_reload: e.g. #pusher while a
  // push or deletion waits or runs); releasing a hold twice is harmless
  const reloadHolds = new Set<{ id: string; name: string }>()
  function holdReload(id: string, name = ''): () => void {
    const hold = { id: String(id ?? ''), name: String(name ?? '') }
    reloadHolds.add(hold)
    return () => {
      reloadHolds.delete(hold)
    }
  }

  // scoped reload holds for owner deletes in deleteItem (src/delete_hold.ts): released early once
  // a fresh onSnapshotsInSync barrier observes a positively persistent client, else on settlement
  // or explicit teardown; push holds in reloadHolds stay untouched
  const deleteHolds = createDeleteHoldController((db, cb) => onSnapshotsInSync(db, cb))
  const clearDeleteHolds = (skipUnsubscribe = false) => deleteHolds.clear(skipUnsubscribe)

  // what would be lost of each such item, by name, for the two lists below (src/unsaved_list.ts). its
  // state: text typed into its open editor; else a save that is not finished; else an open editor whose
  // text differs from the saved one with nothing typed since (an item just created, or one that was
  // written while it is edited); else a text that differs from the saved one. its name: a label of its
  // own (labelUnique; the label of the item's text as it stands, also where the typed text would change
  // it), else the first words of its text, of the typed text where there is one, with the reference a
  // select names such an item by (selectName: two entries of a log share the log's label). followed by
  // one `deleting` entry per pending owner delete and then one `pushing` entry per held item not listed
  // already (deduplicated by session item.id so `deleting` precedes `pushing` in either arrival order)
  function unsavedEntries(lost: (item) => boolean): UnsavedEntry[] {
    const listed = new Set<string>()
    const entries: UnsavedEntry[] = []
    const nameOf = item => {
      const typed = editorUnsaved(item)
      const own = item.labelUnique ? item.labelText || item.label : ''
      return unsavedName(own, typed ? item.editorText : item.text, own ? '' : selectName(item))
    }
    for (const item of items) {
      if (!lost(item)) continue
      listed.add(item.id)
      const typed = editorUnsaved(item)
      const hasBody = item.text != item.savedText || typed || itemWritePending(item)
      entries.push({
        name: nameOf(item),
        state: typed ? 'editing' : hasLocalIntent(item) ? 'saving' : item.editing ? 'editing' : 'unsaved',
        ...(hasBody ? { body: item.editing ? (item.editorText ?? item.text ?? '') : (item.text ?? '') } : {}),
      })
    }
    for (const hold of deleteHolds.entries()) {
      if (hold.id && listed.has(hold.id)) continue
      if (hold.id) listed.add(hold.id)
      entries.push({ name: hold.name || unsavedName('', ''), state: hold.state })
    }
    for (const hold of reloadHolds) {
      if (hold.id && listed.has(hold.id)) continue
      if (hold.id) listed.add(hold.id)
      const index = hold.id ? indexFromId.get(hold.id) : undefined
      const item = index != null ? items[index] : undefined
      entries.push({ name: item ? nameOf(item) : unsavedName(hold.name, ''), state: 'pushing' })
    }
    if (hasOwedHiddenState()) entries.push(HIDDEN_UNSAVED_ENTRY)
    return entries
  }

  // AFTER THE BROWSER'S OWN BOX (the owner, 2026-11-25: "let's just show the list right after
  // cancellation of reload, not worth complicating it with handling all reload cases"). the box
  // (onBeforeUnload) shows the browser's fixed words, nothing of the page's, and tells the page nothing
  // of its answer. so, as the box is asked for, what it is about is TAKEN (the items' names and states
  // at that moment: by the time the list shows, a save may have finished, and its item would be missing
  // from a list made then) and a timer is started. a page that is left drops the timer at its pagehide
  // (dropUnsavedNotice); a page that still runs when the timer does shows what was taken, in the app's
  // own dialog. a heuristic: the timer counts from the ask, so a page that stood still under the box
  // runs it as soon as it runs again; and a page that is left slowly (a reload confirmed while the
  // server takes long to answer) can show the list for that moment, by which nothing is lost. each ask
  // starts the one timer anew, with its own list; and no list is shown where another dialog of the app
  // is visible WHEN THE TIMER RUNS (asked for then, the app would show it once that dialog is closed)
  const UNSAVED_NOTICE_MS = 400
  let unsavedNoticeTimer
  function listUnsavedIfKept(entries: UnsavedEntry[]) {
    if (isNativeGuarded() || voluntarySignOutConfirmed) return
    clearTimeout(unsavedNoticeTimer)
    unsavedNoticeTimer = setTimeout(() => {
      if (_modal_visible() || isNativeGuarded() || voluntarySignOutConfirmed) return
      _modal(unsavedNotice(entries), { confirm: 'OK', background: 'confirm' })
    }, UNSAVED_NOTICE_MS)
  }
  const dropUnsavedNotice = () => clearTimeout(unsavedNoticeTimer)

  const hasOwedHiddenState = () => !signedOut && hiddenPersistence.owesAppState()

  function onBeforeUnload(e) {
    if (reloading_after_restore || voluntarySignOutConfirmed) return // no browser discard prompt on top of the restore's own or a confirmed voluntary sign-out
    const hasUnsaved = processed && items.some(unsaved)
    const hasLocalHolds = deleteHolds.hasAny()
    const hasHidden = hasOwedHiddenState()
    if (!hasUnsaved && !hasLocalHolds && !reloadHolds.size && !hasHidden) return
    const holdEntries = hasLocalHolds ? deleteHolds.entries() : []
    const hasDeletes = holdEntries.some(h => h.state == 'deleting')
    const hasCommands = holdEntries.some(h => h.state == 'commanding')
    // (the box is asked for by an unsaved text, a pending owner delete or command, a standing push
    // hold, or owed hidden app state; once it is, the list for a kept page names what the app's own
    // reload question names)
    listUnsavedIfKept(unsavedEntries(item => processed && (unsaved(item) || hasLocalIntent(item))))
    const msg = hasUnsaved
      ? 'Discard unsaved changes?'
      : hasDeletes && !hasCommands && !hasHidden
        ? 'Leave with deletes pending?'
        : hasCommands && !hasDeletes && !reloadHolds.size && !hasHidden
          ? 'Leave with commands pending?'
          : hasCommands || hasHidden
            ? 'Leave with work pending?'
            : 'Leave with pushes pending?'
    // see https://stackoverflow.com/a/7317311
    e.returnValue = msg // gecko + ie
    return msg // gecko + webkit, safari, chrome, etc
  }

  const RELOAD_OVERLAY_MS = 20_000
  let reloading = false
  let reloadingTimer: ReturnType<typeof setTimeout> | undefined
  // shows the loading overlay until the new page arrives (unless beforeunload can still ask),
  // and clears it (and the bypass) after RELOAD_OVERLAY_MS if the reload fails to navigate
  function reloadPage(onFail?: () => void, passive = false) {
    if (ios || android) {
      try {
        if (passive && (initialized || passiveReloadFocus)) {
          const g = getGlobalFocusIndex()
          const wasFocused = initialized ? focused && (focusIndex ?? 0) >= g : shouldFocusOnInit(passiveReloadFocus, g)
          sessionStorage.setItem(PASSIVE_RELOAD_FOCUS_KEY, encodePassiveReload(wasFocused, g))
        } else sessionStorage.removeItem(PASSIVE_RELOAD_FOCUS_KEY)
      } catch {}
    }
    const mayAskBeforeUnload =
      !reloading_after_restore &&
      !voluntarySignOutConfirmed &&
      ((processed && items.some(unsaved)) || deleteHolds.hasAny() || reloadHolds.size > 0 || hasOwedHiddenState())
    if (!mayAskBeforeUnload) reloading = true
    clearTimeout(reloadingTimer)
    reloadingTimer = setTimeout(() => {
      reloading = reloading_after_restore = false
      if (ios || android) try { sessionStorage.removeItem(PASSIVE_RELOAD_FOCUS_KEY) } catch {}
      onFail?.()
    }, RELOAD_OVERLAY_MS)
    try {
      location.reload()
    } catch (e) {
      clearTimeout(reloadingTimer)
      reloading = reloading_after_restore = false
      if (ios || android) try { sessionStorage.removeItem(PASSIVE_RELOAD_FOCUS_KEY) } catch {}
      onFail?.()
      throw e
    }
  }

  // A RELOAD ASKED FOR ON THE PAGE (window._reload: an item's reload button, where the browser shows none, as in
  // a home-screen web app): at once when nothing would be lost; otherwise only after asking, in the app's own
  // modal and BEFORE the navigation. two things would be lost. an edit that is not saved (unsaved, the tab
  // close's predicate). and a save that is not finished (hasLocalIntent): a save queued behind a write that
  // still awaits its acknowledgement exists only in this page's promise chain, while the three texts that
  // unsaved compares can all agree (saved A; saved as B, that write in flight; put back to A and saved again:
  // text, savedText and editorText all say A, B is the one write issued, and a reload leaves B). the browser's
  // discard prompt (onBeforeUnload) cannot be relied on for either: iOS Safari is documented to omit
  // beforeunload on a refresh. a reload confirmed here is not prompted for again. resolves to whether the
  // page is being reloaded (false: the question was cancelled, or closed some other way)
  function reloadOnRequest(): Promise<boolean> {
    if (isNativeGuarded()) return Promise.resolve(false)
    const reload = () => {
      if (isNativeGuarded()) return false
      reloading_after_restore = true // confirmed in the modal below, or nothing to lose (see onBeforeUnload)
      reloadPage()
      return true
    }
    const lost = item => unsaved(item) || hasLocalIntent(item)
    if (!items.some(lost) && !deleteHolds.hasAny() && !reloadHolds.size && !hasOwedHiddenState())
      return Promise.resolve(reload())
    // (the question lists what would be lost, by name: the owner, 2026-11-23: "Can the reload prompt be a
    // modal that lists items?")
    const ask = (rechecked: boolean): Promise<boolean> => {
      const entries = unsavedEntries(lost)
      const hadHidden = entries.some(e => e.state == 'hidden')
      return _modal(reloadQuestion(entries), { confirm: 'Reload', cancel: 'Cancel' }).then(ok => {
        if (ok !== true || isNativeGuarded()) return false
        if (!rechecked && !hadHidden && hasOwedHiddenState()) return ask(true)
        return reload()
      })
    }
    return ask(false)
  }

  // THE PAGE-CACHE RESTORE (see src/page_lifecycle.ts, table-tested): the browser fired pagehide
  // when it parked this page (a back navigation; on iOS every background tab Safari suspends),
  // and the Firestore SDK's own pagehide handler took one of its two branches on the client: on
  // an iPhone WebKit browser, and on Safari 14-16 on Mac or iPad, it left the client in a
  // restricted queue with persistence open, where every later operation hangs without a word
  // (the SDK's WebKit-bug branch); on every other browser it ran shutdown() — the primary lease
  // released, the client metadata deleted, SimpleDb closed, this tab out of the multi-tab
  // protocol. no snapshot, no listener error and no save can be relied on from it now, so the
  // restored page would silently keep the item set it was hidden with. the SDK's restart is
  // terminate() plus a fresh client; the app reloads instead (every listener and the item state
  // would need rebuilding): at once, or after asking when an edit is unsaved (the reload discards
  // it; the dead client could never have saved it either)
  let recoveryPrompt: { stamp: () => void; message: string; note?: string; log?: boolean } | null = null
  let recoveryPromptDeferred = false
  const sdkBranch = () => navigator.userAgent.includes('Safari') && !navigator.userAgent.includes('Chrome') && /(?:Version|Mobile)\/1[456]/.test(navigator.appVersion + ' ' + navigator.userAgent) ? 'restricted' : 'shutdown'
  function openRecoveryPrompt() {
    if (!recoveryPrompt) return
    if (isNativeGuarded()) { recoveryPromptDeferred = true; return }
    if (!modal) { recoveryPromptDeferred = true; return }
    recoveryPromptDeferred = false
    const { stamp, message, log } = recoveryPrompt
    const lost = item => processed && (unsaved(item) || hasLocalIntent(item))
    const topBox = () => (fixed ? '' : editorText)
    const show = (rechecked: boolean) => {
      const entries = unsavedEntries(lost)
      const hadHidden = entries.some(e => e.state == 'hidden')
      const boxState = topBoxCopyState(topBox())
      const canCopy = entries.some(e => e.body != null) || boxState === 'copyable'
      const notes: string[] = []
      if (canCopy) notes.push('Copy includes current note text and the top box.')
      if (boxState === 'excluded') notes.push('Top-box command excluded.')
      if (hadHidden) notes.push('Hidden app state cannot be copied (it has no note text).')
      const detail = notes.length ? ` ${notes.join(' ')}` : ''
      _modal(
        `${message} Reloading discards any draft in an open editor or in the top box.${detail}${entries.length ? `\n\n${unsavedListHtml(entries)}` : ''}`,
        {
          ...(canCopy
            ? {
                copy: {
                  label: 'Copy unsaved',
                  getText: () => unsavedCopyText(unsavedEntries(lost), topBox()),
                },
              }
            : {}),
          cancel: 'Later', extra: 'Reload', canConfirm: () => false, background: 'cancel',
          style: 'max-height: 90vh; max-height: 90dvh; overflow-y: auto',
          onCancel: () => { if (log) console.warn('pagehide return choice: later') },
          onExtra: () => {
            if (isNativeGuarded()) return
            if (!rechecked && !hadHidden && hasOwedHiddenState()) return show(true)
            if (log) console.warn('pagehide return choice: reload')
            try { stamp() } catch {}
            reloading_after_restore = true
            reloadPage()
          },
        }
      )
    }
    show(false)
  }
  function placePageHideNote(node: HTMLElement) {
    const place = () => {
      const v = window.visualViewport
      if (shellEdges) {
        node.style.setProperty('--keyboard-clearance', v ? `${Math.max(0, Math.round(innerHeight - (v.offsetTop + v.height) + 44))}px` : '0px')
      } else {
        node.style.bottom = `${v ? Math.max(96, Math.round(innerHeight - (v.offsetTop + v.height) + 44)) : 96}px`
      }
    }
    place()
    const v = window.visualViewport
    v?.addEventListener('resize', place)
    v?.addEventListener('scroll', place)
    window.addEventListener('resize', place)
    return {
      destroy() {
        v?.removeEventListener('resize', place)
        v?.removeEventListener('scroll', place)
        window.removeEventListener('resize', place)
      },
    }
  }
  const isPageHideActionKey = (e: KeyboardEvent) =>
    (e.key == 'Enter' || e.key == ' ') && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey
  function onOverlayButtonKeyDown(e: KeyboardEvent, action: () => void) {
    if (!isPageHideActionKey(e) || modal?.visible()) return
    e.preventDefault()
    e.stopPropagation()
    if (!e.repeat) action()
  }
  function onPageHideButtonKeyUp(e: KeyboardEvent) {
    if (!isPageHideActionKey(e)) return
    e.preventDefault()
    e.stopPropagation()
  }
  // the RECOVERY of a dead client (page-cache restore, post-pagehide return, resume probe):
  // clean first restore/timeout reloads at once; any unsolicited question marks warned before
  // queuing one safe dialog (Later + deliberate extra Reload) and keeps a reachable sign.
  // Shell-only guard: submitted sign-in, finishing reload, and local sign-out (including Try Again).
  const isNativeGuarded = () => (nativeShellAtLoad || nativeAttemptStarted) && (nativeSignIn?.phase === 'submitted' || nativeNeedsReload || signingOut || signedOut)
  function triggerNativeReload(passive = false) {
    if (!nativeNeedsReload || reloading) return
    reloading = true
    try { reloadPage(undefined, passive) } catch {}
  }
  function enterNativeReload(passive = false) {
    const stamp = nativeDeferredRestoreStamp
    nativeDeferredRestoreStamp = null
    if (stamp) try { stamp() } catch {}
    nativeNeedsReload = true
    modal?.close()
    triggerNativeReload(passive)
  }
  function recover(action: 'reload' | 'prompt', stamp: () => void, message: string, note?: string) {
    wakeTrial?.cancel()
    if (isNativeGuarded()) {
      if (action == 'reload') {
        if (nativeNeedsReload) try { stamp() } catch {}
        else nativeDeferredRestoreStamp = stamp
      } else if (nativeSignIn?.phase === 'submitted' && !recoveryPrompt) {
        pageReturn.markWarned()
        recoveryPrompt = { stamp, message, note }
        recoveryPromptDeferred = true
      }
      syncSign.onRecovery()
      updateSyncSign()
      return
    }
    if (recoveryPrompt) return
    if (action == 'reload') {
      if (nativeSignIn?.phase === 'waiting') cancelWaitingNativeSignIn()
      try { stamp() } catch {}
      reloading_after_restore = true // the reload's beforeunload must not prompt again (see onBeforeUnload)
      syncSign.onRecovery()
      updateSyncSign()
      return reloadPage(undefined, true)
    }
    pageReturn.markWarned()
    recoveryPrompt = { stamp, message, note }
    syncSign.onRecovery()
    updateSyncSign()
    openRecoveryPrompt()
  }
  let queueFailureSeen = false
  function onQueueFailure() {
    clearDeleteHolds(true)
    if (queueFailureSeen) return
    queueFailureSeen = true
    faultNotes.queueFailed()
    if (clearingFirestoreCache || signingOut || reloading || reloading_after_restore || recoveryPrompt || firestore_shutdown_prompted) return
    faultNotes.note('dlg:queue')
    recover(
      'prompt',
      () => {},
      'Saving has stopped in this window after an internal error of its data store: changes made elsewhere no longer arrive, and edits can no longer be saved from this page. Copy any unsaved edits, then reload.',
      'Saving has stopped. Copy edits.'
    )
  }
  function onListenerError() {
    if (clearingFirestoreCache || signingOut || reloading || reloading_after_restore || recoveryPrompt || firestore_shutdown_prompted) return
    faultNotes.note('dlg:listener')
    recover(
      'prompt',
      () => {},
      'Live sync stopped in this window after a listener error: changes made elsewhere may no longer arrive, and this window cannot confirm it is up to date. Copy any unsaved edits, then reload.',
      'Sync stopped. Copy unsaved edits.'
    )
  }
  function promptExpiredSessionRecovery() {
    if (clearingFirestoreCache || signingOut || reloading || reloading_after_restore || recoveryPrompt || firestore_shutdown_prompted) return
    recover(
      'prompt',
      () => {},
      'Your sign-in ended in this window: live sync stopped. Copy your latest edits, including saves still in progress, then reload to sign in; only changes already persisted locally can resume on the same account.',
      'Sign-in ended. Copy drafts.'
    )
  }
  const hasUnsavedOrPendingDeletes = () => items.some(unsaved) || deleteHolds.hasAny() || hasOwedHiddenState()
  const pageReturn = createPageReturn({
    isVisible: () => document.visibilityState == 'visible',
    hasPersistentCache: () => !isSharedOrigin(hostname), // persisted fallback keeps shared-origin check alone
    isSyncActive: () => !window['_disable_sync'] && !reloading && !reloading_after_restore && !signingOut && !clearingFirestoreCache,
    hasUnsaved: hasUnsavedOrPendingDeletes,
    onRestore: action => {
      console.warn('restored from the page cache: the local data store shut down at pagehide (reload to resume sync)')
      if (action == 'prompt') faultNotes.note('dlg:restore')
      recover(action, () => sessionStorage.setItem(RESTORED_RELOAD_KEY, String(Date.now())),
        `MindPage was restored from the browser's page cache, which shut down its local data store: changes made elsewhere no longer arrive, and edits can no longer be saved from this page. Copy any unsaved edits, then reload.`)
    },
    onWarn: (action, info) => {
      if (useNativeShellUi && (signingOut || signedOut || nativeNeedsReload)) return
      console.warn(`pagehide return: signal=${info.signal} persisted=${info.persisted} after=${Math.round((Date.now() - info.at) / 1000)}s branch=${sdkBranch()}`)
      recoveryPrompt = {
        stamp: () => {}, log: true,
        message: 'The browser put this window away and brought it back. Its local data store may have shut down, so changes may no longer arrive and edits may no longer be saved. Copy any unsaved edits, then reload.',
      }
      wakeTrial?.cancel()
      syncSign.onRecovery()
      updateSyncSign()
      if (action == 'warn') openRecoveryPrompt()
    },
  })

  // THE RESUME PROBE (see src/page_lifecycle.ts, table-tested): the hypothesis that a page
  // suspended without a page-cache park (a home-screen web app on iOS) fires no persisted
  // pageshow when it returns and turns visible again with the client it was hidden with, whose
  // stream the suspension may have killed without a word. after a long enough hide the page
  // reads its own instance record from the server with a deadline: an answer means the
  // listener's transport is live (the same Listen stream), an error a client that could answer
  // at all, left to the SDK's own reconnection, no answer the recovery heuristic (a reload, or
  // the prompt over an unsaved edit). a resume while offline defers the check to the `online`
  // event (review 0 R1), and an attempt is invalidated when the page hides or goes offline
  // before its deadline (review 0 R2): its late result recovers nothing, while the check itself
  // stays pending until an attempt of it is accepted, so a brief interruption loses nothing
  // (review 1 R4: `ResumeSchedule`). the hide's length is measured from the visibility events;
  // the facts ride the instance record (see updateInstance) for the #status item
  const resumeSchedule = new ResumeSchedule() // what is due (src/page_lifecycle.ts, review 1 R4)
  let lastWakeRestartAt = -Infinity
  let nudgingOnline = false // skips our own onOnline while a synthetic `online` event restarts Firestore
  let wakeHideUnsent: WakeUnsent | undefined, wakeAttemptUnsent: { hide?: WakeUnsent; woke: WakeUnsent } | undefined
  let pushProfileReadsInFlight = 0
  const wakeTrace = isClient
    ? createWakeTrace({
        warn: warnDiagnostic,
        env: () => ({
          shell: nativeShellAtLoad,
          platform: navigator.platform,
          standalone: (navigator as { standalone?: unknown }).standalone,
        }),
      })
    : null
  const noteWake = (fn: (t: WakeTrace) => void) => {
    if (!wakeTrace) return
    try {
      fn(wakeTrace)
    } catch {}
  }
  const wakeTrialEligibleAtLoad = isClient && (() => {
    try {
      return isWakeTrialLoadEligible({
        platform: navigator.platform,
        isTopLevel: window.self === window.top,
        fixed,
        sharedOrigin: isSharedOrigin(location.hostname),
        href: location.href,
      })
    } catch {
      return false
    }
  })()
  const wakeTrialProjectId = isClient && typeof firebase?.options?.projectId === 'string' && firebase.options.projectId ? firebase.options.projectId : null
  const wakeTrialDatabase = wakeTrialProjectId ? `projects/${wakeTrialProjectId}/databases/(default)` : null
  const isPersonalOwnerNow = (): boolean => isPersonalOwner({
    ownerUid: PUBLISHER_UID, authStateReceived, confirmedUid, currentUid: (getAuth ? getAuth(firebase) : null)?.currentUser?.uid ?? null, actingUid: user?.uid ?? null,
    signedIn: signedin, fixed, sharedOrigin: isSharedOrigin(hostname), admin, anonymous, readonly,
    signingIn, signingOut, signedOut, accountLeft: !!(isClient && (window as unknown as RelayWindowLike)._notification_account_left),
  })
  const isWakeTrialContext = (): boolean => {
    if (!wakeTrialEligibleAtLoad) return false
    if (document.defaultView !== window || !wakeNudgePhoneApp({ platform: navigator.platform })) return false
    if (!isPersonalOwnerNow()) return false
    return !ingressStopped && !pageRecovering() && !clearingFirestoreCache && !firestore_shutdown_prompted && !nativeNeedsReload
  }
  const wakeTrial = wakeTrialEligibleAtLoad
    ? createWakeTrial({
        usingEmulators: isEmulatorLocation(location.hostname, location.port),
        appDatabase: wakeTrialDatabase,
        initialHidden: document.visibilityState == 'hidden',
        isEligibleContext: isWakeTrialContext,
        isVisible: () => document.visibilityState == 'visible',
        isOnline: () => navigator.onLine,
      })
    : null
  const ownWrites = createOwnWriteTracker()
  const pageRecovering = () => pageReturn.hasPendingHide() || !!recoveryPrompt || reloading || reloading_after_restore
  let syncSignState: SyncSignState | null = null
  let pressedSyncSign: SyncSignState | null = null
  let pressedSyncSignTouchId: number | null = null
  let syncInSyncUnsub: (() => void) | null = null
  const syncSignContext = () => ({
    eligible: signedin && !anonymous && !admin && !fixed,
    visible: !isClient || document.visibilityState == 'visible',
    suppressed: loadingVisible || signingIn || signingOut || signedOut || isNativeGuarded() || nativeNeedsReload || pageRecovering() || clearingFirestoreCache || firestore_shutdown_prompted || activationPromptActive || encryptionErrorActive,
  })
  const clearSyncSignPress = () => { pressedSyncSign = null; pressedSyncSignTouchId = null }
  const saveTasks = createSaveTaskCounter()
  const syncSign = createSyncSign({
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: id => clearTimeout(id),
    online: isClient ? navigator.onLine : true,
    context: { eligible: false, visible: !isClient || document.visibilityState == 'visible', suppressed: true },
    hasPendingWork: () => serverOpsInFlight > 0 || deferredRemoteChanges.size > 0 || hasVoluntarySignOutWork(),
    readActiveSaves: saveTasks.count,
    onChange: next => { syncSignState = next; if (!next) clearSyncSignPress() },
    onGreenDecision: createSyncGreenDiag({
      sink: warnDiagnostic,
      isOwner: isPersonalOwnerNow,
      readWorkFlags: () => ({ ops: serverOpsInFlight > 0, pr: pushProfileReadsInFlight > 0, def: deferredRemoteChanges.size > 0 }),
    }),
  })
  const isShiftOwnerNow = () =>
    isPersonalOwnerNow() &&
    window.self === window.top &&
    document.defaultView === window &&
    document.visibilityState == 'visible' &&
    !ingressStopped &&
    !pageRecovering() &&
    !clearingFirestoreCache &&
    !firestore_shutdown_prompted &&
    !nativeNeedsReload
  const canStartShiftRec = () =>
    authStateReceived &&
    confirmedUid === PUBLISHER_UID &&
    !!user &&
    !loadingVisible &&
    initialized &&
    headerScrolled &&
    !renderingVisibleItems &&
    signedin &&
    !recoveryPrompt &&
    !reloading &&
    !reloading_after_restore &&
    isShiftOwnerNow()
  const shiftHost =
    isClient && Date.now() < SHIFT_REC_END_MS
      ? createShiftHost({
          create: ({ onDisarm, onStop }) =>
            createShiftRecorder({
              layout: pageScrollMode ? 'page' : 'body',
              sink: warnDiagnostic,
              isOwner: isShiftOwnerNow,
              isReady: () =>
                !loadingVisible &&
                initialized &&
                headerScrolled &&
                !renderingVisibleItems &&
                !popStateScrollPending &&
                !modal?.visible() &&
                !deleteConfirmPending,
              readFrame: ref => readShiftDomFrame(document, window, scroller, appliedZoom, columnCount, ref),
              itemIndex: id => indexFromId.get(id),
              readerScrollSeq: () => readerScrollSeq,
              lastReaderScrollTime: () => lastReaderScrollTime,
              lastEditTime: () => lastEditTime,
              observeWidgets: (ids, fn) => observeShiftWidgets(document, ids, fn),
              onDisarm,
              onStop,
            }),
          bind: rec => bindShiftDom(window, scrollEventTarget, rec),
          canStart: canStartShiftRec,
        })
      : null
  $: {
    void [
      authStateReceived,
      confirmedUid,
      user,
      loadingVisible,
      initialized,
      headerScrolled,
      renderingVisibleItems,
      signedin,
      recoveryPrompt,
      reloading,
      reloading_after_restore,
      ingressStopped,
      clearingFirestoreCache,
      firestore_shutdown_prompted,
      nativeNeedsReload,
    ]
    if (
      recoveryPrompt ||
      reloading ||
      reloading_after_restore ||
      ingressStopped ||
      clearingFirestoreCache ||
      firestore_shutdown_prompted ||
      nativeNeedsReload
    ) {
      shiftHost?.active?.onRecovery()
    } else {
      shiftHost?.start()
    }
  }
  const onSyncSignPointerDown = (e: PointerEvent) => { if (e.pointerType === 'touch') return; pressedSyncSign = syncSignState; pressedSyncSignTouchId = null }
  const onSyncSignMouseDown = () => { if (!pressedSyncSign) pressedSyncSign = syncSignState }
  const onSyncSignTouchStart = (e: TouchEvent) => {
    if (e.touches.length !== 1 || e.changedTouches.length !== 1) { clearSyncSignPress(); return }
    pressedSyncSign = syncSignState
    pressedSyncSignTouchId = e.changedTouches[0].identifier
  }
  const onSyncSignTouchEnd = (e: TouchEvent) => {
    const target = pressedSyncSign
    const touchId = pressedSyncSignTouchId
    clearSyncSignPress()
    if (!target || touchId === null || e.touches.length > 0 || e.changedTouches.length !== 1) return
    const touch = e.changedTouches[0]
    if (!touch || touch.identifier !== touchId) return
    const btn = e.currentTarget as HTMLElement | null
    if (!btn || !btn.isConnected) return
    const hit = document.elementFromPoint(touch.clientX, touch.clientY)
    if (hit !== btn && !btn.contains(hit)) return
    syncSign.dismiss(target)
  }
  const onSyncSignClick = (e: MouseEvent) => {
    const target = pressedSyncSign
    clearSyncSignPress()
    if (target) syncSign.dismiss(target)
    else if (e.detail === 0) syncSign.dismiss()
  }
  const dismissSyncSignFromKey = () => { clearSyncSignPress(); syncSign.dismiss() }
  const updateSyncSign = () => syncSign.setContext(syncSignContext())
  $: {
    void [signedin, anonymous, admin, fixed, loadingVisible, signingIn, signingOut, signedOut, reloading, reloading_after_restore, recoveryPrompt, clearingFirestoreCache, firestore_shutdown_prompted, activationPromptActive, encryptionErrorActive, nativeGuardActive, nativeNeedsReload, nativeSignInPhase, nativeAttemptStarted]
    updateSyncSign()
  }
  const wakeNudge = createWakeNudgeRunner({
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: id => clearTimeout(id),
    restartFacts: now => ({
      phoneApp: wakeNudgePhoneApp({
        platform: navigator.platform,
        standalone: (navigator as { standalone?: unknown }).standalone,
      }),
      restartOn:
        (WAKE_NUDGE_RESTART || window['_wake_nudge_restart'] === true) &&
        (navigator as { standalone?: unknown }).standalone === true,
      visible: document.visibilityState == 'visible',
      online: navigator.onLine,
      sinceRestartMs: now - lastWakeRestartAt,
      serverOpsInFlight,
      hiddenOwes: hiddenPersistence.owesAny(),
      recovering: pageRecovering(),
    }),
    alone: () => {
      const q = queryTabLocks()
      const res = q.then(wakeNudgeAloneFromLocks)
      noteWake(t => t.onLockQuery(q))
      return res
    },
    onSlow: () => noteWake(t => t.onSlow(pushProfileReadsInFlight > 0)),
    onRecord: (facts, trigger) => {
      window['_wake_nudge'] = facts
      if (instance) instance.wakes = appendWakeHistory(instance.wakes, facts, wakeAttemptUnsent, trigger)
      wakeAttemptUnsent = undefined
    },
    // diagnostic record of the latest measured attempt ({ time, hidden_ms, dry?, late? }; see src/page_lifecycle.ts)
    onMeasure: measure => {
      window['_wake_nudge_measure'] = measure
      if (instance) instance.wakes = mergeWakeMeasure(instance.wakes, measure)
    },
    onPublish: updateInstance,
    onRestart: now => {
      wakeTrial?.onNetworkRestart()
      lastWakeRestartAt = now
      // Firestore's BrowserConnectivityMonitor listens on window `online` and calls restartNetwork
      // (OnlineState.Unknown, backoff reset; synchronous with restartFacts so no await sits between)
      nudgingOnline = true
      try {
        window.dispatchEvent(new Event('online'))
      } finally {
        nudgingOnline = false
      }
    },
    onLog: line => console.debug(line),
    followupRead: () =>
      instanceId
        ? rawGetDocFromServer(doc(getFirestore(firebase), 'instances', instanceId))
        : Promise.reject({ code: 'failed-precondition' }),
    waitForPendingWrites: () => waitForPendingWrites(getFirestore(firebase)),
    ownWriteAge: () => ownWrites.age(Date.now()),
  })
  function onVisibilityChange() {
    const visAt = Date.now()
    noteWake(t => t.onVisibility(document.visibilityState == 'hidden'))
    if (document.visibilityState == 'hidden') {
      wakeTrial?.onHidden()
      shiftHost?.active?.onHide()
    } else {
      shiftHost?.start()
    }
    if (document.visibilityState == 'hidden') faultNotes.hidden()
    else faultNotes.visible()
    if (document.visibilityState == 'hidden') {
      pageReturn.onHidden()
      endStopNote() // its timer can be held while hidden (see noteStop)
      endRecentWalk() // a release while hidden is not seen
    } else {
      if (pageReturn.hasPendingHide()) pageReturn.onReturn('visible')
      if (ios || android) completePendingFocus()
    }
    lastChangeController.onVisibilityChange()
    if (document.visibilityState == 'visible') pushController.onVisibleReturn()
    if (!instance) {
      if (document.visibilityState != 'hidden') wakeTrial?.onVisibleReturn()
      if (document.visibilityState == 'visible') syncSign.setOnline(navigator.onLine)
      updateSyncSign()
      return
    }
    if (document.visibilityState == 'hidden') {
      instance.hidden_time = Date.now()
      wakeHideUnsent = { ops: serverOpsInFlight, owes: hiddenPersistence.owesAny() }
      wakeAttemptUnsent = undefined
      resumeSchedule.invalidate() // a pending attempt's result is stale now; the check stays
      wakeNudge.cancel()
      updateSyncSign()
      return
    }
    instance.visible_time = Date.now()
    const hide = wakeHideUnsent
    wakeHideUnsent = undefined
    const hiddenMs = instance.hidden_time ? instance.visible_time - instance.hidden_time : 0
    syncSign.setOnline(navigator.onLine)
    const due = resumeSchedule.shown({ hiddenMs, online: navigator.onLine, anonymous })
    const nudge = window['_wake_nudge_off'] || !instanceId || pageRecovering()
      ? 'none'
      : wakeNudgeAction({ hiddenMs, online: navigator.onLine, anonymous, sinceRestartMs: Date.now() - lastWakeRestartAt })
    // unwrapped: the nudge's / probe's own read must not hold its own restart; fresh random id
    // under items per call (like serverCheck.ask) because repeating one document reuses a cached
    // target record with an old sequence number, which GC can evict before primary takes it up
    const readAt = Date.now()
    const read = nudge != 'none' ? rawGetDocFromServer(doc(collection(getFirestore(firebase), 'items'))) : undefined
    wakeTrial?.onVisibleReturn({
      wakeTime: visAt,
      hiddenMs,
      online: navigator.onLine,
      visible: document.visibilityState == 'visible',
      nudge,
      dueProbe: !!due,
      recovering: pageRecovering(),
      stopped: ingressStopped,
      read,
    })
    if (read) syncSign.onWakeStart(read)
    if (due) void probeLiveness(due, read)
    if (read) {
      wakeAttemptUnsent = { ...(hide ? { hide } : {}), woke: { ops: serverOpsInFlight, owes: hiddenPersistence.owesAny() } }
      wakeNudge.start(hiddenMs, read, nudge == 'nudge')
      noteWake(t => t.onWakeStart(visAt, readAt, read))
    }
    updateSyncSign()
  }
  function onOnline() {
    if (nudgingOnline) return
    wakeTrial?.onNetworkRestart()
    syncSign.setOnline(true)
    lastWakeRestartAt = Date.now() // real `online` restarts Firestore streams too: counts toward cooldown
    // after the grace the SDK needs to restart its streams (a read issued at once fails fast);
    // the check runs only while the page is still visible and online then
    setTimeout(() => {
      if (!navigator.onLine) return
      const due = resumeSchedule.online({ visible: document.visibilityState == 'visible', anonymous })
      if (due) void probeLiveness(due)
    }, RESUME_ONLINE_GRACE_MS)
  }
  function onOffline() {
    wakeTrial?.onOffline()
    noteWake(t => t.onCancel('off'))
    resumeSchedule.invalidate() // a pending attempt's read can only fail or time out now; the check stays
    wakeNudge.cancel()
    syncSign.setOnline(false)
  }
  // exposed for a tethered console: the probe for a hide of the given length, whatever the
  // visibility events said; window._probe_timeout_ms shortens the deadline (the lifecycle rows)
  if (isClient) window['_probe_liveness'] = (hiddenMs: number) => probeLiveness(hiddenMs)
  // one-question server check for item code (src/page_lifecycle.ts createServerCheck): returns
  // `false` at once before signed-in realtime sync starts or once sync stops
  let serverCheck: { check: () => Promise<boolean>; stop: () => void } | null = null
  if (isClient) window['_server_check'] = () => (serverCheck ? serverCheck.check() : Promise.resolve(false))
  async function probeLiveness(hiddenMs: number, sharedRead?: Promise<unknown>): Promise<ProbeOutcome | 'stale'> {
    if (!instanceId) return 'error' // before sign-in there is no record to read (and no stream to lose)
    if (!sharedRead) {
      wakeTrial?.cancel()
      noteWake(t => t.onCancel('can'))
      wakeNudge.cancel() // standalone probe takes over: drop any older nudge before starting a new check
    }
    const attempt = resumeSchedule.begin() // a fresh attempt with a fresh deadline (never joining an older one)
    const started = Date.now()
    const deadline = Number(window['_probe_timeout_ms']) || RESUME_PROBE_TIMEOUT_MS
    let timer
    // unwrapped: the probe's own read (shared with the wake nudge when both run); fresh random id
    // under items per call so repeated probes do not reuse a cached target with an old sequence number
    const read = sharedRead ?? rawGetDocFromServer(doc(collection(getFirestore(firebase), 'items')))
    if (!sharedRead) syncSign.onWakeStart(read)
    const outcome: ProbeOutcome = await Promise.race([
      read.then(
        () => 'ok' as const,
        () => 'error' as const
      ),
      new Promise<ProbeOutcome>(resolve => (timer = setTimeout(() => resolve('timeout'), deadline))),
    ])
    clearTimeout(timer)
    const ms = Date.now() - started
    if (!resumeSchedule.settled(attempt)) return 'stale' // the page hid or went offline meanwhile: nothing follows
    instance.probe = { time: started, hidden_ms: hiddenMs, ms, outcome }
    const action = resumeAction({ outcome, unsaved: hasUnsavedOrPendingDeletes() })
    if (action == 'none') {
      if (outcome != 'ok') console.warn(`resume probe: ${outcome} after ${ms} ms (hidden ${hiddenMs} ms); left to the client's own reconnection`)
      updateInstance() // the probe's facts published now, not at the heartbeat's next minute
      return outcome
    }
    if (recoveryPrompt) return outcome
    console.warn(`resume probe: no answer in ${ms} ms (hidden ${hiddenMs} ms): reloading to resume sync`)
    if (action == 'prompt') faultNotes.note('dlg:probe')
    recover(
      action,
      () => sessionStorage.setItem(PROBE_RELOAD_KEY, JSON.stringify({ time: Date.now(), hidden_ms: hiddenMs, ms })),
      `MindPage could not reach the server after returning to the foreground, so changes made ` +
        `elsewhere may no longer arrive and edits may no longer be saved from this page. ` +
        `Copy any unsaved edits, then reload.`
    )
    return outcome
  }
  // the reload a restore made says so in this load's init log (console.debug: on a phone, readable
  // only through a tethered Web Inspector) and leaves its stamp on window._restored_reload_at
  // (readable from any console, or an item), since the restore itself leaves no trace
  const faultNotes = createFaultNotes(
    isClient ? () => sessionStorage : undefined,
    Date.now,
    isClient && document.visibilityState == 'hidden'
  )
  let priorFaults: string | null = null
  let passiveReloadFocus: PassiveReloadRecord | null = null
  let reloaded = null // the recovery reload that produced this page, for its instance record (see updateInstance)
  if (isClient) {
    let restored: string | null = null
    let probed: string | null = null
    try {
      restored = sessionStorage.getItem(RESTORED_RELOAD_KEY)
      if (restored) sessionStorage.removeItem(RESTORED_RELOAD_KEY)
      probed = sessionStorage.getItem(PROBE_RELOAD_KEY)
      if (probed) sessionStorage.removeItem(PROBE_RELOAD_KEY)
      if (isIOS() || isAndroid()) {
        const passiveRaw = sessionStorage.getItem(PASSIVE_RELOAD_FOCUS_KEY)
        if (passiveRaw) sessionStorage.removeItem(PASSIVE_RELOAD_FOCUS_KEY)
        passiveReloadFocus = parsePassiveReload(passiveRaw)
      }
      priorFaults = formatFaultNotes(faultNotes.take(), Date.now())
    } catch {} // storage access can throw (Safari's "Block All Cookies"); the diagnostic never gates the load
    if (restored) {
      window['_restored_reload_at'] = Number(restored)
      reloaded = { reason: 'restore', time: Number(restored) }
      init_log('reloaded after a page-cache restore (the restored page had lost its local data store at pagehide)')
    }
    if (probed) {
      let facts: any = {}
      try {
        facts = JSON.parse(probed)
      } catch {}
      window['_probe_reload_at'] = Number(facts.time) || Date.now()
      reloaded = { reason: 'probe', time: Number(facts.time) || Date.now(), hidden_ms: facts.hidden_ms ?? null, ms: facts.ms ?? null }
      init_log(
        `reloaded after a resume probe got no answer (the page had been hidden ${Math.round((facts.hidden_ms ?? 0) / 1000)} s; nothing in ${facts.ms ?? '?'} ms)`
      )
    }
  }

  let itemMeta: Record<string, ItemMeta> = Object.create(null)
  function setItemMeta(value: unknown): boolean | undefined {
    const next = parseItemMeta(value)
    if (!next) return undefined
    if (itemMetaEqual(itemMeta, next)) return false
    let bandChanged = false
    for (const item of items) {
      const m = next[item.id] ?? null
      if (!fixed && !item.timeString && !!item.meta !== !!m) bandChanged = true
      item.meta = m
    }
    itemMeta = next
    if (bandChanged) updateItemLayout()
    return true
  }
  let lastChange: LastChangeView | null = null
  // (the signed-in user's own copies alone: on a shared page the rules would also answer for
  // copies of the sharer's shared items, and showing a visitor an item's earlier text is a
  // decision that was not made here)
  function lastChangeLabelFor(it: any) {
    const text = it?.labelText || it?.label || ''
    if (!text) return null
    const lc = (it.label || text).toLowerCase()
    const selected = it.matchingTerms?.includes(lc)
      ? ('primary' as const)
      : it.matchingTermsSecondary?.includes(lc)
        ? ('secondary' as const)
        : null
    return { text, unique: !!it.labelUnique, selected }
  }

  const lastChangeController = createLastChangeController({
    canShow: () => !fixed && !anonymous && !!user?.uid && !(typeof window !== 'undefined' && (window as any)._notification_account_left),
    resolveItem: id => {
      const it = items[indexFromId.get(tempIdFromSavedId.get(id) ?? id)]
      return it ? { id: it.id, savedId: it.savedId, text: it.text, label: lastChangeLabelFor(it) } : null
    },
    findPrevious: async (savedId, currentText, cancelled, options) => {
      const historyUser = fixed || anonymous ? null : user?.uid
      if (!historyUser) return { cancelled: true }
      const histCol = collection(getFirestore(firebase), 'history')
      const base = [where('user', '==', historyUser), where('item', '==', savedId)]
      const read = async (...extra: any[]) =>
        (await getDocsFromServer(query(histCol, ...base, ...extra))).docs.map((d: any) => {
          const data = d.data()
          return { doc: d, time: data.time, saved_at: data.saved_at, data }
        })
      return findPreviousCopy(currentText, {
        cancelled,
        speculativeLegacy: !options?.background,
        readStampedPage: (pageSize, after) =>
          read(orderBy('saved_at', 'desc'), ...(after ? [startAfter(after)] : []), limit(pageSize)),
        readLegacy: limitCount => read(orderBy('time', 'desc'), limit(limitCount)),
        decryptText: async entry => {
          const copyObj = { ...(entry as any).data }
          await decryptItem(copyObj)
          return typeof copyObj.text === 'string' ? copyObj.text : null
        },
        onStampedError: e => console.debug('last change stamped query failed, falling back to time order:', e),
      })
    },
    onChange: next => {
      lastChange = next
    },
    isHidden: () => typeof document !== 'undefined' && document.hidden,
    locale: () => (typeof navigator !== 'undefined' ? navigator.language : undefined),
    onError: e => console.error('last change error:', e),
  })

  // Opt-in editor caret (/_caret on | auto | off): route-local store shared via context,
  // scoped to the owner's signed-in personal notebook; choice remembered in one localStorage key.
  const OWN_CARET_KEY = 'mindpage_own_caret'
  const ownCaret = writable<{ mode: 'off' | 'on' | 'auto'; zoom: number }>({ mode: 'off', zoom: 1 })
  let ownCaretLeft = false
  setContext('ownCaret', ownCaret)
  const setOwnCaret = (mode: 'off' | 'on' | 'auto') =>
    ownCaret.update(s => (s.mode === mode ? s : { ...s, mode }))
  const canUseOwnCaret = () =>
    !ownCaretLeft && !fixed && !isSharedOrigin(hostname) && !hasScrollerUrlVeto(location.hostname, location.search) &&
    signedin && !anonymous && user?.uid === PUBLISHER_UID &&
    !(typeof window !== 'undefined' && (window as unknown as RelayWindowLike)._notification_account_left)
  const readOwnCaret = (): 'on' | 'auto' | null => {
    try {
      const saved = localStorage.getItem(OWN_CARET_KEY)
      return saved === 'on' || saved === 'auto' ? saved : null
    } catch { return null }
  }
  const removeOwnCaret = () => {
    try { localStorage.removeItem(OWN_CARET_KEY) }
    catch { console.warn('own caret: could not remove saved mode') }
  }
  const saveOwnCaret = (mode: 'off' | 'on' | 'auto') => {
    if (mode === 'off') return removeOwnCaret()
    try { localStorage.setItem(OWN_CARET_KEY, mode) }
    catch { console.warn('own caret: could not save mode') }
  }

  function resetUser(clearCachedUser = true) {
    clearDeleteHolds()
    wakeTrial?.clear()
    setOwnCaret('off')
    lastChangeController.reset()
    user = null
    // NOTE: we do not modify secret since resetUser() is used for initialization in onAuthStateChanged
    if (clearCachedUser) localStorage.removeItem('mindpage_user')
    try { window.sessionStorage.removeItem(SIGNIN_PENDING_KEY) } catch {}
    clearSessionMarker()
  }

  let signingOut = false
  let signedOut = false // set once explicit signOut() clears local state
  // clears firestore's local cache (see client.ts); this terminates firestore, so caller must reload
  // resolves to false (after logging) if clearing failed or was blocked by other open tabs of this
  // origin, which hold the database open: clearIndexedDbPersistence then rejects w/ failed-precondition
  // or leaves the deletion pending, hence the timeout
  let clearingFirestoreCache = false // suppresses shutdown prompt (see firebase.onLog) in this tab
  async function clearFirestoreCache(timeout = 5000) {
    clearDeleteHolds()
    wakeTrial?.cancel()
    clearingFirestoreCache = true
    try {
      const db = getFirestore(firebase)
      await terminate(db)
      await Promise.race([
        clearIndexedDbPersistence(db),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out')), timeout)),
      ])
      console.debug('cleared firestore cache')
      return true
    } catch (e) {
      const reason = e.code == 'failed-precondition' ? 'blocked by other open tabs' : e.message ?? e
      console.warn(`could not clear firestore cache (${reason})`)
      return false
    }
  }
  // (`wanted`: whether the clear is still due when its deferred post comes, see clearNotificationRelay)
  function clearRelay(wanted: () => boolean) {
    return clearNotificationRelay(typeof navigator !== 'undefined' ? navigator.serviceWorker : null, undefined, wanted)
  }
  function signOut() {
    if (useNativeShellUi && (signingOut || nativeSignIn?.phase === 'submitted' || nativeNeedsReload)) return
    if (useNativeShellUi) cancelWaitingNativeSignIn()
    if (window.sessionStorage.getItem('mindpage_signin_pending')) console.warn('signing out while signin pending ...')
    signingOut = true
    wakeTrial?.clear()
    shiftHost?.active?.onAccountChange()
    pushController.onSignOut()
    if (useNativeShellUi) { dropUnsavedNotice(); modal?.close() }

    // blur active element as caret can show through loading div
    // (can require dispatch on chrome if triggered from active element)
    setTimeout(() => (document.activeElement as HTMLElement).blur())

    // ALL key state — the in-memory v0 secret, the v1 session, both persisted stores, and any
    // in-flight derivation (review 85 §2.5) — SYNCHRONOUSLY, before firebase signOut, so the
    // clearing happens even if the network sign-out fails
    clearAllKeyState('sign-out')
    itemMarks.set(null)
    setItemMeta(null)
    // mark this document left, remove the origin-shared notification account record, and ask the
    // service worker to close outgoing notifications and drop stored clicks (ordinary same-account
    // reloads keep all three)
    markNotificationAccountLeft(window as unknown as RelayWindowLike)
    clearNotificationRelayAccount(localStorage)
    const clearedRelay = clearRelay(() => notificationRelayAccountIs(localStorage, null))
    if (getAuth(firebase).currentUser?.uid === PUBLISHER_UID) removeOwnCaret()
    // and every remembered foreign-code consent, plus the principal marker: an ANONYMOUS visit
    // is not gated, so owner code running there could otherwise write a consent key for the uid
    // that just signed out and have it honored when that account signs back in
    resetUser()
    signedOut = true
    getAuth(firebase)
      .signOut()
      .then(async () => {
        console.debug('signed out')
        // also clear local firestore cache, best-effort since other open tabs can block it; note cached
        // items are encrypted (see encryptItem) and secret was removed above, so this is only hygiene
        await Promise.all([clearFirestoreCache(3000), useNativeShellUi ? Promise.resolve(clearedRelay).catch(() => {}) : clearedRelay])
        if (useNativeShellUi) enterNativeReload()
        else reloadPage()
      })
      .catch(e => {
        // the local state above is already cleared (deliberately before the network call: a
        // failed sign-out still leaves this device clean), but signingOut must not stay set —
        // it gates the auth callbacks and would otherwise wedge the page until reload
        console.error(e)
        signingOut = false
        _modal(`MindPage could not complete the sign-out.`, {
          confirm: 'Try Again',
          background: 'confirm',
          onConfirm: signOut,
        })
      })
  }

  let askingSignOut = false
  const hasVoluntarySignOutWork = () =>
    (processed && items.some(unsaved)) ||
    deleteHolds.hasUnsettled() ||
    reloadHolds.size > 0 ||
    hasOwedHiddenState()
  const canVoluntarySignOut = () =>
    signedin &&
    !!user &&
    !signingOut &&
    !signedOut &&
    !isNativeGuarded() &&
    !(typeof window !== 'undefined' && (window as unknown as RelayWindowLike)._notification_account_left)
  // Voluntary sign-out wrapper for the signed-in picture and /_signout: clean calls stay
  // synchronous; unsaved/unsettled work asks once before teardown, guards both sides of the
  // human wait, and leaves signOut() (including its Try Again callback) unchanged.
  function requestSignOut() {
    if (askingSignOut || !canVoluntarySignOut()) return
    if (!hasVoluntarySignOutWork()) {
      signOut()
      return
    }
    const uid = user?.uid ?? null
    askingSignOut = true
    void askDiscardOnSignOut('Stay Signed In').then(
      confirmed => {
        askingSignOut = false
        if (!confirmed || !canVoluntarySignOut() || (user?.uid ?? null) !== uid) return
        voluntarySignOutConfirmed = true
        dropUnsavedNotice()
        signOut()
      },
      () => {
        askingSignOut = false
      }
    )
  }

  let idsFromLabel = new Map<string, string[]>()

  // documents whose remote change was DEFERRED because local intent for them was in flight (see
  // the snapshot handler): applying a remote change under an unsettled local write rolls the
  // item back, and the queued save then persists the rollback. the acknowledgement of our own
  // write is metadata-only, so a skipped change is never redelivered — the document must be
  // RECONCILED once every local intent settles
  // document id -> the GENERATION at which its latest remote change was deferred. a bare set
  // could not tell an in-flight reconcile's read apart from a newer deferral that arrived while
  // that read was pending: the older response then cleared the newer marker and the newer change
  // was lost. the marker also survives a failed read, so a transient failure retries instead of
  // forgetting the change permanently
  const fixedDeferrals = createFixedHoldDeferrals()
  const deferredRemoteChanges = fixedDeferrals.deferrals
  const fixedRemovalHolds = fixedDeferrals.holds
  let applyRemoteChangeRef = null // set by the items listener (applyRemoteChange is closure-scoped)

  // true while anything local is still going to write this item: an in-flight write, a queued
  // save task, or a save in progress. replaying under any of these loses the later intent —
  // a queued task builds its payload from live item state, so it would persist the replay
  const hasLocalIntent = item => !!(item.unackedWrites?.length || item.saveTask || item.saving)

  // reconciles a deferred document against the SERVER once local intent settles. payload order
  // cannot decide this: item.time is semantic (attribute-only and keep_time saves preserve it,
  // clocks differ across devices), so neither "ours is newer" nor "theirs is newer" is sound.
  // one server read per actually-conflicted document settles what the server really holds
  // SCHEDULED WHERE LOCAL INTENT IS CLEARED, never by polling for it: every producer of intent
  // (`saveTask`, `saving`, `unackedWrites`) is cleared in exactly two places — the outer finally
  // of saveItem's task and the create path's own clearing hook — and both call this afterwards.
  // an earlier version instead retried every 500ms until intent went away, which shared its
  // counter with the I/O retries below and gave up on a document that was merely being edited
  const reconcileScheduled = new Set()
  function scheduleReconcile(item) {
    const id = item?.savedId
    if (!id || reconcileScheduled.has(id)) return
    reconcileScheduled.add(id)
    // `tries` belongs to a DEFERRAL GENERATION, not to this timer loop. a newer deferral arriving
    // during the 2s delay is deduplicated against reconcileScheduled (this id is already in it), so
    // without the generation the old timer would hand the NEW conflict the old, possibly exhausted,
    // count and it would get a single attempt
    const attempt = async (tries = 0, triesGeneration = undefined) => {
      const index = indexFromId.get(tempIdFromSavedId.get(id) ?? id)
      const current = index === undefined ? null : items[index]
      if (!current || !deferredRemoteChanges.has(id)) {
        reconcileScheduled.delete(id)
        return
      }
      if (hasLocalIntent(current)) {
        // more local intent arrived after this was scheduled; whatever clears IT reschedules
        reconcileScheduled.delete(id)
        return
      }
      const generation = deferredRemoteChanges.get(id)
      if (generation !== triesGeneration) tries = 0 // a different deferral: fresh budget
      reconcileScheduled.delete(id)
      const settled = await reconcileDeferredRemoteChange(current, generation)
      // a FAILED read/decrypt leaves the marker in place: retry (bounded) rather than drop the
      // change, since nothing else will redeliver it
      if (!settled && deferredRemoteChanges.get(id) === generation && tries < 5) {
        reconcileScheduled.add(id)
        setTimeout(() => {
          reconcileScheduled.delete(id)
          void attempt(tries + 1, generation)
        }, 2000)
      }
    }
    setTimeout(() => void attempt(), 0)
  }

  // the decision itself lives in src/reconcile.ts, table-tested there; this binds it to the
  // component's state. the scheduling loop above is timer plumbing over it
  const reconcileDeferredRemoteChange = (item, generation) =>
    reconcileDeferred(
      {
        readFromServer: async id => {
          const snapshot = await getDocFromServer(doc(getFirestore(firebase), 'items', id))
          return { exists: snapshot.exists(), data: snapshot.exists() ? snapshot.data() : undefined }
        },
        decryptItem,
        // through applyRestoringWitness: a partial application that copied saved* and then threw
        // would otherwise make the RETRY's equality check settle without replaying the failure
        applyRemote: (type, id, savedItem, seenHold) =>
          applyRestoringWitness(
            () => applyRemoteChangeRef?.({ type }, { id, metadata: { hasPendingWrites: false } }, savedItem, seenHold),
            item
          ),
        hasLocalIntent,
        deferredGeneration: id => deferredRemoteChanges.get(id),
        clearDeferral: id => deferredRemoteChanges.delete(id),
        matchesQuery: fixed ? savedItem => !!savedItem.attr?.shared?.keys?.includes(shared_key) : undefined,
        currentHold: fixed ? id => fixedRemovalHolds.get(id) : undefined,
        holdRemoval: fixed
          ? (current: any, savedItem, seenHold, matchesSaved) => {
              const { held, changed } = fixedDeferrals.holdRemoval(shared_key, current, savedItem, seenHold, matchesSaved)
              if (changed) items = items
              return held
            }
          : undefined,
        releaseHold: fixed
          ? (id, seenHold) => {
              const local = items[indexFromId.get(tempIdFromSavedId.get(id) ?? id) ?? -1]
              if (local) invalidateFixedWithdrawal(local)
              releaseFixedRemovalHold(id, seenHold)
            }
          : undefined,
      },
      item,
      generation
    )

  let fixedWithdrawalSeq = 0
  const hasFixedRemovalHold = item => !!(fixed && item?.savedId && fixedRemovalHolds.has(item.savedId))
  function recordFixedRemovalReceipt(id: string) {
    const local = items[indexFromId.get(tempIdFromSavedId.get(id) ?? id) ?? -1]
    if (fixedDeferrals.recordRemovalReceipt(id, local) && local) items = items
  }
  function releaseFixedRemovalHold(id: string | null | undefined, seenSeq: number | undefined) {
    if (fixedDeferrals.releaseHold(id, seenSeq)) items = items
  }

  // chat.js's is_chat_item: the item's ordered closure begins with the unique #chat item's closure
  // and #chat itself (the install seam classifies a local tag parent candidate by it)
  function isChatItem(item) {
    const ids = idsFromLabel.get('#chat')
    if (ids?.length != 1) return false
    const chat = __item(ids[0])
    const prefix = [...chat.deps, chat.id]
    return item.deps.length >= prefix.length && prefix.every((id, i) => item.deps[i] == id)
  }

  // the label tree's facts of every item (src/lineage.ts, the design in the vault's
  // notes/design/mind_page_parent_tag.md): the tag parent (a hidden tag naming a chat item under
  // the item's own root: the item's place in the tree without the nested label), the ancestry
  // (the textual levels with such overrides spliced in), the adoption (#_autodep carried by a
  // unique item among the ancestors), the first dependency and the ordered closure, derived from
  // ALL items' facts at once (about 45 ms for two thousand items) at init and whenever an item's
  // label, hidden tags or carrier tag change, an item appears or one is deleted (its facts are
  // cleared first); each item keeps the key of the facts it was derived from, so a change that
  // leaves them alone (a text edit) derives nothing
  let lineage: Lineage = null
  function lineageKey(item) {
    return [
      item.label ?? '',
      item.labelText ?? '',
      (item.tagsHiddenAlt ?? []).join(' '),
      (item.tagsHidden ?? []).join(' '),
      !!item.tagsRaw?.includes('#_autodep'),
    ].join('\n')
  }
  function deriveLineage() {
    lineage = new Lineage(
      items.map(item => ({
        id: item.id,
        label: item.label ?? '',
        tagsHidden: item.tagsHidden ?? [],
        tagsHiddenAlt: item.tagsHiddenAlt ?? [],
        carrier: !!item.tagsRaw?.includes('#_autodep'),
      }))
    )
    const byId = new Map(items.map(item => [item.id, item]))
    items.forEach(item => {
      const derived = lineage.get(item.id)
      const childIds = fixed ? [] : lineage.children(item.id)
      item.lineageKey = lineageKey(item)
      item.tagParent = derived.tagParent // an item id, or null
      item.ancestors = derived.ancestors // labels, nearest first
      item.autodep = derived.adopts
      item.parentId = derived.parent
      item.derivedDeps = derived.deps
      item.childLabels = childIds.map(id => byId.get(id)!.label)
      // each child by its cased tag at the tag's own boundary (labelTextOf): a label whose lowercase
      // is longer (`İ`) has a labelText that runs past its tag, a quirk of the app's reading that
      // the reading corpus pins and the vault's reader shares, and which here drew the letters
      // after such a label as a child of their own
      item.childrenString = childIds.map(id => labelTextOf(byId.get(id)!.labelText, byId.get(id)!.label)).join(' ')
    })
  }

  // the tree's levels above a label (lowercase): the unique item's ancestry, else the label's
  // own levels (a missing or duplicated label splices nothing of its own); the navigation's
  // descendant test, where a textual prefix test stood
  function labelLevels(label: string): string[] {
    if (!label) return []
    const ids = idsFromLabel.get(label)
    if (ids?.length == 1) return __item(ids[0]).ancestors ?? []
    return lineage?.ancestorsOfLabel(label) ?? []
  }
  // the parent's IMMEDIATE tree children named `<parent>/<integer>` (unique labels whose nearest
  // ancestor is the parent: a child moved deeper by a parent tag is not one, review 0 B2), in numeric order
  function integerChildLabels(parentLabel: string): string[] {
    return _labels((label, ids) => ids.length == 1 && integerSuffix(label, parentLabel) !== null && labelLevels(label)[0] == parentLabel).sort(
      compareIntegerChildren(parentLabel)
    )
  }
  // the labels with the parent's integer-named children first, in numeric order (1 before 10), the
  // others after them in the order given: the order Right/Left enumerate a parent's children (a
  // chat's turns and replies are its integer-named children)
  function integerChildrenFirst(labels: string[], parentLabel: string): string[] {
    const numbered = labels.filter(label => integerSuffix(label, parentLabel) !== null)
    numbered.sort(compareIntegerChildren(parentLabel))
    return numbered.concat(labels.filter(label => integerSuffix(label, parentLabel) === null))
  }
  // the tree's parent label of a label (lowercase): the unique item's tag parent when it has one,
  // else the textual parent (the label itself for a root)
  function parentLabelOf(label: string): string {
    const ids = idsFromLabel.get(label)
    const tagParent = ids?.length == 1 ? __item(ids[0]).tagParent : null
    return tagParent ? __item(tagParent).label : label.replace(/\/[^\/]*$/, '')
  }
  // the labels of the items whose tag parent the label's unique item is, in label order: the tree's
  // children beyond the nested ones
  // THE SHOWN ITEM ABOVE A NAME NO ITEM CARRIES THAT LISTS IT, for the arrows (the code review of
  // 2026-11-28): among the name's levels in the tree, the items whose label is theirs alone, that
  // stand in a shown column and hold a walkable mark of that name; the most recently touched one
  // where several do (by recency, as for a target that exists: it need not be the list the reader
  // just left, since the arrows keep an item's time). The box can name such a tag (a missing tag
  // takes a click, and Down walks onto one), and its parent by name need not exist either: `#p`
  // listing `#/absent/leaf` puts the box on `#p/absent/leaf`, where the parent by name, `#p/absent`,
  // is no item. The item that shows the tag is then the context: Right and Left go round ITS tags,
  // and Up returns to it.
  // - A LEVEL THAT TWO ITEMS CARRY IS NO CONTEXT, as for a target that exists (the route keeps
  //   contexts to unique labels): Up would land on the ambiguous name, and Right would walk one
  //   copy's list.
  // - An item elsewhere that only mentions the name is none either: it is not above it.
  // - Each candidate's OWN container is read (an item's text can hold a `.container` of its own
  //   around a list), and the mark is found by its name, not by its selected class: the page marks
  //   the tag selected a moment after the box names it, and a key can come before that.
  function listingContainer(label: string): Element | null {
    const named = (mark: Element) => ((mark as HTMLElement).title ?? '').toLowerCase() == label && isMarkWalkable(mark)
    const listers = labelLevels(label)
      .filter(level => idsFromLabel.get(level)?.length == 1)
      .map(level => _item(level))
      .filter(above => {
        const container = above.elem?.querySelector('.container')
        return !!container?.closest('.column:not(.hidden)') && Array.from(container.querySelectorAll('mark:not(.hidden,.label,.repeated,.deps-and-dependents *)')).some(named)
      })
    return _.maxBy(listers, above => item(above.id).time)?.elem.querySelector('.container') ?? null
  }

  function tagChildLabels(label: string): string[] {
    const ids = idsFromLabel.get(label)
    if (ids?.length != 1) return []
    return items
      .filter(other => other.tagParent == ids[0])
      .map(other => other.label)
      .sort()
  }

  // the exact hidden tags of an item's closure (the item first) that resolve to no unique item
  // and are not special tags, in the closure walk's order: what an eval refuses to run with
  function missingDeps(item) {
    const missing = []
    const visited = new Set<string>()
    const walk = walked => {
      if (visited.has(walked.id)) return
      visited.add(walked.id)
      if (walked.parentId) walk(__item(walked.parentId))
      walked.tagsHiddenAlt.forEach(tag => {
        const ids = idsFromLabel.get(tag)
        if (ids?.length == 1) walk(__item(ids[0]))
        else if (!isSpecialTag(tag) && walked.tagsHidden.includes(tag)) missing.push(tag)
      })
    }
    walk(item)
    return missing
  }

  function itemDepsString(item) {
    return item.deps
      .map(id => {
        const dep = __item(id)
        return dep.name + (dep.deepasync ? '(async)' : '')
      })
      .join(' ')
  }

  function itemStyleDepsString(item) {
    return item.deps
      .map(id => {
        const dep = __item(id)
        if (dep.style) return 'dep_' + dep.name.replace(/\W/g, '_').replace(/^_/, '') // replace initial _ due to #
      })
      .filter(t => t)
      .join(' ')
  }

  function itemDependentsString(item) {
    return item.dependents
      .map(id => {
        const dep = __item(id)
        const visible = item.labelUnique && dep.tagsVisible.includes(item.label)
        return dep.name + (visible ? '(visible)' : '')
      })
      .join(' ')
  }

  function resolveTag(label, tag) {
    // shared with the inert renderer's marks (src/inert.ts), so a body's `#/x`, `#//x` and `#///x`
    // resolve to the tags the item carries
    return resolveRelativeTag(label, tag)
  }

  // the item's tags no other item carries, split by THE PLACE OF THE TOKEN (not by who wrote it:
  // plain text that an agent writes as an item is visible text). A visible tag that only a reply's
  // child marks name (the relative tokens of an inert section; item.tagsInertOnly, resolved)
  // is DANGLING, which only renders the faded dead mark (inert_markdown.ts): the owner, 2026-10-03 and
  // 10-04, after a chat child whose reply carried `#//why_each_row`, a sibling no item has, drew an error
  // on an item they had not written and kept surfacing at the top of the list. A visible tag that the
  // item's OWN text names, by an absolute token or a relative one (`#/x`, `#//x`, `#///x`), is MISSING:
  // the red mark, the error border, the ranking's and the show-more cut's prominence, and a click that
  // targets it so that Shift+Enter makes the item (the owner, 2026-11-28: until then a relative token of
  // theirs was dangling too, by its form alone, and took no click). A hidden tag is a dependency and is
  // missing when not a unique label; a "special" tag toggles a feature and is neither. tagCounts include
  // prefix tags, deduplicated at item level
  function updateMissingTags(item) {
    const missing = t => t != item.label && !isSpecialTag(t) && (tagCounts.get(t) || 0) <= 1
    const inertOnly = new Set<string>(item.tagsInertOnly ?? [])
    const visible = item.tagsVisible as string[]
    item.danglingTags = visible.filter(t => inertOnly.has(t) && missing(t))
    // EACH MISSING NAME ONCE, since the ranking counts missingTags. tagsVisible can hold one twice
    // (the owner's `#/x` and a reply's `#/x` are deduplicated by their spellings before the
    // owner's is resolved), which doubled the weight of a missing tag that a reply repeated; and
    // a name can be in both parts, shown in the text and carried as a hidden dependency (`#/x`
    // beside `#_/x`, as the `#util` item's `core`). the hidden part keeps its own test: a
    // dependency is missing where no item, or more than one, has that label. (danglingTags is
    // read as a set, and counts for nothing: it is left as it comes)
    item.missingTags = _.uniq(
      visible
        .filter(t => !inertOnly.has(t) && missing(t))
        .concat(item.tagsHidden.filter(t => t != item.label && !isSpecialTag(t) && idsFromLabel.get(t)?.length != 1))
    )
  }

  function resolveTags(label, tags) {
    return tags.map(tag => resolveTag(label, tag)).filter(t => t) // drop unresolved tags
  }

  // close the runtime dependency graph at install time: an autodep item's label-prefix parent is
  // a runtime dependency (see itemDeps) but need not appear in the text tags, so both install-time
  // dependency loops must resolve it from local state or the source repo — AFTER ordinary text
  // dependencies settle, since those can make a shorter autodep ancestor local
  async function installTimeAutodepParent(github, { owner, repo, branch, path }, label, text) {
    // github can mask a private repo or bad/revoked credentials as 404, so a prefix 404 counts as
    // absence only once a probe of the known source path succeeds on the same client/owner/repo/ref
    // (probed lazily, at most once); a failing probe aborts the install/preview instead
    let sourceProbe
    return autodepParent(
      {
        local: tag => {
          const ids = idsFromLabel.get(tag)
          if (!ids?.length) return null
          if (ids.length > 1) return 'ambiguous'
          const local = __item(ids[0])
          return { autodep: !!(local.autodepRoot || local.autodep), chat: isChatItem(local) } // carries or adopts; a chat item
        },
        fetchRawTags: async tag => {
          let data
          try {
            ;({ data } = await github.repos.getContent({ owner, repo, ref: branch, path: tag.slice(1) + '.md' }))
          } catch (e) {
            // the app's fetch wrapper (see window.fetch below) throws on ANY http error, so
            // octokit never sees the response and rewraps as status-500 RequestError with the
            // wrapper's error as cause — the true status survives at e.cause.resp.status
            const status = e?.cause?.resp?.status ?? e?.status
            if (status != 404) throw e // fail closed: never classify a failure as "file absent"
            await (sourceProbe ??= github.repos.getContent({ owner, repo, ref: branch, path }))
            return null // authenticated absence: the source path is reachable, this prefix is not
          }
          return parseTags(decode_base64(data.content).toLowerCase()).raw
        },
      },
      label,
      parseTags(text.toLowerCase()).raw
    )
  }

  // callback triggered by (successful) macro expansion during rendering
  function onMacrosExpanded(index: number, expanded: any) {
    const item = items[index]
    item.expanded = expanded
    itemExpansionChanged(item)
  }

  let expansionRerankTimer: ReturnType<typeof setTimeout> | null = null
  onDestroy(() => {
    if (isClient) {
      window.removeEventListener(NATIVE_PUSH_EVENT, onNativePushChange)
      window.removeEventListener(NATIVE_PUSH_TAP_EVENT, onNativePushTap)
      window.removeEventListener(NATIVE_PUSH_BADGE_EVENT, onNativePushBadge)
      delete window['_push_badge']
    }
    wakeTrial?.clear()
    pushController.onPageDeparture()
    shiftHost?.active?.destroy()
    syncSign.destroy()
    syncInSyncUnsub?.()
    syncInSyncUnsub = null
    if (expansionRerankTimer != null) {
      clearTimeout(expansionRerankTimer)
      expansionRerankTimer = null
    }
  })
  function itemExpansionChanged(item) {
    if (item.expanded.item) throw new Error('unexpected expanded item state') // sanity check
    if (item.expanded.count == 0) return // no macro expansions, so no need for expanded.item

    // precompute macro-expanded item state used for search in onEditorChange and store in item.expanded.item
    // we reuse itemTextChanged (w/ update_deps:false) to switch temporarily to expanded text and back
    // this is simpler, ensures consistency, and is also easy to extend to other item state in future
    // capture the RAW scan's marker -> decoded-value pairs first (review 188 §2.1):
    // expanded.text is marker-domain, so the temporary rescan below finds no raw inert
    // candidates and would otherwise lose decoded-body search for macro-bearing items
    const rawInertValues: [string, string][] = item.vaultScan.candidates
      .filter(c => typeof c.value == 'string')
      .map(c => [c.marker, c.value as string])
    item.inertBodies = new Map(rawInertValues) // the child tags of the expanded pass (see itemTextChanged)
    try {
      itemTextChanged(item.index, item.expanded.text, false /* update_deps */)
    } finally {
      delete item.inertBodies
    }
    item.expanded.item = _.pick(item, [
      // these names should match destructured item state in onEditorChange
      'tagsVisibleExpanded',
      'tagsVisible',
      'label',
      'labelPrefixes',
      'header',
      'tagsHidden',
      'labelUnique',
      'tagsAlt',
      'lctext',
      'lcsearch',
      'tagsExpanded',
      'missingTags',
      'danglingTags',
      'tagsInertOnly',
      'text',
    ])
    // derive expanded search text from the expanded scan's CASE-PRESERVING grammar
    // text plus BOTH maps -- the original raw markers that survive expansion and any
    // macro-produced regions the temporary scan claimed (reviews 188 §2.1, 189 §2.1);
    // values stay matcher-only and never re-enter the grammar
    item.expanded.item.lcsearch = inertSearchText(
      item.vaultScan.grammarText, // the temporary EXPANDED scan at this point
      new Map([
        ...rawInertValues,
        ...item.vaultScan.candidates
          .filter(c => typeof c.value == 'string')
          .map(c => [c.marker, c.value as string] as [string, string]),
      ])
    )
    // note this call may use item.expanded.item.* to update certain global state, e.g. tagCounts
    itemTextChanged(item.index, item.text, false /* update_deps */)

    // if there is a query, trigger rerank/rehighlight 1s after the first expansion (not a debounce:
    // later expansions share this deadline), waiting while the reader types or the page moves
    if (editorText.trim() && expansionRerankTimer == null) {
      const tryExpansionRerank = () => {
        if (
          Date.now() - lastEditTime < 500 ||
          Date.now() - lastScrollTime < 500 ||
          Date.now() - lastReaderScrollTime < 500
        ) {
          expansionRerankTimer = setTimeout(tryExpansionRerank, 250)
          return
        }
        expansionRerankTimer = null
        if (!editorText.trim() || editorChangePending) return
        lastEditorChangeTime = 0 // disable debounce even if MindBox is focused
        onEditorChange(editorText)
      }
      expansionRerankTimer = setTimeout(tryExpansionRerank, 1000)
    }
  }

  // Apply and clear pending departed sharing keys once, independently on staged attr.shared
  // and live shared, preserving unrelated keys/attributes, null-attr no-ops, and server-confirm
  // holds on live additions.
  let shareLostSeq = 0
  function consumeShareRemovals(item, fromTextChange = false): number {
    const keys = item.pendingShareRemovals
    if (!keys?.size) return 0
    delete item.pendingShareRemovals
    const hadShared = !!(item.attr?.shared || item.shared)
    if (item.attr?.shared) {
      const res = pruneShareKeys(item.attr.shared, keys)
      if (res.changed) item.attr.shared = res.shared
    }
    if (item.shared) {
      const res = pruneShareKeys(item.shared, keys)
      if (res.changed) item.shared = res.shared
    }
    let lostToken = 0
    if (hadShared && !item.attr?.shared && !item.shared) {
      lostToken = ++shareLostSeq
      item.shareLostToken = lostToken
      if (!fromTextChange) {
        setTimeout(() => {
          if (_exists(item.id) && shouldClearShareLostToken(item.shareLostToken, lostToken)) {
            delete item.shareLostToken
          }
        })
      }
    }
    return lostToken
  }

  let tagCounts = new Map<string, number>()
  function itemTextChanged(
    index: number,
    text: string,
    update_deps = true,
    run_deps = true,
    keep_time = false,
    remote = false,
    save_intent = false
  ) {
    busyRecord.start(BUSY_STEPS.index)
    try {
      return _itemTextChanged(index, text, update_deps, run_deps, keep_time, remote, save_intent)
    } finally {
      busyRecord.end()
    }
  }
  function _itemTextChanged(
    index: number,
    text: string,
    update_deps = true,
    run_deps = true,
    keep_time = false,
    remote = false,
    save_intent = false
  ) {
    const item = items[index]

    if (text.includes('\u200B')) {
      console.warn(`itemTextChanged: removing ZWSPs in ${item.name}`)
      item.text = text = text.replaceAll('\u200B', '')
    }

    // console.debug("itemTextChanged", item.name);
    item.hash = hash(text) // identity stays on RAW text (design §2.3: editing,
    // persistence, raw identity/CAS and deep invalidation retain item.text)
    // ONE scan per text change (bridge design §2.2-2.3): every grammar consumer below
    // (search text, tags, labels, runnable/input detection -- and the read/render paths
    // via item.vaultScan) receives the GRAMMAR VIEW, in which inert-region candidate
    // ranges are collapsed to inert markers; the bridge's Python transcript classifier
    // alone decides trusted-result validity (TS association was removed at cutover)
    item.vaultScan = scanInert(text)
    item.lctext = item.vaultScan.grammarText.toLowerCase()
    // SEARCH text (owner bug 2026-08-31; reviews 188 §2.2 + 189 §2.1): the grammar
    // view is right for tags/labels/runnable (a route or tag inside a claimed region
    // must stay invisible), but the readable inert era means search should also match
    // DECODED canonical bodies at their visible positions. inertSearchText runs ONE
    // collision-safe pass over the CASE-PRESERVING grammar text (matching only; values
    // never re-enter the grammar).
    item.lcsearch = inertSearchText(
      item.vaultScan.grammarText,
      new Map(
        item.vaultScan.candidates
          .filter(c => typeof c.value == 'string')
          .map(c => [c.marker, c.value as string])
      )
    )
    item.runnable = item.lctext.match(inputBlockRegExp()) // note input type required
    // changes in mindpage can reset (but not set) previewable flag
    // only changes in local repo (detected in fetchPreview) can set previewable
    if (text == item.previewText) item.previewable = false

    const prevTags = item.tags
    const tags = parseTags(item.lctext)
    item.tags = tags.all
    item.tagsVisible = tags.visible
    item.tagsHidden = tags.hidden
    item.tagsRaw = tags.raw
    item.tagsAlt = _.uniq(_.flattenDeep(item.tags.concat(item.tags.map(altTags))))
    item.tagsHiddenAlt = _.uniq(_.flattenDeep(item.tagsHidden.concat(item.tagsHidden.map(altTags))))
    item.log = item.tagsRaw.includes('#_log') // can also be visible label #log, see below
    item.context = item.tagsRaw.includes('#_context')
    const prev_init = item.init // for possible warning below
    item.init = item.tagsRaw.includes('#_init')
    const prev_welcome = item.welcome // for possible warning below
    item.welcome = item.tagsRaw.includes('#_welcome')
    item.listen = item.tagsRaw.includes('#_listen')
    item.async = item.tagsRaw.includes('#_async')
    item.debug = item.tagsRaw.includes('#_debug')
    item.autorun = item.tagsRaw.includes('#_autorun')
    const prev_style = item.style
    item.style = item.tagsRaw.includes('#_style')
    const pintags = item.tagsRaw.filter(t => t.match(/^#_pin(?:\/|$)/))
    item.pinned = !fixed && pintags.length > 0
    item.pinTerm = pintags[0] || ''
    item.dotted = !fixed && pintags.findIndex(t => t.match(/^#_pin\/dot(?:\/|$)/)) >= 0
    item.dotTerm = pintags.filter(t => t.match(/^#_pin\/dot(?:\/|$)/))[0] || ''

    // if item stats with visible #tag, it is taken as a "label" for the item
    // (we allow some html tags/macros to precede the label tag for styling purposes)
    const prevLabel = item.label
    item.header = item.vaultScan.grammarText
      .match(/^(?:\s*<.*>\s*)*([^\n]*)/)
      .pop()
      .trim() // we trim but leave uppercase for labelText
    item.label = item.header.toLowerCase().startsWith(item.tagsVisible[0]) ? item.tagsVisible[0] : ''
    item.labelText = item.header.slice(0, item.label.length /* can be 0 */)
    // header is "minimal" if it is just the label (if any), hidden tags, and whitespace; a style
    // tag after the label (item-specific css, see Item.svelte's #item rewrite) has no box and
    // counts as nothing, unlike visible html, which would widen a floated header (the #chat
    // styles); [s] keeps the literal tag out of this file, like Item.svelte's rewrite
    item.headerMinimal = item.header
      .replace(/<[s]tyle>.*?<\/[s]tyle>/g, '')
      .trim()
      .split(/\s+/)
      .every(t => t == item.label || (t.startsWith('#_') && tagRegex.test(t)))
    item.labelUnique ??= false
    item.labelPrefixes ??= []
    // CHILD TAGS (vault design mind_chat_children 2.2): the `#/name` tokens of the canonical
    // inert bodies in a CHILD-TAG REGION (childTagRegions: the one placement rule the renderer
    // applies to the same text before it marks a frame) are VISIBLE body tags of a labeled item,
    // resolved against the label below like any `#/x` of the owner's text; the expanded pass
    // reads the raw scan's bodies and regions through item.inertBodies and item.childTagMarkers
    // (its text carries the raw markers), as the search text does (review 188 §2.1)
    const expandedPass = item.inertBodies !== undefined
    if (!expandedPass) item.childTagMarkers = childTagRegions(item.vaultScan)
    // the visible tokens as the owner wrote them, captured BEFORE an inert body's resolved child tags join
    // tagsVisible: a tag one of them names, relative or absolute, is kept out of item.tagsInertOnly below
    // (review 0 B1 of 2026-10-04: captured after the join, an absolute `#chat/gone` in the owner's text
    // was subtracted away by the reply's `#/gone`)
    const relativeTokens = item.tagsVisible.filter(t => t.startsWith('#/'))
    const absoluteTokens = item.tagsVisible.filter(t => !t.startsWith('#/'))
    let resolvedChildTags: string[] = [] // all relative by construction (see updateMissingTags)
    if (item.label) {
      const bodies = new Map<string, string>([
        ...((item.inertBodies as Map<string, string> | undefined) ?? []),
        ...item.vaultScan.candidates.filter(c => typeof c.value == 'string').map(c => [c.marker, c.value as string] as [string, string]),
      ])
      const childTags: string[] = []
      for (const marker of (item.childTagMarkers as Set<string> | undefined) ?? [])
        if (bodies.has(marker))
          for (const tag of inertChildTags(bodies.get(marker)!)) if (!childTags.includes(tag)) childTags.push(tag)
      // resolved here (a sibling `#//x` or a parent's sibling `#///x` resolves outside the label,
      // src/inert.ts resolveRelativeTag) and a resolved CONTROL tag refused: an inert body supplies
      // visible tags, never `#_autodep` or another hidden tag (review 15 B1: a root chat's
      // `#//_autodep` would have made it a carrier through tagsRaw); the renderer shows such a
      // token as text (inert_markdown.ts), so a mark is always a tag the item carries
      resolvedChildTags = resolveTags(item.label, childTags).filter(tag => !tag.startsWith('#_'))
      if (resolvedChildTags.length) {
        item.tags = _.uniq(item.tags.concat(resolvedChildTags))
        item.tagsVisible = _.uniq(item.tagsVisible.concat(resolvedChildTags))
        item.tagsRaw = _.uniq(item.tagsRaw.concat(resolvedChildTags))
        item.tagsAlt = _.uniq(item.tagsAlt.concat(resolvedChildTags))
      }
    }
    if (item.label) {
      // resolve tags relative to label
      item.tags = resolveTags(item.label, item.tags)
      item.tagsVisible = resolveTags(item.label, item.tagsVisible)
      item.tagsHidden = resolveTags(item.label, item.tagsHidden)
      item.tagsRaw = resolveTags(item.label, item.tagsRaw)
      item.tagsAlt = resolveTags(item.label, item.tagsAlt)
      item.tagsHiddenAlt = resolveTags(item.label, item.tagsHiddenAlt)
    }
    let lostToken = 0
    if (!readonly && update_deps && !remote && !expandedPass && text === item.text && prevTags) {
      const departed = departedShareKeys(prevTags, item.tags)
      if (item.pendingShareRemovals?.size) {
        const currentKeys = shareTagKeys(item.tags)
        for (const k of currentKeys) item.pendingShareRemovals.delete(k)
        if (item.pendingShareRemovals.size === 0) delete item.pendingShareRemovals
      }
      if (departed.length && (item.attr?.shared || item.shared)) {
        const pending = (item.pendingShareRemovals ??= new Set())
        for (const k of departed) pending.add(k)
      }
      if (save_intent && item.pendingShareRemovals?.size) {
        lostToken = consumeShareRemovals(item, true)
      }
    }
    // the visible tags that only an inert body's child tags name, resolved like the rest above: a token
    // of the owner's own text naming the same tag, absolute or relative, keeps it out (updateMissingTags)
    item.tagsInertOnly = _.difference(resolvedChildTags, absoluteTokens, item.label ? resolveTags(item.label, relativeTokens) : [])
    if (item.label != prevLabel) {
      item.labelUnique = false
      if (prevLabel) {
        const ids = _.pull(idsFromLabel.get(prevLabel), item.id)
        // console.debug('removed id for label', prevLabel, ids)
        if (ids.length == 1) {
          // the one item left of a label takes the label as its name; of the log label none
          // does (below: it is reserved for log items and never an item's name), so the last
          // log entry keeps its id name, and with it has nothing under it (subtreeDescendants)
          let other = __item(ids[0])
          other.labelUnique = prevLabel != '#log'
          other.name = other.labelUnique ? other.labelText : 'id:' + other.id
        } else if (ids.length == 0) {
          // delete to ensure all keys are used
          idsFromLabel.delete(prevLabel)
        }
      }
      if (item.label) {
        let ids = idsFromLabel.get(item.label)
        if (!ids) idsFromLabel.set(item.label, (ids = [item.id]))
        else ids.push(item.id)
        // console.debug('added id for label', item.label, ids)
        item.labelUnique = ids.length == 1
        if (ids.length == 2) {
          let other = __item(ids[0])
          other.labelUnique = false
          other.name = other.labelUnique ? other.labelText : 'id:' + other.id
        }
      }
      item.labelPrefixes = []
      let label = item.label
      let pos
      while ((pos = label.lastIndexOf('/')) >= 0) item.labelPrefixes.push((label = label.slice(0, pos)))
    }

    // #log label designates log items and is never considered unique
    if (item.label == '#log') {
      item.log = true
      item.labelUnique = false
    }

    // name is always unique and either unique label or id:<id>
    item.name = item.labelUnique ? item.labelText : 'id:' + item.id

    // compute expanded tags including prefixes
    item.tagsExpanded = _.uniq(item.tags.concat(item.tags.map(tagPrefixes).flat()))
    item.tagsVisibleExpanded = _.uniq(item.tagsVisible.concat(item.tagsVisible.map(tagPrefixes).flat()))

    // update tagCounts to include prefixes AND any additional tags from macro expansions
    const prevTagsExpandedWithMacros = item.tagsExpandedWithMacros || []
    item.tagsExpandedWithMacros = item.tagsExpanded
    if (item.expanded?.item?.tagsExpanded)
      // include macro expansions
      item.tagsExpandedWithMacros = _.uniq(item.tagsExpandedWithMacros.concat(item.expanded.item.tagsExpanded))
    if (!_.isEqual(item.tagsExpandedWithMacros, prevTagsExpandedWithMacros)) {
      prevTagsExpandedWithMacros.forEach(tag => tagCounts.set(tag, tagCounts.get(tag) - 1))
      item.tagsExpandedWithMacros.forEach(tag => tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1))
    }

    // update missingTags only if update_deps is true (i.e. skip first pass pre-initItemState in initialize)
    // only exception is for itemExpansionChanged, which we infer based in item.expanded state for now
    if (update_deps || (item.expanded?.count && !item.expanded?.item)) {
      // update missing tags (excluding certain special tags from consideration)
      // visible tags are considered "missing" if no other item contains them
      // hidden tags are considered "missing" if not a UNIQUE label (for unambiguous dependencies)
      // "special" tags (visible or hidden) are not considered "missing" since they toggle special features
      // NOTE: tagCounts include prefix tags, deduplicated at item level
      updateMissingTags(item)

      // if label changed, update missingTags on all items tagged with current OR previous label
      if (item.label != prevLabel) {
        for (let tagger of items) {
          if (tagger == item) continue
          if (tagger.tags.includes(prevLabel) || tagger.tags.includes(item.label)) updateMissingTags(tagger)
        }
      }
    }

    // extract title, if any found, as the first non-tag non-html non-empty line
    // as with header (see above), we allow some html tag lines and/or hash tag lines before title line
    item.title = item.vaultScan.grammarText.match(/^(?:\s*(?:<|#[^#\s])[^\n]*\n)*?(?:\s{0,3}#{1,6}\s+)([^\n]*)/)?.pop()

    // the carrier flag (the tag applies to the carrier's DESCENDANTS, 2026-09-27): what the tree
    // derivation below reads through the raw tags; `autodep` (adopts a parent) and the rest of the
    // tree's facts come from that derivation, for every item at once, under update_deps
    item.autodepRoot = item.tagsRaw.includes('#_autodep')

    if (update_deps) {
      const prevDeps = item.deps || []
      const prevDependents = item.dependents || []
      // the tree derived again for every item when this item's facts changed or it is new (a
      // deletion clears its facts first, so it derives as absent); a text edit derives nothing
      const rederived = !item.dependents || lineageKey(item) != item.lineageKey
      if (rederived) deriveLineage()
      item.deps = rederived ? item.derivedDeps : prevDeps
      // console.debug('updated dependencies:', item.label, prevLabel, item.deps, prevDeps)

      const prevDeepHash = item.deephash
      item.deephash = hash(
        item.deps
          .map(id => __item(id).hash)
          .concat(item.hash)
          .join(',')
      )
      if (item.deephash != prevDeepHash && !item.log && !keep_time) item.time = Date.now()
      item.deepasync = item.async || item.deps.some(id => __item(id).async)

      // warn about new _init or _welcome items
      // doing this under update_deps ensures item is new or modified (vs initialized)
      if (item.init && !prev_init) {
        console.warn(`new init item ${item.name} may require reload`)
        item.shouldReload = true
      } else if (item.welcome && !prev_welcome) {
        console.warn(`new welcome item ${item.name} may require reload`)
        item.shouldReload = true
      }
      const new_init_welcome_item_id = (item.init && !prev_init) || (item.welcome && !prev_welcome) ? item.id : null

      // if deephash has changed, invoke _on_item_change on all _listen (or self) items
      // also warn about modified (based on deephash) _init or _welcome items
      // also install new/modified style items
      function invoke_listeners_for_changed_item(id, label, prev_label, dependency = false, clearShareLostToken = 0) {
        const item = __item(id)
        if ((item.init || item.welcome) && id != new_init_welcome_item_id && !dependency) {
          console.warn(
            `${dependency ? 'dependency-' : ''}modified ${item.init ? 'init' : 'welcome'} ` +
              `item ${item.name} may require reload`
          )
          item.shouldReload = true
        }
        if ((item.style || prev_style) && !dependency) installStyleItem(item) // install new/modified style item
        setTimeout(() => {
          const deleted = !indexFromId.has(id)
          try {
            items.forEach(item => {
              if (!item.listen && item.id != id) return // must be listener or self
              if (!itemDefinesFunction(item, '_on_item_change')) return
              // pass the six notification arguments through options.context instead of interpolating
              // them into the call text, so a fixed listener with a fixed expanded prefix can reuse
              // compiled code (code macros still run per evaluation, and identical source alone does
              // not guarantee a single retained script or cache entry)
              Promise.resolve(
                _item(item.id).eval('_on_item_change(...__eval_context)', {
                  trigger: item.listen ? 'listen' : 'change',
                  async: item.deepasync, // run async if item is async or has async deps
                  async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                  context: [id, label, prev_label, deleted, remote, dependency],
                  bind_context: true,
                })
              ).catch(e => {}) // already logged
            })
          } finally {
            if (indexFromId.has(id)) {
              const cur = __item(id)
              if (shouldClearShareLostToken(cur.shareLostToken, clearShareLostToken, { remote, dependency })) {
                delete cur.shareLostToken
              }
            }
          }
        })
      }
      if (item.deephash != prevDeepHash) {
        invoke_listeners_for_changed_item(item.id, item.label, prevLabel ?? '', false, lostToken)
      } else if (lostToken) {
        setTimeout(() => {
          if (_exists(item.id) && shouldClearShareLostToken(item.shareLostToken, lostToken)) {
            delete item.shareLostToken
          }
        })
      }

      // update deps and deephash as needed for all dependent items: after a derivation every
      // item whose closure changed (this item's dependents, and any item whose ancestry or parent
      // the change moved) takes the derived closure, the dependents index is rebuilt for all
      // items from the closures (both endpoints of every added or removed edge); after a text
      // edit only the dependents' deep hashes move, as before
      if (!item.dependents || rederived || item.deephash != prevDeepHash) {
        items.forEach((depitem, depindex) => {
          if (depindex == index) return // skip self
          const was_dependent = depitem.deps.includes(item.id) // was dependent w/ prevLabel?
          let changed = false
          if (rederived && !_.isEqual(depitem.deps, depitem.derivedDeps)) {
            depitem.deps = depitem.derivedDeps
            changed = true
          }
          const is_dependent = depitem.deps.includes(item.id)
          // dependency is considered modified when dependency is added/removed
          if (changed || (is_dependent && item.deephash != prevDeepHash) || is_dependent != was_dependent) {
            // update deephash (triggers re-rendering and cache invalidation)
            const depitem_prevDeepHash = depitem.deephash
            depitem.deephash = hash(
              depitem.deps
                .map(id => __item(id).hash)
                .concat(depitem.hash)
                .join(',')
            )
            if (depitem.deephash != depitem_prevDeepHash)
              invoke_listeners_for_changed_item(depitem.id, depitem.label, depitem.label, true /*dependency*/)
            depitem.deepasync = depitem.async || depitem.deps.some(id => __item(id).async)
            // if run_deps is enabled and item has _autorun, also dispatch run (w/ sanity check for non-deletion)
            // NOTE: run_deps is slow/expensive and e.g. should be false when synchronizing remote changes
            if (run_deps && depitem.autorun)
              setTimeout(
                // (the run, and the /run query an installed item's run navigates to, are the user's when the
                // write that asks for them is: see userInput)
                carryInput(() => {
                  if (depitem.index == indexFromId.get(depitem.id))
                    onItemRun(depitem.index, null, false /* touch_first */)
                })
              )
          }
        })
        if (rederived) {
          items.forEach(other => (other.dependents = []))
          items.forEach(other => other.deps.forEach(id => __item(id).dependents.push(other.id)))
          items.forEach(other => {
            other.depsString = itemDepsString(other)
            other.styleDepsString = itemStyleDepsString(other)
            other.dependentsString = itemDependentsString(other)
          })
        } else item.dependents = items.filter(other => other.id != item.id && other.deps.includes(item.id)).map(other => other.id)
        // console.debug('updated dependents:', item.label, prevLabel, item.dependents)
      }

      // update deps/dependents strings
      item.depsString = itemDepsString(item)
      item.styleDepsString = itemStyleDepsString(item)
      item.dependentsString = itemDependentsString(item)

      // update dependents for dependencies and vice versa (including strings)
      _.uniq(item.deps.concat(prevDeps)).forEach((id: string) => {
        const dep = __item(id)
        if (item.deps.includes(dep.id) && !dep.dependents.includes(item.id)) dep.dependents.push(item.id)
        else if (!item.deps.includes(dep.id) && dep.dependents.includes(item.id)) {
          // NOTE: when removing item as a dependent from a previous dependency, we have to review all dependents of the dependecy since it may also have _indirect_ dependents through this item
          _.remove(dep.dependents, (id: string) => id == item.id || !__item(id).deps.includes(dep.id))
          // console.debug('updated dependency dependents:', dep.name, dep.dependents)
        }
        dep.dependentsString = itemDependentsString(dep)
        // console.debug("updated dependentsString:", dep.dependentsString);
      })
      _.uniq(item.dependents.concat(prevDependents)).forEach((id: string) => {
        const dep = __item(id)
        dep.depsString = itemDepsString(dep)
        dep.styleDepsString = itemStyleDepsString(dep)
      })
    }
    if (!expandedPass) lastChangeController.onItemText(item.id, text, remote)
  }

  // NOTE: secret phrase is initialized OR retrieved only ONCE PER SESSION so that it can not be tampered with after having been used to decrypt existing items; otherwise account can contain items encrypted using different secret phrases, which would make the account unusable
  let secret // retrieved once and stored separately to prevent tampering during session

  import { tick } from 'svelte'
  // the stored form of the secret phrase: base64 of sha-256(uid + phrase)
  function hashSecretPhrase(phrase: string): Promise<string> {
    return hashSecretPhraseForUid(user.uid, phrase)
  }
  const SIGNOUT_DISCARD_TEXT =
    "Signing out can permanently discard changes on this device that haven't reached the server."

  // Discard is never the default: plain Enter does nothing; Escape, backdrop click, and
  // programmatic close take `cancel` (only explicit `extra` returns true).
  async function askDiscardOnSignOut(safeLabel: string, message = SIGNOUT_DISCARD_TEXT): Promise<boolean> {
    if (signingOut) return true
    if (!modal) await modalReady
    await tick()
    return (
      (await modal.show({
        content: message,
        cancel: safeLabel,
        extra: 'Sign Out & Discard',
        canConfirm: () => false,
        background: 'cancel',
      })) === 'extra'
    )
  }

  // the CHOOSE-A-NEW-PHRASE flow (choose + confirm + mismatch retry): shared by the legacy path
  // and kdfSession.promptNewPhrase (invoked only on an AUTHORITATIVELY EMPTY account — review 87 §2.2).
  async function promptNewPhraseFlow(): Promise<string | null> {
    await tick() // wait until modal is rendered on page
    const phraseOpts = { cancel: 'Sign Out', input: '', password: true, username: user.email, autocomplete: 'new-password' }
    return runNewPhrasePrompt({
      askChoose: () =>
        modal.show({
          ...phraseOpts,
          confirm: 'Continue',
          content:
            'Choose a <b>secret phrase</b> to encrypt your items so that they are readable <b>only by you, on your devices</b>. This phrase is never sent or stored anywhere (unless you save it somewhere such as a password manager) and should never be shared with anyone.',
        }),
      askConfirm: () => modal.show({ ...phraseOpts, confirm: 'Confirm', content: 'Confirm your new secret phrase:' }),
      reportMismatch: () =>
        modal.show({ content: "Confirmed phrase did not match. Let's try again ...", confirm: 'Try Again', background: 'confirm' }),
      askDiscard: () => askDiscardOnSignOut('Back'),
    })
  }

  // the ENTER-YOUR-EXISTING-PHRASE modal, shared by the legacy path and kdfSession.promptPhrase.
  async function promptExistingPhraseFlow(): Promise<string | null> {
    await tick() // wait until modal is rendered on page
    return promptRequiredInput(
      () =>
        modal.show({
          content: 'Enter your secret phrase:',
          confirm: 'Continue',
          cancel: 'Sign Out',
          input: '',
          password: true,
          username: user.email,
          autocomplete: 'current-password',
        }),
      () => askDiscardOnSignOut('Back')
    )
  }

  async function getSecretPhrase(new_phrase: boolean = false) {
    if (anonymous) throw Error('anonymous user can not have a secret phrase')
    if (readonly) throw Error('readonly mode should not require a secret phrase')
    if (signingOut) throw new Error('secret phrase cancelled') // do not re-prompt while signing out
    // the publication fence (review 85 §2.5): captured BEFORE any prompt/fetch, checked before
    // every publication below — a sign-out or principal change mid-flow (which advances the
    // generation through clearAllKeyState) must not repopulate cleared key state
    const generationAtEntry = kdfSession.generation()
    if (secret) return secret // already initialized from localStorage
    secret = localStorage.getItem('mindpage_secret')
    if (secret) return secret // retrieved from localStorage
    // on a fixed (shared) page the prompt is triggered by an encrypted save (new_phrase == true),
    // but the signed-in owner almost certainly has an account already, so fetch the account's
    // items once: any ciphertext found validates the entered phrase (an unvalidated phrase would
    // encrypt new data under the wrong key), and the fetch warms the persistent cache so the
    // user's own page initializes instantly afterwards; a truly empty or unencrypted account
    // falls through to the new-phrase flow below
    if (fixed) {
      new_phrase = false
      // VALIDATION ONLY, and deliberately OUTSIDE the corpus tail (see src/secret.ts and its unit
      // tests): it fails closed on fetch errors and validates the entered phrase against
      // server-confirmed ciphertext, but it registers nothing. holding the corpus across a fetch,
      // retry dialogs and a human-length phrase prompt blocked every other producer for as long as
      // the user took to type, and then registered PROMPT-AGED documents
      const kdfHandle = kdfSession.external()
      // the ONE server full-account query, shared by the resolver's scan and the fixed-empty
      // re-confirmation (review 90 §4): the two presence decisions cannot drift
      const fetchAccountDocs = async () =>
        (
          await getDocsFromServer(
            query(collection(getFirestore(firebase), 'items'), where('user', '==', user.uid), orderBy('time', 'desc'))
          )
        ).docs
      const established = await resolveFixedOwnerSecret({
        fetchAccountDocs,
        promptPhrase: () => promptExistingPhraseFlow(),
        confirmRetry: () =>
          runFixedRetryPrompt(
            () =>
              modal.show({
                content: 'Could not verify your secret phrase against your account. Check your connection and try again.',
                confirm: 'Try Again',
                cancel: 'Sign Out',
              }),
            () => askDiscardOnSignOut('Try Again')
          ),
        reportWrongPhrase: () =>
          modal.show({
            content: "Secret phrase appears incorrect. Let's try again ...",
            confirm: 'Try Again',
            background: 'confirm',
          }),
        hashPhrase: phrase => hashSecretPhrase(phrase),
        signOut,
        // the v1 half (stage 2) through the session's EXTERNAL handle (review 85 §2.3): the
        // profile is fetched/provisioned BEFORE the resolver prompts (present-invalid fails
        // closed before a phrase is collected), each candidate derivation runs in the session's
        // single worker slot (disposed on clear), and adoption below is generation-fenced. the
        // seam itself is undefined when the reader is explicitly 'off', which keeps this path
        // exactly v0 in deliberately-legacy setups (the reader is otherwise enabled by default)
        v1: kdfEnabled()
          ? {
              profile: () => kdfHandle.profile(),
              derive: (phrase, profile) => kdfHandle.derive(phrase, profile),
            }
          : undefined,
      })
      if (established != null) {
        const { v0Secret: candidate, v1 } = established
        // THE ADOPTION ORDER IS THE CONTRACT, and it lives in src/secret.ts (table-tested): one
        // corpus operation for the fresh candidate-keyed scan and its registration, the batch
        // inside the fatal boundary, stop rechecked in the post-await continuation gap, and the
        // secret published LAST — a save that saw it earlier could duplicate a record the scan had
        // not registered yet.
        // CANDIDATE-KEYED because `secret` is not published yet; the corpus membership window
        // admits a delivery for one of these ids arriving mid-scan and orders it behind the
        // registration rather than letting it mutate the pre-rebuild index.
        // NOTE a CorpusStopped rejection is NOT converted to null: that value means server-confirmed
        // EMPTY, so returning it after a sticky stop let execution fall into the choose-new-phrase
        // path and publish and store a secret over an account it could no longer see.
        // NOTE nor is `prefetchedHiddenDocs` assigned: this path runs from an encrypted save on an
        // already-initialized page, so the first snapshot was consumed long ago and a prefetch fact
        // recorded here could never reach the decision that reads it
        // the CANDIDATE-KEYED row decrypt, under BOTH regimes (review 85 §2.3): `secret` is not
        // published yet, so the shared wrappers cannot be used; v1 rows open under the resolver's
        // derived key, and structural failures keep their taxonomy instead of blaming the phrase
        const decryptCandidateCipher = (cipher: string): Promise<string> => {
          switch (classifyTextCipher(cipher)) {
            case 'v0':
              return decryptWithSecret(cipher, candidate)
            case 'v1':
              if (!v1) throw new Error('v1 hidden data but v1 keys are unavailable (kdf disabled)')
              return decryptV1Text(cipher, v1.key)
            case 'unsupported-version':
              throw new CipherError('unsupported-version', 'hidden item cipher version is not supported by this build')
            case 'malformed-frame':
              throw new CipherError('malformed-frame', 'hidden item cipher frame is malformed')
          }
        }
        return await adoptValidatedSecret<HiddenScanRow, CorpusRun>(candidate, {
          runCorpus: body => hiddenCorpus.run(body),
          scan: async run =>
            (
              await scanHiddenDocuments(
                hiddenScanDeps(run, async (data, id) => {
                  const item: Record<string, any> = Object.assign(data, { id })
                  if (!item.cipher) return item
                  const decrypted = JSON.parse(await decryptCandidateCipher(item.cipher))
                  return Object.assign(item, { text: decrypted.text, attr: decrypted.attr, cipher: null })
                })
              )
            ).apply,
          // canonical id order, so a pending create adopts the MINIMUM-id duplicate (the invariant)
          register: rows => {
            for (const row of rows) registerHidden(hiddenIndex(), row.wrapper as HiddenWrapper, mergeAdoptedStore)
            return undefined
          },
          commit: batch => commitOrStop(batch, active => stopIngress('hidden candidate registration failed', active)),
          stopped: () => ingressStopped,
          publish: validated => {
            // fenced (review 85 §2.5): a sign-out or principal change since this acquisition
            // began must refuse publication rather than repopulate cleared state
            if (kdfHandle.stale()) throw new Error('secret adoption superseded by sign-out or principal change')
            if (v1) {
              // ONE SYNCHRONOUS COMPLETE PUBLICATION (review 88 §2.1): adopt publishes the v0
              // half (through the session's publishV0, which sets `secret` and storage),
              // advances the trust baseline, persists the BOUND envelope and caches the session
              if (!kdfHandle.adopt(validated, v1.salt, v1))
                throw new Error('secret adoption superseded by sign-out or principal change')
            } else {
              secret = validated
              localStorage.setItem('mindpage_secret', validated)
            }
            return undefined
          },
        })
      }
      new_phrase = true // no ciphertext anywhere (server-confirmed): a new (or unencrypted) account
      // FIXED-EMPTY COMPLETE PATH (reviews 88-89 §2.2): the full-account scan above is the ONLY
      // fixed-page emptiness authority — and it is PROMPT-AGED, so the table-tested helper
      // (adoptFreshFixedSecret, src/secret.ts) re-confirms emptiness against the same server
      // query immediately before adoption; ciphertext that appeared meanwhile aborts the save
      // observably instead of sealing an unvalidated phrase over it. profile BEFORE the prompt,
      // both halves adopted through the external handle
      if (kdfEnabled()) {
        const adopted = await adoptFreshFixedSecret({
          profile: () => kdfHandle.profile(),
          derive: (phrase, profile) => kdfHandle.derive(phrase, profile),
          adopt: (v0secret, salt, derived) => kdfHandle.adopt(v0secret, salt, derived),
          promptNewPhrase: () => promptNewPhraseFlow(),
          hashPhrase: phrase => hashSecretPhrase(phrase),
          fetchAccountDocs,
          signOut,
        })
        if (adopted != null) return adopted // both halves published (secret + storage + bound envelope)
      }
    }

    // SESSION-OWNED ACQUISITION (review 87 §2.1/§2.3): with the reader enabled (the default), the session runs
    // profile-first, selects and raises the prompt/establish loop (upgrade / existing-phrase /
    // new-phrase-on-authoritatively-empty, re-prompting on a wrong required phrase), validates
    // the candidate against corpus evidence, and publishes BOTH regimes
    let provisional = false
    if (kdfEnabled() && !fixed) {
      kdfSecretViaSession = true // exclude THIS flight from the session's pendingV0 join
      let outcome: KdfAcquireOutcome
      try {
        outcome = mapKdfOutcome(await kdfSession.acquire())
      } finally {
        kdfSecretViaSession = false
      }
      if (outcome.kind == 'ready') return outcome.keys.v0Secret // the complete bound result
      // the remaining not-ready states (offline; account not yet validatable): the PROVISIONAL
      // fallback is READER-ONLY (review 88 §2.5) — an existing-phrase READ may continue, since
      // the very next decrypt authenticates the candidate, but a NEW-PHRASE WRITE must not
      // durably encrypt under an unestablished phrase and fails observably instead
      if (new_phrase)
        throw new Error(`cannot establish encryption keys for a new phrase yet (${outcome.reason})`)
      // the fallback result stays IN MEMORY ONLY: an unestablished candidate never becomes
      // trusted stored history; the session persists the real hash when it later establishes
      provisional = true
    }


    const phrase = new_phrase ? await promptNewPhraseFlow() : await promptExistingPhraseFlow()
    if (phrase == null) {
      // sign out on cancellation: callers (e.g. item code saving encrypted state) often swallow
      // this error, which previously left the page signed in and re-prompting on the next save
      signOut()
      throw new Error('secret phrase cancelled')
    }
    // fenced publication (review 85 §2.5) — checked before hashing too, since the hash reads the
    // (possibly already reset) principal
    if (generationAtEntry != kdfSession.generation()) throw new Error('secret acquisition superseded')
    const validated = await hashSecretPhrase(phrase)
    if (generationAtEntry != kdfSession.generation()) throw new Error('secret acquisition superseded')
    secret = validated
    if (provisional) v0Provenance.markProvisional(validated)
    else localStorage.setItem('mindpage_secret', secret)
    return secret
  }

  // function stringToUint16Array(str) {
  //   const array = new Uint16Array(str.length)
  //   const len = str.length
  //   for (let i = 0; i < len; i++) array[i] = str.charCodeAt(i)
  //   return array
  // }

  // encrypt text w/ utf8 encoding for given string and base64-encoding for encrypted cipher
  // based on https://gist.github.com/chrisveness/43bcda93af9f646d083fad678071b90a
  // ideal for firestore database since cipher is easy to view, copy, etc
  // overhead for text is ~20% cpu time (utf8) and ~30% storage (base64)
  // overhead for binary can be ~60% cpu time (utf8 for ~50% larger buffers) and ~2x storage (utf8+base64)
  // session-secret wrappers over the aes-gcm module (src/crypto.ts): resolve (or initialize via
  // getSecretPhrase) the session secret, then delegate
  // ---- the v1 KEY SESSION (component-owned; design: "Acquisition ownership") ------------------
  // ONE orchestrator (src/kdf_session.ts, table-tested) beside the existing `secret` state —
  // never a module singleton (SSR shares module state across requests; module state has no
  // sign-out/HMR lifetime).
  // READER DEFAULT-ON (2026-08-28 lockout lesson): the flag lives in per-ORIGIN, per-profile
  // localStorage, and once the corpus holds v1 ciphertext a reader-off origin hard-locks the
  // WHOLE account at the fail-closed corpus decrypt — so an ABSENT flag must mean enabled.
  // Exact 'off' is the emergency override for deliberately-legacy setups (NOT a safe rollback:
  // reader 'off' hard-locks a v1-bearing account; only the writer has one). The historical
  // opt-in ('on'-required) contract belonged to the pre-activation rollout, whose rules
  // deploy/confirm ordering completed 2026-08-28; the WRITER below remains exact-'on'.
  const kdfEnabled = () => localStorage.getItem('mindpage_kdf') != 'off'
  // the DISTINCT stage-3 WRITER flag (design: rollout order; reviews 85/88): deployment must not
  // activate writers, and rollback must not disable reader/provisioning behavior. activation is
  // owner-gated on the full checklist (rules deployed+confirmed, reader flag fleet-wide,
  // per-device completed upgrades)
  const kdfWriteEnabled = () => localStorage.getItem('mindpage_kdf_write') == 'on'
  // TRUE while getSecretPhrase's session-owned branch is awaiting the session itself: excludes
  // that flight from the pendingV0 join below (the session would otherwise await its own caller)
  let kdfSecretViaSession = false
  // the v0 slot/provenance bookkeeping (src/v0_provenance.ts, table-tested — review 90
  // §§2.3-2.4): provisional-candidate provenance with reader-authentication accounting, and the
  // post-await verdict that keeps a cleared or superseded slot from being republished
  const v0Provenance = createV0Provenance()
  // any classified ciphertext seen this principal generation — the negative half of the
  // authoritative-emptiness fact (review 87 §2.2)
  let kdfCipherSeen = false
  const kdfSession = createKdfSession({
    uid: () => user?.uid,
    enabled: kdfEnabled,
    // ELIGIBILITY: only the signed-in owner's own personal or fixed page. never anonymous,
    // readonly, or someone else's shared page (their corpus is not ours to derive against)
    eligible: () => !anonymous && !readonly && !!user?.uid && !(fixed && sharer && sharer != user.uid),
    storedV0: () => localStorage.getItem('mindpage_secret'),
    storedEnvelope: () => localStorage.getItem('mindpage_key1'),
    persistEnvelope: encoded => void localStorage.setItem('mindpage_key1', encoded),
    // ONLY the envelope: for a valid envelope whose salt an online profile read confirmed
    // obsolete (review 86 §2.4) — the v0 secret stays useful and stays put
    clearEnvelope: () => void localStorage.removeItem('mindpage_key1'),
    clearPersisted: () => {
      localStorage.removeItem('mindpage_secret')
      localStorage.removeItem('mindpage_key1')
      return undefined
    },
    // the component's LEGACY v0 single-flight (the fixed-owner resolve or the provisional
    // fallback prompt), joined by the session before it would prompt — but NEVER the
    // session-owned acquisition itself, which is awaiting the session and would deadlock
    pendingV0: () => (!kdfSecretViaSession && secret && typeof secret.then == 'function' ? secret : null),
    // AUTHORITATIVE EMPTINESS (reviews 87-88 §2.2): FULL-ACCOUNT initialization completed (an
    // empty CACHE snapshot never initializes — see snapshotDecision — so a completed empty init
    // is server-confirmed) with no classified ciphertext encountered. NEVER caller intent, and
    // NEVER a fixed page: its listener reads a shared SUBSET of the account, so private
    // ciphertext under the real phrase can exist outside everything it initialized from — the
    // fixed emptiness authority is the resolver's full-account scan in getSecretPhrase
    corpusConfirmedEmpty: () => !fixed && initialized && !kdfCipherSeen,
    // ONE store per acquisition, bound to the uid at construction, so a principal change between
    // a transaction's read and write cannot retarget the document (review 85 §2.5). MERGE-set
    // inside the transaction (a bare tx.set would be authorized on a kdf-less document while
    // erasing the profile's other fields); candidate salt generated once outside the retrying
    // body by the helper itself
    profileStore: uid => {
      const ref = doc(getFirestore(firebase), 'users', uid)
      return {
        read: async () => (await getDocFromServer(ref)).data(),
        runTransaction: body =>
          runTransaction(getFirestore(firebase), tx =>
            body({
              get: async () => (await tx.get(ref)).data(),
              set: kdf => void tx.set(ref, { kdf }, { merge: true }),
            })
          ),
      }
    },
    randomSalt: () => crypto.getRandomValues(new Uint8Array(16)),
    promptUpgrade: async () => {
      await tick() // wait until modal is rendered on page
      return modal.show({
        content:
          'Re-enter your <b>secret phrase</b> once to upgrade the encryption on this device (a one-time step per device).',
        confirm: 'Upgrade',
        cancel: 'Not Now',
        input: '',
        password: true,
        username: user.email,
        autocomplete: 'current-password',
      })
    },
    // REQUIRED prompts (cancel maps to the legacy sign-out contract at the call sites)
    promptPhrase: () => promptExistingPhraseFlow(),
    promptNewPhrase: () => promptNewPhraseFlow(),
    // the blocking notice between required attempts (the same copy the fixed resolver shows)
    reportWrongPhrase: async () => {
      await modal.show({
        content: "Secret phrase appears incorrect. Let's try again ...",
        confirm: 'Try Again',
        background: 'confirm',
      })
    },
    hashPhrase: phrase => hashSecretPhrase(phrase),
    publishV0: v0secret => {
      secret = v0secret
      v0Provenance.established() // establishment supersedes any provisional candidate
      localStorage.setItem('mindpage_secret', v0secret)
      return undefined
    },
    // one authentication attempt of a candidate against one collected evidence row. ONLY a real
    // authentication failure is evidence against the candidate; anything else — a parser or
    // integration bug — propagates, never becoming "wrong phrase" (the same rule as the
    // fixed-owner resolver's attempts in src/secret.ts)
    attemptV0: async (row, v0secret) => {
      try {
        if (row.kind == 'text') await decryptWithSecret(row.cipher, v0secret)
        else await decryptBytesWithSecret(row.cipher as Uint8Array<ArrayBuffer>, v0secret)
        return true
      } catch (e) {
        if (e instanceof DOMException && e.name == 'OperationError') return false
        throw e
      }
    },
    attemptV1: async (row, key) => {
      try {
        if (row.kind == 'text') await decryptV1Text(row.cipher, key)
        else await decryptV1Bytes(row.cipher as Uint8Array<ArrayBuffer>, key)
        return true
      } catch (e) {
        if (e instanceof CipherError && e.kind == 'authentication-failed') return false
        throw e // structural failures cannot reach here (rows were classified); integration errors propagate
      }
    },
    createWorker: () => createKdfWorker(),
    importKey: keyBytes => importV1Key(keyBytes as Uint8Array<ArrayBuffer>, ['encrypt', 'decrypt']),
    onWarn: message => void _modal_alert(message),
  })
  function noteDeletedSavedId(savedId: string | null | undefined) {
    if (!savedId) return
    if (pushController.canUseBasicContext()) deletedSavedIds.add(savedId)
    pushController.onItemDeleted(savedId)
  }
  function hasMindboxDraft(): boolean {
    if (editorChangePending || window['_mindboxDebounced'] || mindboxComposing) return true
    const liveText = removeZWSP(editorText ?? '')
    const box = textArea(-1)
    const boxText = box ? removeZWSP(box.value ?? '') : liveText
    if (boxText !== liveText && boxText !== '') return true
    if (typeof window['_mindboxApplied'] === 'string' && removeZWSP(window['_mindboxApplied']) !== liveText) return true
    if (window['_launch_fragment_done'] !== true) return liveText !== '' || boxText !== ''
    const cur = currentState()
    const held = removeZWSP(cur?.editorText ?? '')
    if (liveText !== held) return true
    return liveText.trim() !== '' && (cur as { final?: boolean } | null | undefined)?.final !== true
  }
  function hasTapBlocker(): boolean {
    return (
      hasMindboxDraft() ||
      editingItems.length > 0 ||
      items.some(item => item.editing || item.composing) ||
      _modal_visible() ||
      !!document.getElementById(SCROLLER_CHOOSER_ID)
    )
  }
  function resolveNativeTapTarget(savedId: string): PushTapTargetResult {
    if (hiddenIndex().byId.has(savedId) || deletedSavedIds.has(savedId)) return { kind: 'cancel' }
    const mappedId = tempIdFromSavedId.get(savedId) ?? savedId
    const idx = indexFromId.get(mappedId)
    let matchCount = 0
    for (const it of items) if (it.savedId === savedId) matchCount++
    if (idx === undefined) return matchCount > 0 ? { kind: 'cancel' } : { kind: 'missing' }
    const item = items[idx]
    if (!item || item.hidden || item.savedId !== savedId || matchCount !== 1) return { kind: 'cancel' }
    if (
      deferredRemoteChanges.has(savedId) ||
      fixedRemovalHolds.has(savedId) ||
      !!item.remoteConflict ||
      item.pendingRemoteBase != null ||
      item.editing ||
      item.composing ||
      hasLocalIntent(item) ||
      unsaved(item)
    ) return { kind: 'cancel' }
    return { kind: 'ready', localId: item.id }
  }
  function selectItemAsTap(localId: string): boolean {
    const outer = inputCarried
    const prevSelecting = selectingNativeTap
    inputCarried = true
    selectingNativeTap = true
    try {
      return selectItem(localId)
    } finally {
      selectingNativeTap = prevSelecting
      inputCarried = outer
    }
  }
  const pushController = createNativePushController({
    ownerUid: PUBLISHER_UID,
    now: () => Date.now(),
    monoNow: () => performance.now(),
    document: () => (isClient && document.defaultView === window ? document : null),
    bridge: () => (isClient ? readNativePushBridge(window, fixed) : null),
    auth: () => (isClient && getAuth ? getAuth(firebase) : null),
    authStateReceived: () => authStateReceived,
    confirmedUid: () => confirmedUid,
    actingUid: () => user?.uid ?? null,
    signedIn: () => signedin,
    isWritablePersonal: () => !fixed && !isSharedOrigin(hostname) && !admin && !anonymous && !readonly,
    pageReady: () => initialized && processed && !!window['_server_confirmed'],
    notebookReady: () => initialized && processed,
    launchDone: () => window['_launch_fragment_done'] === true,
    serverConfirmed: () => window['_server_confirmed'] === true,
    serverCurrent: () => window['_server_current'] === true,
    pageVisible: () => isClient && document.visibilityState === 'visible',
    serverCheck: () => (typeof window['_server_check'] === 'function' ? Promise.resolve(window['_server_check']()) : Promise.resolve(false)),
    hasDraftOrEditorOrModal: hasTapBlocker,
    resolveTapTarget: resolveNativeTapTarget,
    selectTapTarget: selectItemAsTap,
    inBlockedLifecycle: () =>
      signingIn || signInRecovery || nativeSignIn !== null || pageRecovering() || reloading || reloading_after_restore ||
      nativeNeedsReload || clearingFirestoreCache || firestore_shutdown_prompted || ingressStopped,
    inSignOutOrDeparture: () =>
      signingOut || signedOut || !!(isClient && (window as unknown as RelayWindowLike)._notification_account_left),
    kdfEnabled,
    kdfGeneration: () => kdfSession.generation(),
    kdfCurrent: () => kdfSession.current(),
    profileStore: {
      readServer: async uid => {
        pushProfileReadsInFlight++
        try {
          const s = await getDocFromServer(doc(getFirestore(firebase), 'users', uid))
          return { exists: s.exists(), data: s.data() as Record<string, unknown> | undefined, fromCache: !!s.metadata?.fromCache, hasPendingWrites: !!s.metadata?.hasPendingWrites }
        } finally {
          pushProfileReadsInFlight--
        }
      },
      runTransaction: (uid, body) => {
        const db = getFirestore(firebase), ref = doc(db, 'users', uid)
        return runTransaction(db, tx => body({
          get: async () => { const s = await tx.get(ref); return { exists: s.exists(), data: s.data() as Record<string, unknown> | undefined } },
          update: patch => void tx.update(ref, patch),
        }))
      },
      deleteSentinel: () => deleteField(),
    },
  })
  const onNativePushChange = () => pushController.onPushChangeEvent()
  const onNativePushTap = () => pushController.onPushTapEvent()
  const onNativePushBadge = () => pushController.onPushBadgeEvent()
  if (isClient) {
    window.addEventListener(NATIVE_PUSH_EVENT, onNativePushChange)
    window.addEventListener(NATIVE_PUSH_TAP_EVENT, onNativePushTap)
    window.addEventListener(NATIVE_PUSH_BADGE_EVENT, onNativePushBadge)
    if (readNativePushBridge(window, fixed)?.version === 2) {
      window['_push_badge'] = (source?: () => unknown) => pushController.setBadgeSource(source)
    }
  }
  onMount(() => {
    const laneHook = isEmulatorLocation(location.hostname, location.port)
    if (laneHook) window['__pushIdle'] = pushController.isIdle
    return () => {
      if (laneHook) delete window['__pushIdle']
    }
  })
  const swipeCueShell = nativeShellAtLoad && document.documentElement.hasAttribute('data-mindpage-edges')
  let swipeCueEl: HTMLDivElement | null = null, swipeBackEl: HTMLSpanElement | null = null, swipeFwdEl: HTMLSpanElement | null = null
  onMount(() => {
    if (!nativeShellAtLoad || !document.documentElement.hasAttribute('data-mindpage-edges')) return
    const routeRefusal = (): RouteSwipeRefusal | null => {
      if (!(nativeShellAtLoad && document.documentElement.hasAttribute('data-mindpage-edges') &&
          window.self === window.top && !fixed && !isSharedOrigin(hostname) && isAllowedNativeSignInUrl(location.href) &&
          document.defaultView === window && document.visibilityState === 'visible' &&
          !!user && initialized && processed && headerScrolled && !renderingVisibleItems && !loadingVisible &&
          !modal?.visible() && !document.getElementById(SCROLLER_CHOOSER_ID) &&
          !signingIn && !signInRecovery && nativeSignIn === null && nativeSignInPhase === null &&
          !signingOut && !signedOut && !reloading && !reloading_after_restore && !nativeNeedsReload &&
          !isNativeGuarded() && !pageRecovering() && !recoveryPrompt && !clearingFirestoreCache &&
          !firestore_shutdown_prompted && !ingressStopped && !(window as unknown as RelayWindowLike)._notification_account_left)) return 'route_ready'
      if (historyUnsettled() || scrollBackPending || popStateScrollPending || historyUpdatePending || stopPending || editorChangePending || launchQueryKept) return 'route_hist'
      const held = removeZWSP(currentState().editorText ?? ''), box = textArea(-1)
      return !items.some(item => item.editing || item.composing) && removeZWSP(editorText) === held && (!box || removeZWSP(box.value) === held) ? null : 'route_draft'
    }
    const createSwipeCueView = (wrap: HTMLDivElement, back: HTMLSpanElement, fwd: HTMLSpanElement): SwipeCueView => {
      let active: HTMLSpanElement | null = null, fade: Animation | null = null
      const clearFade = () => {
        if (!fade) return
        const a = fade
        fade = null
        try { a.cancel() } catch {}
      }
      const clearActive = () => {
        if (!active) return
        active.removeAttribute('data-active'); active.removeAttribute('data-tone'); active.style.removeProperty('--p')
        active = null
      }
      const clearCancel = () => {
        clearFade()
        wrap.removeAttribute('data-reason')
      }
      const setActive = (side: -1 | 1, tone: string | null, progress: number) => {
        active = side === -1 ? back : fwd
        if (tone) active.setAttribute('data-tone', tone)
        active.setAttribute('data-active', '1'); active.style.setProperty('--p', String(progress))
      }
      return {
        show(c) {
          clearCancel(); clearActive()
          back.textContent = c.backText; fwd.textContent = c.fwdText
          setActive(c.side, c.side === -1 ? c.backTone : c.fwdTone, c.progress)
          wrap.setAttribute('data-show', '1')
        },
        update(p) { active?.style.setProperty('--p', String(p)) },
        cancel(side, progress, text) {
          clearCancel(); clearActive()
          setActive(side, 'cancel', progress)
          wrap.setAttribute('data-reason', text)
          wrap.setAttribute('data-show', '1')
          if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches && typeof wrap.animate === 'function') {
            try { fade = wrap.animate([{ opacity: 1 }, { opacity: 0 }], { delay: 500, duration: 250, easing: 'linear', fill: 'forwards' }) } catch {}
          }
        },
        hide() { clearCancel(); wrap.removeAttribute('data-show'); clearActive() },
      }
    }
    const light = () => { postHaptic('light', window, fixed) }
    const ctrl = createShellSwipeController({
      win: window, doc: document, getContentRoot: () => itemsdiv ?? null,
      getRouteRefusal: routeRefusal,
      cue: swipeCueEl && swipeBackEl && swipeFwdEl ? createSwipeCueView(swipeCueEl, swipeBackEl, swipeFwdEl) : null,
      onReveal: light,
      onCommit: light,
      observer: createShellSwipeDiag({ win: window, layout: pageScrollMode ? 'page' : 'body', sink: warnDiagnostic }),
      getEntryToken: () => {
        const cur = (window as unknown as { navigation?: NavigationLike }).navigation?.currentEntry
        return `${historyOwner ?? ''}\x00${typeof cur?.key === 'string' ? cur.key : ''}\x00${typeof cur?.index === 'number' ? cur.index : -1}\x00${sessionRun}\x00${sessionStateHistoryIndex}\x00${positionUnknown ? 1 : 0}\x00${location.href}`
      },
    })
    const laneHook = isEmulatorLocation(location.hostname, location.port)
    if (laneHook) window['__shellSwipeTraverse'] = ctrl.traverse
    return () => { ctrl.destroy(); if (laneHook) delete window['__shellSwipeTraverse'] }
  })
  onMount(() => {
    const ctrl = installHaptics(window, document, {
      fixed,
      diag: { layout: pageScrollMode ? 'page' : 'body', sink: warnDiagnostic },
    })
    return () => ctrl.destroy()
  })
  // maps a session outcome for every consumer that can own or join a REQUIRED prompt (review 88
  // §2.5): 'cancelled' signs out once and rejects with the legacy message (callers often swallow
  // the rejection, which used to leave the page signed in and re-prompting per save); a
  // cancelled/rejected LEGACY join and a superseding clear() are terminal for this attempt
  // WITHOUT another prompt. every other outcome passes through
  function mapKdfOutcome(outcome: KdfAcquireOutcome): KdfAcquireOutcome {
    if (outcome.kind == 'not-ready') {
      if (outcome.reason == 'cancelled') {
        if (!signingOut) signOut()
        throw new Error('secret phrase cancelled')
      }
      if (outcome.reason == 'v0 acquisition cancelled or failed')
        // the legacy flight's own cancel already signed out; do not sign out twice or re-prompt
        throw new Error('secret phrase cancelled')
      if (outcome.reason == 'superseded') throw new Error('secret acquisition superseded')
      // TERMINAL (reviews 90-91): a binding conflict or a representation that drifted under a
      // cached session must not initiate another provisional prompt — every session consumer
      // fails observably. (existing preloaded v0 reads continue under the legacy key; the Stage 3
      // writer will consume the complete session, never the preloaded-string early return)
      if (outcome.reason == 'key binding conflict')
        throw new Error('encryption key state conflict: this device holds keys from two different phrases')
      if (outcome.reason == 'representation changed')
        throw new Error('encryption key state changed underneath this session: reload to re-evaluate')
    } else {
      pushController.onKeysReady(outcome.keys)
    }
    return outcome
  }
  // settle one provisional read attempt (review 90 §2.4): the WRONG-CANDIDATE decision lives in
  // v0Provenance — cleared only when every overlapping attempt settled with a real
  // authentication failure and no success, so a corrupt row cannot erase an authenticated key
  function settleProvisionalRead(
    token: ReturnType<typeof v0Provenance.beginRead>,
    error: unknown,
    used: string
  ): undefined {
    if (!token) return undefined
    const outcome =
      error === null
        ? ('ok' as const)
        : error instanceof DOMException && error.name == 'OperationError'
          ? ('auth-failed' as const)
          : ('other' as const)
    if (token.settle(outcome) == 'clear-candidate' && secret === used) secret = null
    return undefined
  }
  // THE key-lifecycle primitive (review 85 §2.5): sign-out, sign-in start, sign-in failure and
  // principal mismatch clear EVERYTHING — the in-memory v0 secret (resetUser deliberately
  // preserves it), the v1 session with its flights and evidence, the persisted v0 secret and v1
  // envelope, and any in-flight derivation (disposed, so a late result cannot publish into a
  // session that no longer exists). the generation it advances also fences the v0 prompt tails,
  // so a pending prompt cannot repopulate any of it afterwards. external auth transitions do NOT
  // come here — they use the fence-only invalidateKeyState below
  function clearAllKeyState(reason: string): undefined {
    secret = null
    v0Provenance.clear()
    kdfCipherSeen = false
    kdfSession.clear(reason)
    return undefined
  }
  // the FENCE-ONLY variant for the external-auth-transition reload: in-memory state dies with
  // the reload anyway and must not publish past the fence meanwhile, but the PERSISTED stores
  // belong to whatever tab changed the auth state — a same-account sign-in elsewhere (or an
  // in-page token sign-in, which reloads through this same action) must not cost this device its
  // stored keys; a different account is caught by the principal-mismatch check on the next load
  function invalidateKeyState(reason: string): undefined {
    secret = null
    v0Provenance.clear()
    kdfCipherSeen = false
    kdfSession.invalidate(reason)
    return undefined
  }
  // the ONE v0 acquisition used by EVERY consumer (encrypt/decrypt for text and bytes, and hidden
  // persistence — review 85 §2.7): single-flight via `secret`; a REJECTED flight clears its own
  // slot (identity-matched) so a later consumer retries instead of replaying the rejection; and a
  // pending SESSION acquisition — whose prompt publishes both regimes — is joined first, so two
  // prompts never race (§2.2)
  async function acquireV0Secret(new_phrase: boolean = false): Promise<string> {
    if (!secret) {
      const flight = kdfSession.pending()
      // the joined outcome is INSPECTED (review 88 §2.5): a cancelled required prompt or a
      // superseding clear() must not fall through into a second prompt below — and a REJECTED
      // flight propagates (review 89 §3.1) rather than being swallowed into an immediate
      // re-acquisition; the session's inflight slot already cleared, so a genuinely later
      // action retries
      if (flight) mapKdfOutcome(await flight)
    }
    if (!secret) secret = getSecretPhrase(new_phrase)
    // FENCED RESOLUTION (review 90 §2.3): Promise.resolve yields even on an already-resolved
    // value, and a lifecycle clear or a newer establishment can land in that gap — the captured
    // generation and slot identity decide ownership AFTER the await, and a superseded value is
    // never returned or republished. the writer-provenance refusal is decided after ownership
    // and OUTSIDE the rejection cleanup, so refusing a write never clears a reader's candidate
    const generationAtStart = kdfSession.generation()
    const pending = secret
    let resolved: string
    try {
      resolved = await Promise.resolve(pending)
    } catch (e) {
      if (secret === pending) secret = null
      throw e
    }
    const verdict = v0Provenance.guardResolved({
      resolved,
      generationChanged: kdfSession.generation() != generationAtStart,
      slotCurrent: secret === pending || secret === resolved,
      forWrite: new_phrase,
    })
    if (verdict == 'superseded') throw new Error('secret acquisition superseded')
    if (verdict == 'refuse-write')
      throw new Error('cannot encrypt yet: the session phrase is provisional (unestablished)')
    secret = resolved // assigned only while this call still owns the slot
    return resolved
  }

  // the STAGE 3 WRITER SEAM (src/kdf_writer.ts, table-tested; review 92 §2): one guarded
  // complete session per save, the acquisition mapped for the legacy contracts, and the
  // identity-to-publication fence carried to the enqueue seams. key-unavailable, conflict and
  // drift all FAIL THE SAVE OBSERVABLY — never a silent v0 downgrade while the writer flag is on
  function encryptV1ForWrite<T>(operate: (key: CryptoKey) => Promise<T>) {
    return encryptV1WithSession({
      acquire: async () => mapKdfOutcome(await kdfSession.acquire()),
      current: () => kdfSession.current(),
      encrypt: keys => operate(keys.key),
    })
  }
  // runs an item-like payload's publication fence (present only when its cipher was produced
  // under v1) — called immediately before each firestore enqueue of that payload. the carrier is
  // NON-ENUMERABLE, so neither the SDK serialization nor object spreads ever see it
  function fenceV1Item(itemLike: Record<string, any>): undefined {
    itemLike._v1fence?.()
    return undefined
  }
  function attachV1Fence(itemLike: Record<string, any>, fence: () => undefined): undefined {
    Object.defineProperty(itemLike, '_v1fence', { value: fence, enumerable: false, configurable: true, writable: true })
    return undefined
  }

  async function encrypt(text: string): Promise<string> {
    // STAGE 3: v1 writes under the distinct writer flag (internal fence only — programmatic
    // callers of this wrapper own their publication; item saves go through encryptItem, which
    // carries the fence to the enqueue seams)
    if (kdfWriteEnabled()) return (await encryptV1ForWrite(key => encryptV1Text(text, key))).value
    return encryptWithSecret(text, await acquireV0Secret(true /* new_phrase */))
  }

  // encrypt arbitrary bytes (uint8)
  // ideal for firebase storage of large binary data such as images
  async function encrypt_bytes(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
    if (kdfWriteEnabled()) return (await encryptV1ForWrite(key => encryptV1Bytes(bytes, key))).value
    return encryptBytesWithSecret(bytes, await acquireV0Secret(true /* new_phrase */))
  }

  async function decrypt(cipher: string): Promise<string> {
    // EXHAUSTIVE dispatch on the structural classification (review 85 §2.6): structural failures
    // keep their taxonomy and throw BEFORE any secret acquisition, v1 awaits the session
    // single-flight, and ONLY v0 reaches the frozen v0 path
    switch (classifyTextCipher(cipher)) {
      case 'malformed-frame':
        throw new CipherError('malformed-frame', 'ciphertext frame is malformed')
      case 'unsupported-version':
        throw new CipherError('unsupported-version', 'ciphertext version is not supported by this build')
      case 'v1': {
        kdfCipherSeen = true
        kdfSession.noteEvidence('v1', { kind: 'text', cipher })
        const outcome = mapKdfOutcome(await kdfSession.acquire())
        if (outcome.kind != 'ready') throw new Error(`v1 ciphertext but no v1 key on this device (${outcome.reason})`)
        return decryptV1Text(cipher, outcome.keys.key)
      }
      case 'v0': {
        // noted as corpus evidence too: a first phrase on a MIXED corpus must authenticate a v0
        // row exactly, not just open a v1 row (review 86 §2.2)
        kdfCipherSeen = true
        kdfSession.noteEvidence('v0', { kind: 'text', cipher })
        const v0secret = await acquireV0Secret()
        const token = v0Provenance.beginRead(v0secret)
        try {
          const plain = await decryptWithSecret(cipher, v0secret)
          settleProvisionalRead(token, null, v0secret)
          return plain
        } catch (e) {
          settleProvisionalRead(token, e, v0secret)
          throw e
        }
      }
    }
  }

  async function decrypt_bytes(cipher: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    switch (classifyBytesCipher(cipher)) {
      case 'malformed-frame':
        throw new CipherError('malformed-frame', 'byte cipher frame is malformed')
      case 'unsupported-version':
        throw new CipherError('unsupported-version', 'byte cipher version is not supported by this build')
      case 'v1': {
        kdfCipherSeen = true
        kdfSession.noteEvidence('v1', { kind: 'bytes', cipher })
        const outcome = mapKdfOutcome(await kdfSession.acquire())
        if (outcome.kind != 'ready') throw new Error(`v1 ciphertext but no v1 key on this device (${outcome.reason})`)
        return decryptV1Bytes(cipher, outcome.keys.key)
      }
      case 'v0': {
        kdfCipherSeen = true
        kdfSession.noteEvidence('v0', { kind: 'bytes', cipher })
        const v0secret = await acquireV0Secret()
        const token = v0Provenance.beginRead(v0secret)
        try {
          const plain = await decryptBytesWithSecret(cipher, v0secret)
          settleProvisionalRead(token, null, v0secret)
          return plain
        } catch (e) {
          settleProvisionalRead(token, e, v0secret)
          throw e
        }
      }
    }
  }

  async function encryptItem(item) {
    if (item.attr) item.attr = stripAttrToken(item.attr)
    if (anonymous) return item // do not encrypt for anonymous user
    if (item.cipher) return item // already encrypted
    if (item.attr?.shared) {
      // do not encrypt shared items
      item.cipher = null // clear cipher if was previously encrypted
      return item
    }
    if (kdfWriteEnabled()) {
      // STAGE 3 LAZY UPGRADE: every encrypted save produces v1, carrying the publication fence
      // to the enqueue seams (fenceV1Item at each firestore write of this payload)
      const { value, fence } = await encryptV1ForWrite(key => encryptV1Text(JSON.stringify(item), key))
      item.cipher = value
      attachV1Fence(item, fence)
      item.text = null
      item.attr = null
      return item
    }
    item.cipher = await encrypt(JSON.stringify(item))
    // setting item.text = null ensures !item.text and that field is cleared in update on firestore
    // full removal in update (but not add/set) requires setting item.text = window["firebase"].firestore.FieldValue.delete()
    item.text = null // null until decryption
    item.attr = null // null until decryption
    return item
  }

  async function decryptItem(item) {
    if (!item.text && item.cipher) {
      const decrypted = JSON.parse(await decrypt(item.cipher))
      item.text = decrypted.text
      item.attr = decrypted.attr
      item.cipher = null // null until encryption
    }
    if (item.attr) item.attr = stripAttrToken(item.attr)
    return item
  }

  // note return value of this function is also returned to any programmatic context where commands are triggered, either directly via return value of _create, or indirectly via window._mindbox_return when triggered via MindBox using dispatched DOM events; only allowed return values are undefined, null, or _Item, w/ strings in particular reserved for alerting errors returned as a string due to return_alerts option
  // `mindbox` false: the command was dispatched by a control of the page and not from the MindBox
  // (onEditorDone's `mindbox`, onItemPush, onCommandClick). WHAT THAT COVERS is what a push returns: NOTHING
  // (undefined) and a TEXT (the pusher's, when it finds no item by the name) leave the box's text
  // and its focus alone, where the box's own command is cleared and blurred, or given the text
  // and the focus. WHAT IT DOES NOT COVER: an error and an invalid return still show their dialog
  // (which takes the focus while it shows); and a handler that returns an item to create
  // ({ text, ... }) has it created with the box's text kept across the creation (_create), but
  // where that text is itself a COMMAND TO RUN ({ command: true }) the command is the box's own
  // again: it is dispatched with `mindbox` true, and its later return can clear and blur the box.
  // the shipping pusher returns no such object, and `mindbox` is not carried into nested commands
  function handleCommandReturn(cmd, item, obj, run, edit, return_alerts, handleError, mindbox = true) {
    if (typeof obj == 'string') {
      if (!mindbox) return
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(obj)
      setTimeout(() => textArea(-1).focus()) // refocus (may require dispatch)
    } else if (obj === undefined) {
      if (!mindbox) return
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange('')
      setTimeout(() => textArea(-1).blur()) // defocus, requires dispatch on chrome
    } else if (obj === null || obj instanceof _Item) {
      return obj // return null or item as is, w/o any changes to editor for full flexibility
    } else if (typeof obj != 'object' || !obj.text || typeof obj.text != 'string') {
      const msg = `invalid return for command ${cmd} handled in item ${item.name}`
      if (return_alerts) return msg
      _modal(literalText(msg))
    } else {
      const text = obj.text
      // since we are async, we need to call onEditorDone again with run/editing set properly
      // obj.{edit,run,history,command,mindbox_text,emulate_button} can override defaults
      // default run/edit are passed in args, default history/command are false
      // default mindbox_text is blank, most sensible for item creation via command (vs programmatic)
      // use mindbox_text == null to maintain text as is, or undefined to maintain existing mindbox text
      obj.run ??= run
      obj.edit ??= edit
      obj.history ??= false
      obj.command ??= false
      if (mindbox) obj.mindbox_text ??= ''
      else obj.mindbox_text = undefined // (the box keeps its text: see _create)
      obj.return_alerts ??= return_alerts
      let textarea = textArea(-1)
      // reset focus for generated text
      if (mindbox) textarea.selectionStart = textarea.selectionEnd = 0
      let item = _create(text, obj)
      // run programmatic initializer (and return promise) if any
      if (obj.init) {
        try {
          return Promise.resolve(obj.init(item)).catch(handleError)
        } catch (e) {
          handleError(e)
          throw e
        }
      }
      return item
    }
  }

  let sessionCounter = 0 // to ensure unique increasing temporary ids for this session
  let sessionHistory = []
  let sessionHistoryIndex = 0
  let tempIdFromSavedId = new Map<string, string>()
  let installing = false
  let installed_dependencies = new Set<string>()
  let editorText = ''
  let editor
  let mindboxClearTop = false
  function setMindboxClearTop(next: boolean) {
    if (next === mindboxClearTop) return
    mindboxClearTop = next
    document.documentElement.toggleAttribute('data-mindbox-clear-top', next)
  }
  $: if (isClient) setMindboxClearTop(!fixed && !!headerdiv && atTop && editorText === '' && !editorChangePending)

  // nodes whose selections belong to an editable field or a dialog rather than the page's own text
  const EDITABLE_SELECTION =
    'textarea, input, [contenteditable]:not([contenteditable="false" i]), .editor, .container.editing, .modal'

  // non-collapsed page text selected outside editable fields and dialogs, kept as-is except for
  // removing ZWSPs, collapsing every whitespace run to one space and trimming; seeded as an
  // unsaved draft into a newly created child item when the creation opens an editor
  function selectionQuote(): string {
    const sel = window.getSelection()
    if (!sel || sel.type != 'Range' || sel.isCollapsed) return ''
    const inEditable = (node: Node | null) => {
      const el = node instanceof Element ? node : node?.parentElement
      return !!el?.closest(EDITABLE_SELECTION)
    }
    if (inEditable(sel.anchorNode) || inEditable(sel.focusNode)) return ''
    return removeZWSP(sel.toString()).replace(/\s+/g, ' ').trim()
  }

  // silently prepend the next free default unique label on an unnamed item under its last acknowledged time
  async function nameItemDefault(ref: string): Promise<string | null> {
    const id = typeof ref == 'string' ? (_item(ref, true /* silent */)?.id ?? null) : null, raw = id != null ? __item(id) : null
    if (fixed) return null
    if (!raw || raw.labelUnique) return raw ? raw.name : null
    if (raw.editing || !raw.editable) return null
    const labels = _labels()
    const name = nameLabel(freeName(labels))
    if (nameRefusal(name, labels)) return null
    const next = labeledText(raw.text, name)
    if (next.length >= WRITE_CONFIRM_WHOLE_LENGTH) return null // avoid write()'s blocking confirm dialog
    // the last acknowledged time, not the query's soft touch (as in nameItemAsking)
    if (raw.savedTime) raw.time = raw.savedTime
    return _item(id).write(next, '' /* whole item */, { keep_time: true }) ? name : null
  }
  // prompt for a unique label on an unnamed item and prepend it under its last acknowledged time
  function nameItemAsking(ref: string, refuse?: (msg: string) => void): Promise<string | null> {
    const id = typeof ref == 'string' ? (_item(ref, true /* silent */)?.id ?? null) : null, raw = id != null ? __item(id) : null
    if (fixed) return Promise.resolve(null) // a shared view names nothing (onEditorDone refuses there before it asks)
    if (!raw || raw.labelUnique) return Promise.resolve(raw ? raw.name : null)
    const err = raw.editing ? 'can not name an item while editing it' : !raw.editable ? 'can not name an item that is not editable' : ''
    if (err) {
      const was_focused = document.activeElement == textArea(-1)
      if (refuse) refuse(err)
      else _modal_alert(literalText(err), () => was_focused && textArea(-1).focus({ preventScroll: true }))
      return Promise.resolve(null)
    }
    return (async () => {
      await _modal_close() // close/cancel all modals
      let typed = freeName(_labels()), refusal = '', target
      do {
        typed = await _modal_prompt('The selected item is unnamed. Name it (a unique label) to create a child under it:' + (refusal && '\n\n' + refusal), typed)
        const index = typed != null ? indexFromId.get(id) : undefined
        target = index !== undefined ? items[index] : null
        // cancelled, deleted, uniquely named, opened in an editor, or locked meanwhile: end without writing or alerting
        if (!target || target.labelUnique || target.editing || !target.editable) return null
        refusal = nameRefusal(nameLabel(typed), _labels())
      } while (refusal)
      const name = nameLabel(typed)
      // the last acknowledged time, not the query's soft touch (as the editor's alt+cmd save); known limit: it also replaces the time of a save still pending
      if (target.savedTime) target.time = target.savedTime
      return _item(id).write(labeledText(target.text, name), '' /* whole item */, { keep_time: true }) ? name : null
    })()
  }
  function onEditorDone(
    text: string,
    e: any = null,
    cancelled: boolean = false,
    run: boolean = false,
    save: boolean = true,
    editing = null,
    attr = null,
    ignore_command = false,
    return_alerts = false,
    // false for a COMMAND THAT A CONTROL OF THE PAGE DISPATCHES (onItemPush, onCommandClick): the
    // MindBox is no part of it. its text is not replaced by the command's, built-in commands skip
    // clearing the box (including recursive /_install and /push calls and fallthrough item creation,
    // whose deferred _on_create listeners snapshot '' at schedule time), and item-handled commands
    // leave the box's text and focus alone for empty/string returns (handleCommandReturn; not carried
    // into nested commands returned via { text, command: true }), so a draft in the box stays
    mindbox = true,
    quoted: string | null = null,
    installToken: string | null = null
  ) {
    if (mindbox) editorText = text // in case invoked without setting editorText
    const clearMindbox = () => {
      if (!mindbox) return
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange('')
    }
    const key = eventKey(e) // physical code, except a character on a remapped keycode
    window['_mindbox_event'] = e
    window['_mindbox_return'] = undefined // set on non-empty returns for MindBox.create
    if (cancelled) {
      if (key == 'Escape') {
        setTimeout(() => textArea(-1).blur()) // requires dispatch on chrome
        // clear command text since it does not trigger search/navigation and is rather useless without focus
        if (text.startsWith('/')) {
          lastEditorChangeTime = 0 // disable debounce even if editor focused
          onEditorChange('')
        }
      } else {
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange('')
      }
      return
    }
    // console.debug('onEditorDone', { text, e, cancelled, run, save, editing, attr, ignore_command, return_alerts })

    // reset history index, update entry 0 and unshift duplicate entry
    // NOTE: we do not depend on onEditorChange keeping entry 0 updated, even though it should
    // NOTE: if event (e) is missing, this is considered a "synthetic" call not added to history
    // NOTE: if new entry would be blank or same as previous, we do not create a new entry
    if (e) {
      sessionHistoryIndex = 0
      if (sessionHistory[0] != text.trim()) {
        if (sessionHistory.length == 0) sessionHistory = [text.trim()]
        else sessionHistory[0] = text.trim()
      }
      if (sessionHistory[0].trim() && (sessionHistory.length == 1 || sessionHistory[0] != sessionHistory[1]))
        sessionHistory.unshift(sessionHistory[0])
    }

    let time = Date.now() // default time is current, can be past if undeleting
    let clearLabel = false // force clear, even if text starts with tag
    if (editing == null) {
      // NOTE: for non-synthetic calls, default is to edit unless any 2+ modifiers are held
      //       (some modifier combinations, e.g. Ctrl+Alt, may be blocked by browsers)
      editing = e && (e.metaKey ? 1 : 0) + (e.ctrlKey ? 1 : 0) + (e.altKey ? 1 : 0) < 2
    }
    // disable running if Shift is held
    if (e?.shiftKey) run = false
    // force editing if text is empty
    // if (!text.trim()) editing = true

    // overload alert function to return alert message if return_alerts==true (useful for background commands)
    // also uses async _modal due to known issues with alert in ios (see assignment to window.alert)
    // should always be invoked as return alert(...)
    const alert = (msg, style = '') => {
      const was_focused = document.activeElement == textArea(-1)
      if (return_alerts)
        return msg // return alert message string
      else
        _modal_alert(
          style ? { content: literalText(msg), style } : literalText(msg),
          () => was_focused && textArea(-1).focus({ preventScroll: true })
        )
    }

    if (!ignore_command) {
      // the local proxy's per-host secret, provisioned once per browser profile (vault design
      // mind_task_agents 9.9): `/_proxy_secret <value>` stores it in this browser's local
      // storage, `/_proxy_secret` alone clears it; the fetch wrapper above sends it on every
      // same-origin /proxy/ request. the value is never echoed back
      if (/^\/_proxy_secret(\s|$)/.test(text.trim())) {
        const value = text.trim().slice('/_proxy_secret'.length).trim()
        if (value) localStorage.setItem(PROXY_SECRET_STORAGE_KEY, value)
        else localStorage.removeItem(PROXY_SECRET_STORAGE_KEY)
        return alert(value ? 'proxy secret stored for this browser profile' : 'proxy secret cleared')
      }
      if (/^\/_signin_trial(\s|$)/.test(text.trim())) {
        if (useNativeShellUi) return alert('/_signin_trial is not available in the native app.')
        if (fixed || isSharedOrigin(location.hostname)) return alert('/_signin_trial is not available on shared pages.')
        if (signedin) return alert('/_signin_trial is only available while signed out.')
        const arg = text.trim().slice('/_signin_trial'.length).trim()
        if (arg !== 'redirect' && arg !== 'own-popup' && arg !== 'off') {
          return alert(`/_signin_trial: ${signInTrialLabel || `default popup (${signInConfig.authDomain})`}. Usage: /_signin_trial redirect | own-popup | off`)
        }
        if (reloading || signingIn || signingOut || pageRecovering() || clearingFirestoreCache || firestore_shutdown_prompted || hasPendingUnloadWork()) {
          return alert('/_signin_trial: wait until sign-in, reload, recovery, edits, deletes, commands, or pushes finish.')
        }
        const mode: SignInParamValue | null = arg === 'off' ? null : arg
        const nextUrl = buildSignInTrialUrl(location.href, mode)
        if (mode && resolveSignInConfig(new URL(nextUrl), signInConfig.authDomain, isEmulatorLocation(location.hostname, location.port)).trial !== mode) {
          return alert('/_signin_trial: redirect and own-popup trials are only enabled on mind.page, olcan.com, and mindbox.io.')
        }
        replaceOrReloadSignInUrl(nextUrl)
        return
      }
      const pushCmd = parsePushCommand(text)
      if (pushCmd !== null) {
        if (pushCmd === 'invalid') return alert(PUSH_MESSAGES.invalidSyntax)
        if (!pushController.canUseBasicContext()) return alert(PUSH_MESSAGES.requiresApp)
        if (pushCmd === 'on') {
          if (!pushController.canEnrollNow()) return alert(PUSH_MESSAGES.requiresApp)
          clearMindbox()
          return (window['_mindbox_return'] = pushController.enable().then(msg => (msg ? alert(msg) : undefined), () => alert(PUSH_MESSAGES.enrollmentUnconfirmed)))
        }
        clearMindbox()
        const run = pushCmd === 'off' ? pushController.disableExplicit() : pushController.status()
        return (window['_mindbox_return'] = run.then(msg => (msg ? alert(msg) : undefined), () => alert(pushCmd === 'off' ? PUSH_MESSAGES.stopFailed : formatPushStatus('unknown', 'unverified'))))
      }
      const wakeTrialCmd = parseWakeTrialCommand(text)
      if (wakeTrialCmd !== null) {
        if (wakeTrialCmd === 'invalid') return alert(WAKE_TRIAL_MESSAGES.invalidSyntax)
        if (!wakeTrial || !isWakeTrialContext()) return alert(WAKE_TRIAL_MESSAGES.requiresApp)
        clearMindbox()
        const res = wakeTrialCmd === 'status' ? wakeTrial.status() : wakeTrial.setEnabled(wakeTrialCmd === 'on')
        return alert(res.status)
      }
      const hapticsCmd = parseHapticsCommand(removeZWSP(text))
      if (hapticsCmd !== null) {
        if (hapticsCmd === 'invalid') return alert(HAPTICS_MESSAGES.invalidSyntax)
        if (hapticsCmd === 'status') {
          const pref = readHapticsPreference(window)
          if (pref === null) return alert(HAPTICS_MESSAGES.readFailed)
          clearMindbox()
          return alert(pref === 'off' ? HAPTICS_MESSAGES.statusOff : HAPTICS_MESSAGES.statusOn)
        }
        if (!writeHapticsPreference(window, hapticsCmd)) return alert(HAPTICS_MESSAGES.writeFailed)
        clearMindbox()
        return alert(hapticsCmd === 'off' ? HAPTICS_MESSAGES.statusOff : HAPTICS_MESSAGES.statusOn)
      }
      switch (text.trim()) {
        case '/_clear_cache': {
          // clears local firestore cache (see client.ts) and reloads; clearing also shuts down firestore in
          // other open tabs or windows of this origin (they are prompted to reload, see firebase.onLog),
          // so we confirm first if any are open (see countOtherTabs)
          const clear = () =>
            clearFirestoreCache().then(cleared => {
              if (cleared) return reloadPage()
              _modal(`MindPage could not clear its local cache (see console) and will now reload.`, {
                confirm: 'Reload',
                background: 'confirm',
                onConfirm: () => reloadPage(),
              })
            })
          countOtherTabs().then(others => {
            if (!others) return clear()
            _modal(
              `${others} other tab${others > 1 ? 's' : ''} or window${others > 1 ? 's' : ''} of ${hostname} ` +
                `will stop syncing until reloaded if the cache is cleared now. Clear anyway?`,
              { confirm: 'Clear', cancel: 'Cancel', background: 'cancel', onConfirm: clear }
            )
          })
          return
        }
        case '/_signout': {
          if (!signedin) return alert('already signed out')
          requestSignOut()
          return
        }
        case '/_signin': {
          if (signedin) return alert('already signed in')
          signIn()
          return
        }
        case '/_reload': {
          void reloadOnRequest()
          return
        }
        case '/_scroller': {
          if (
            fixed ||
            isSharedOrigin(hostname) ||
            hasScrollerUrlVeto(location.hostname, location.search) ||
            !signedin ||
            anonymous ||
            user?.uid !== PUBLISHER_UID
          ) {
            return alert('/_scroller is only available in your own signed-in notebook.')
          }
          if (!user || !initialized || !processed || !headerScrolled || renderingVisibleItems || !window['_server_confirmed']) {
            return alert('/_scroller: wait until the notebook finishes loading and syncing.')
          }
          if (reloading || signingIn || signingOut || pageRecovering() || clearingFirestoreCache || firestore_shutdown_prompted) {
            return alert('/_scroller: wait until sign-in, reload, or recovery finishes.')
          }
          // Reuse reloadOnRequest's clean-branch predicate plus owed hidden-store saves: refuse rather than
          // offering a cancelable discard prompt or dropping a queued/in-flight store save.
          if (hasPendingUnloadWork()) {
            return alert('/_scroller: save edits and wait for pending saves, deletes, commands, or pushes before switching scroller.')
          }
          const bodyOverride = hasScrollerBodyOverride(location.search)
          const stale = staleScrollerItems(items)
          if (bodyOverride || stale.length > 0) {
            const reasons = [
              ...(bodyOverride ? [`?scroller=body overrides Page mode (open ${normalizeScopePath(location.pathname) ?? '/'} to resume)`] : []),
              ...(stale.length > 0 ? [`update ${stale.join(', ')} and reload before trying Page mode`] : []),
            ]
            const msg = `/_scroller: ${reasons.join('; ')}.`
            if (return_alerts || !hasScrollerPref(() => window.localStorage)) return alert(msg)
            clearMindbox()
            _modal(literalText(`${msg} Clear the saved Page preference here? This does not reload the page or discard edits.`), {
              confirm: 'Reset to Body',
              cancel: 'Cancel',
              background: 'cancel',
              trustedConfirm: true,
              onConfirm: () => !removeScrollerPref(() => window.localStorage) && _modal_alert('Could not clear the saved Page preference here. An earlier choice may still be active.'),
            })
            return
          }
          const written = writeScrollerInvite(() => window.sessionStorage, {
            now: Date.now(),
            pathname: location.pathname,
          })
          if (!written.ok || !written.raw) {
            return alert('/_scroller: could not write session storage for the trial invitation.')
          }
          const expectedRaw = written.raw
          const cleanup = () => {
            removeScrollerInviteIfMatch(() => window.sessionStorage, expectedRaw)
          }
          reloading_after_restore = true
          try {
            reloadPage(cleanup)
          } catch {
            return alert('/_scroller: reload could not start.')
          }
          return
        }
        case '/_count': {
          text = `${editingItems.length} items are selected`
          break
        }
        case '/_times': {
          if (editingItems.length == 0) return alert('/_times: no item selected')
          const item = items[editingItems[0]]
          // note updateTime and createTime are also available in firebase docs (not shapshots)
          text = new Date(item.time).toString()
          break
        }
        case '/_edit': {
          if (editingItems.length == 0) return alert('/_edit: no item selected')
          const item = items[editingItems[0]]
          _item(item.id).editable = true // set via _Item setter
          tick().then(() => textArea(item.index)?.focus())
          clearMindbox()
          return
        }
        case '/_unedit': {
          if (editingItems.length == 0) return alert('/_unedit: no item selected')
          const item = items[editingItems[0]]
          _item(item.id).editable = false // set via _Item setter
          clearMindbox()
          return
        }
        case '/_updates': {
          if (editingItems.length == 0) return alert('/_updates: no item selected')
          const item = items[editingItems[0]]
          if (!item.attr?.source)
            return alert(`/_updates: selected item ${item.name} was not installed via /_install command`)
          const attr = item.attr
          const history = attr.source.replace('/blob/', '/commits/')
          const installed_update = `https://github.com/${attr.owner}/${attr.repo}/commit/${attr.sha}`
          const max_updates_shown = 5
          const Octokit = window['Octokit']
          const token = (!isSharedOrigin(hostname) && localStorage.getItem('mindpage_github_token')) || null
          const github = token ? new Octokit({ auth: token }) : new Octokit()

          ;(async () => {
            try {
              let { data } = await github.repos.listCommits({ ...attr, sha: attr.branch, per_page: 100 })
              const time_ago = itemTimeString(new Date(data[0].commit.author.date).getTime(), true) + ' ago'
              // _prepend_ any updates for any embeds so that they are treated as updates to container item
              if (attr.embeds) {
                for (let embed of attr.embeds) {
                  const resp = await github.repos.listCommits({
                    ...attr,
                    path: embed.path,
                    sha: attr.branch,
                    per_page: 100,
                  })
                  const index = resp.data.findIndex(commit => commit.sha == embed.sha)
                  if (index >= 0) resp.data.length = index
                  const embed_source = `https://github.com/${attr.owner}/${attr.repo}/blob/${attr.branch}/${embed.path}`
                  for (let update of resp.data)
                    update.commit.message = `[${embed.path}](${embed_source}) ` + update.commit.message.trim()
                  data = resp.data.concat(data)
                }
              }
              if (data[0].sha == attr.sha) {
                // no updates!
                _modal(
                  `No updates available for [${attr.path}](${attr.source}).  \n` +
                    `[Last update](${installed_update}) (_installed_) was ${time_ago}.  \n` +
                    `See [history](${history}) for past updates.`
                )
              } else {
                // there are updates!
                const index = data.findIndex(commit => commit.sha == attr.sha)
                let update_count = index < 0 ? data.length + '+' : index
                update_count += update_count === 1 ? ' update' : ' updates'
                if (index >= 0) data.length = index
                _modal(
                  `${update_count} available for [${attr.path}](${attr.source}):  \n` +
                    data
                      .sort(
                        (a, b) => new Date(b.commit.author.date).getTime() - new Date(a.commit.author.date).getTime()
                      )
                      .slice(0, max_updates_shown)
                      .map(
                        update =>
                          `- [${update.sha.slice(0, 7)}](${update.html_url}) ${update.commit.message.trim()}  \n`
                      )
                      .join('') +
                    (data.length > max_updates_shown ? `- ... +${data.length - max_updates_shown} more  \n` : '') +
                    '\n' +
                    `Last [installed update](${installed_update}) was ${time_ago}.  \n` +
                    `See [history](${history}) for all updates.`
                )
              }
            } catch (e) {
              console.error(e)
            }
          })()

          clearMindbox()
          return
        }
        case '/_dependencies': {
          if (editingItems.length == 0) return alert('/_dependencies: no item selected')
          if (editingItems.length > 1) return alert('/_dependencies: too many items selected')
          text = items[editingItems[0]].depsString
          clearLabel = true
          break
        }
        case '/_dependents': {
          if (editingItems.length == 0) return alert('/_dependents: no item selected')
          if (editingItems.length > 1) return alert('/_dependents: too many items selected')
          text = items[editingItems[0]].dependentsString
          clearLabel = true
          break
        }
        case '/_backup': {
          if (readonly) return
          // ENCRYPTED accounts back up through the SAME encrypted, fenced seam as every other
          // history publication (review 93 §3): the old form wrote raw item.text to history,
          // bypassing encryptItem and every fence — an explicit plaintext copy of the whole
          // account. anonymous AND explicitly shared items remain clear by design, and
          // encryptItem already passes both through unchanged
          let added = 0
          items.forEach(item => {
            void (async () => {
              const payload: Record<string, any> = await encryptItem({
                time: item.time,
                text: item.text,
                attr: _.cloneDeep(item.attr),
              })
              fenceV1Item(payload)
              await addDoc(collection(getFirestore(firebase), 'history'), {
                item: item.savedId ?? item.id,
                user: user.uid,
                ...payload,
                saved_at: serverTimestamp(),
              })
              lastChangeController.onHistoryStored(item.id, item.savedId ?? item.id)
              console.debug(`added ${++added} of ${items.length} items to history`)
            })().catch(console.error)
          })
          return
        }
        case '/_welcome': {
          getDoc(doc(collection(getFirestore(firebase), 'items'), 'QbtH06q6y6GY4ONPzq8N'))
            .then(doc => _create(doc.data().text))
            .catch(console.error)
          clearMindbox()
          return
        }
        case '/_tweet': {
          if (editingItems.length == 0) return alert('/_tweet: no item selected')
          if (editingItems.length > 1) return alert('/_tweet: too many items selected')
          let item = items[editingItems[0]]
          location.href = 'twitter://post?message=' + encodeURIComponent(item.text)
          return
        }
        case '/_duplicate': {
          if (editingItems.length == 0) return alert('/_duplicate: no item selected')
          if (editingItems.length > 1) return alert('/_duplicate: too many items selected')
          let item = items[editingItems[0]]
          time = item.time
          text = item.text
          editing = true
          run = false // do not run duplicate (even on cmd+enter)
          break
        }
        case '/_undelete': {
          if (deletedItems.length == 0) return alert('/_undelete: nothing to undelete (in this session)')
          // NOTE: undelete command does NOT restore item id and associated history in firebase or github
          time = deletedItems[0].time
          attr = deletedItems[0].attr
          text = deletedItems[0].text
          deletedItems.shift()
          editing = false
          run = false // do not run undeleted item (even on cmd+enter)
          break
        }
        case '/_invert': {
          inverted = !inverted
          localStorage.setItem('mindpage_inverted', inverted ? 'true' : 'false')
          clearMindbox()
          return
        }
        case '/_green_screen': {
          window['_green_screen'] = green_screen = !green_screen
          localStorage.setItem('mindpage_green_screen', green_screen ? 'true' : 'false')
          return
        }
        default: {
          if (text.match(commandRegex)) {
            // NOTE: text is untrimmed, so no whitespace before /
            const cmd = text.match(commandRegex)[0]
            // the editor's textarea holds an AUGMENTED value (src/zwsp.ts: zero-width spaces inside
            // long url runs so they can wrap); every save path strips them, and so does a command's
            // argument list: `/wiki_links vscode-insiders://olcan.auto-open-obsidian/file` once
            // reached its handler with a U+200B after `olcan.`, `auto-open-` and `obsidian/`, and
            // the editor launched by that url never saw a valid extension id (2026-09-26)
            const raw_args = removeZWSP(text).replace(commandRegex, '').trim()
            let args = raw_args.replace(/[`\\$]/g, '\\$&')
            // for commands we provide whitespace-split args as additional arguments
            const cmd_args = [args, ...args.split(/\s+/)].map(arg => `\`${arg}\``)

            if (cmd == '/device') {
              // name this browser profile's device for the instances listing (the #status item):
              // kept in localStorage (shared by every tab of this origin in the profile) and sent
              // with every instance update, the next one at once; without a name, cleared
              const device_name = text.replace(commandRegex, '').trim().slice(0, 64) // the raw name, unescaped, bounded
              if (device_name) localStorage.setItem('mindpage_device_name', device_name)
              else localStorage.removeItem('mindpage_device_name')
              instance.device_name = device_name || null
              updateInstance()
              clearMindbox()
              return
            } else if (cmd == '/_zoom') {
              if (raw_args) {
                const parsed = parseZoomValue(raw_args)
                if (!parsed)
                  return alert(
                    `/_zoom: invalid zoom '${raw_args.replace(/\s+/g, ' ')}' (expected a number from 0.25 to 4 or a percentage from 25% to 400%, e.g. 0.85 or 85%)`
                  )
                localStorage.setItem('mindpage_zoom', parsed.text)
                zoom = parsed // will affect next checkLayout call
              } else {
                localStorage.removeItem('mindpage_zoom')
                zoom = null // will affect next checkLayout call
              }
              clearMindbox()
              return
            } else if (cmd == '/_caret' && (raw_args == 'on' || raw_args == 'auto' || raw_args == 'off') && canUseOwnCaret()) {
              clearMindbox()
              setOwnCaret(raw_args)
              saveOwnCaret(raw_args)
              return
            } else if (cmd == '/_narrate') {
              narrating = !narrating
              if (narrating) {
                localStorage.setItem('mindpage_narrating', args)
                localStorage.setItem('mindpage_green_screen', 'true')
                window['_green_screen'] = green_screen = true
              } else {
                const video = document.querySelector('#webcam-video') as HTMLVideoElement
                if (video) {
                  ;(video.srcObject as any)?.getTracks().forEach(track => track.stop())
                  video.srcObject = null
                }
                localStorage.removeItem('mindpage_narrating')
              }
              clearMindbox()
              return
            } else if (cmd == '/_example') {
              getDocs(
                query(
                  collection(getFirestore(firebase), 'items'),
                  where('user', '==', 'anonymous'),
                  orderBy('time', 'desc')
                )
              )
                .then(examples => {
                  console.log(`/_example: retrieved ${examples.docs.length} example items`)
                })
                .catch(console.error)
              return
            } else if (cmd == '/_gc') {
              // explicit maintenance deletion of orphaned hidden global_store_* records (design:
              // notes/design/mind_page_hidden_gc.md in the vault repo; reviews 129-131).
              // GUARANTEE: execute-time evidence plus per-target transactional IDENTITY — the
              // transaction skips any target whose identity is no longer established (changed
              // name, hidden->visible, unclassifiable plaintext, or a different owner uid); a
              // same-id same-name content replacement remains the exact previewed target and is
              // DELETED. NOT owner-absence atomicity at the server commit. the residual, by
              // race (review 132 §2.1): (a) exact old-owner-id recreation (out-of-band tooling
              // only — app paths mint new ids) revalidates the old store, which is still
              // deleted; (b) a different-id same-name hidden create (ordinary persistence or
              // tooling) SURVIVES /_gc; (c) a same-id same-name hidden update from a stale/live
              // owner session (hidden_persistence updateDoc) CAN be deleted with its new
              // payload — when it commits before the successful transaction read or is observed
              // on a retry; if /_gc commits first the update fails and persistence may recover
              // via a fresh create. no additional pre-delete read by itself closes the commit
              // window; a scan-derived fingerprint carried into the transaction could fence (c)
              // but not (a) or (b) — those need a server-side conditional operation. the
              // accepted policy deliberately chooses neither.
              // owner-accepted (2026-08-29, informed of all three races) for this
              // manual, preview-confirmed command, run with other writing sessions quiescent.
              // the reporter's report-only contract is unchanged; this is the explicit
              // maintenance path it reserves.
              // DUPLICATE HIDDEN RECORDS (§9; the owner answered yes on 2026-12-12 to removal with
              // the window check as a safety net and their own preparation as the condition): a
              // duplicated name is still excluded from orphan collection in that run, and differing
              // copies are named and left alone. an identical larger-id copy is a target only when
              // neither parsed value holds an unsafe integer (|n| >= 2^53), that copy itself
              // carries a finite numeric write time, this window's canonical holder does not
              // conflict (a pending create, an adopt_id, or id != smallestId keeps the whole group;
              // no holder is no conflict), and ONE server read of the principal's instance records
              // since the smallest eligible copy's time minus ALIVE_MARGIN finds no relevant other
              // window seen within LIVE for any eligible copy of the group (upper bound
              // max(row.time, kept.time) + START_MARGIN, or unbounded when kept has no finite time;
              // lower bound row.time - ALIVE_MARGIN; a failed instances read keeps those groups
              // without failing the orphan path). after the instance read, liveness, hidden
              // authority and this window's canonical holders are rechecked. the window check is a
              // safety net and CANNOT find every window using a removed copy: the confirmation
              // always states the required preparation (pause edits and other writers; open
              // MindPage online with this account in every browser profile on each device; wait for
              // all saves to reach the server; close the other windows, reload this one and wait
              // for current server data) and lists older relevant windows as hints. execution
              // reads again and acts only on previewed targets whose (id, name, keptId) still match
              // and whose execution hint windows were all listed for that target in preview. each
              // removal is ONE two-document transaction reading both target and kept record before
              // any write (gcDeleteExtra -> gcExtraDeleteDecision), also skipping if the target's
              // write time changed or went missing. GUARANTEE: only the equality of the two parsed
              // server values at the commit, with a smaller record of that name present.
              clearMindbox()
              return (window['_mindbox_return'] = (async () => {
                // ONE liveness predicate for the whole command: the component-level `anonymous`
                // flag IS this app's anonymous mode, and the captured principal must still be
                // signed in at every boundary — turn entry, post-scan, and pre-transaction
                if (readonly || anonymous || !user?.uid) return alert(`${cmd} requires a signed-in owner`)
                const principal = user.uid
                const live = () => !readonly && !anonymous && user?.uid === principal
                const errmsg = (e: unknown) => (e instanceof Error ? e.message : String(e))
                const db = getFirestore(firebase)
                const acquire = async (): Promise<{
                  candidates: GcTarget[]
                  targets: GcDuplicateTarget[]
                  left: GcKeptDuplicate[]
                }> => {
                  const { candidates, duplicatePlan } = await acquireGcCandidates(principal, live, {
                    includeDuplicates: true,
                  })
                  if (!duplicatePlan || duplicatePlan.minTime === null) {
                    return { candidates, targets: [], left: duplicatePlan?.kept ?? [] }
                  }
                  const now = Date.now()
                  let instancesRead: GcInstancesRead
                  try {
                    const snap = await getDocsFromServer(
                      query(
                        collection(db, 'instances'),
                        where('user', '==', principal),
                        where('update_time', '>=', duplicatePlan.minTime - ALIVE_MARGIN),
                        orderBy('update_time', 'desc')
                      )
                    )
                    instancesRead = {
                      ok: true,
                      instances: snap.docs.map(d => {
                        const data = d.data()
                        return {
                          id: d.id,
                          init_time: data.init_time,
                          update_time: data.update_time,
                          device_name: data.device_name,
                        }
                      }),
                    }
                  } catch (e) {
                    console.warn(`${cmd} instance records read failed:`, e)
                    instancesRead = { ok: false }
                  }
                  if (!live()) throw new Error('principal changed or signed out')
                  if (!hiddenAuthorityUsable()) throw new Error('hidden-index authority was lost during the scan')
                  const postHolders = canonicalHolders(hiddenIndex())
                  const { targets, left } = gcResolveDuplicateWindows(duplicatePlan, instancesRead, {
                    selfInstanceId: instanceId || null,
                    now,
                    holderFor: name => postHolders.get(name),
                  })
                  return { candidates, targets, left }
                }
                // phase-local failure handling (review 130 §2.4): an acquisition failure BEFORE
                // any transaction reports that nothing was deleted; transaction failures below
                // belong in the settled outcome summary instead
                let preview: { candidates: GcTarget[]; targets: GcDuplicateTarget[]; left: GcKeptDuplicate[] }
                try {
                  preview = await acquire()
                } catch (e) {
                  console.error(`${cmd} preview scan failed:`, e)
                  return alert(`${cmd}: no conclusive corpus (${errmsg(e)}); nothing was deleted — retry or reload`)
                }
                if (!live()) return alert(`${cmd}: principal changed; nothing was deleted`)
                const previewCount = preview.candidates.length + preview.targets.length
                if (!previewCount) return alert(formatGcEmptyAlert(cmd, preview.left))
                await _modal_close() // close/cancel all modals
                const confirmed = await _modal({
                  content: formatGcPreview(preview.candidates, {
                    targets: preview.targets,
                    left: preview.left,
                  }),
                  confirm: 'Delete',
                  cancel: 'Cancel',
                  background: 'cancel', // destructive: background click cancels
                  style: 'max-height: calc(100vh - 20px); max-height: calc(100dvh - 20px); overflow-y: auto',
                })
                if (!confirmed) return
                // the modal authorized an EXACT preview: recompute inside a second turn (and a
                // second instances read) and target only the exact (id, name) intersection for
                // orphans and the exact (id, name, keptId, hint-window subset) intersection for
                // identical duplicate targets
                let orphanTargets: GcTarget[]
                let duplicateTargets: GcDuplicateTarget[]
                let executionLeft: GcKeptDuplicate[]
                try {
                  const execution = await acquire()
                  orphanTargets = gcIntersect(preview.candidates, execution.candidates)
                  duplicateTargets = gcIntersectDuplicates(preview.targets, execution.targets)
                  executionLeft = execution.left
                } catch (e) {
                  console.error(`${cmd} execution scan failed:`, e)
                  return alert(`${cmd}: no conclusive corpus (${errmsg(e)}); nothing was deleted — retry`)
                }
                if (!live()) return alert(`${cmd}: principal changed; nothing was deleted`)
                // previewed targets the recomputation no longer classifies are preview-time
                // skips (e.g. an owner restored, a kept copy gone, a window seen within LIVE or an
                // unlisted hint window appearing while the modal was open); transaction-time
                // identity/equality failures join them below
                const skipped: (GcTarget | GcDuplicateTarget)[] = [
                  ...preview.candidates.filter(p => !orphanTargets.some(t => t.id === p.id && t.name === p.name)),
                  ...preview.targets.filter(p => !duplicateTargets.some(t => sameDuplicateTargetIdentity(t, p))),
                ]
                const actions: (
                  | { kind: 'orphan'; target: GcTarget }
                  | { kind: 'extra'; target: GcDuplicateTarget }
                )[] = [
                  ...orphanTargets.map(target => ({ kind: 'orphan' as const, target })),
                  ...duplicateTargets.map(target => ({ kind: 'extra' as const, target })),
                ]
                const outcomes = await Promise.allSettled(
                  actions.map(action =>
                    action.kind == 'orphan'
                      ? gcDeleteExact(db, action.target, principal)
                      : gcDeleteExtra(db, action.target, principal)
                  )
                )
                const deleted: (GcTarget | GcDuplicateTarget)[] = []
                const failed: string[] = []
                outcomes.forEach((outcome, i) => {
                  const target = actions[i].target
                  if (outcome.status != 'fulfilled')
                    return void failed.push(`${target.name} (${target.id}): ${errmsg(outcome.reason)}`)
                  if (outcome.value == 'deleted') deleted.push(target)
                  else skipped.push(target) // 'revalidated' or 'gone': identity or equality not established
                })
                // ledger: deleted records are definitively absent — listener removal clears only
                // indexed records, which startup orphans and quarantined duplicates never were.
                // (a target that DISAPPEARED before its transaction read answers 'gone': the rules
                // answer the read of a missing document since 2026-12-03. counted with the skipped,
                // not cleared)
                const absent = new Set(deleted.map(t => t.id))
                hiddenItemsInvalid = (hiddenItemsInvalid ?? []).filter(entry => !absent.has(entry.wrapper.id))
                const summary = formatGcSummary(cmd, {
                  deleted: deleted.length,
                  previewed: previewCount,
                  skipped: skipped.length,
                  duplicates: executionLeft.length,
                  failed,
                })
                console.warn(summary, {
                  deleted,
                  skipped,
                  ...(executionLeft.length ? { duplicates: executionLeft } : {}),
                })
                return alert(summary)
              })())
            } else if (cmd == '/_rename') {
              // `/_rename #tag #new_tag` renames a tag in every item: the tag itself and every tag
              // nested under it (`#tag/x` becomes `#new_tag/x`), in the hidden form too (`#_tag`),
              // where the index reads a tag (src/tag_rename.ts, which also says where the two can
              // differ: not a longer look-alike, not code, not an inert region; a relative `#/x`
              // stays as written), after
              // ONE confirmation naming the count and the first names (as deleteSubtree's), and the
              // labels the rename would leave on more than one item. a cancel changes nothing and
              // keeps the command in the box; confirmed, each item is written as an edit of its
              // whole text (write: the save and its history row are queued, the change hooks run)
              // with its time kept, so no item gets a fresh edit time (a renamed label can still
              // regroup it), and the box is cleared. a write that is declined (write's question
              // before a large whole-item write) is not reported, and a partly done rename is not undone by entering the
              // command again: with the new tag under the old one (`#a` to `#a/b`), a second run
              // renames the items the first already changed
              // the raw arguments (`args` above is escaped for a handler's template literal)
              const [from, to, ...more] = removeZWSP(text).replace(commandRegex, '').trim().split(/\s+/)
              if (!to || more.length) return alert(`usage: ${cmd} #tag #new_tag`)
              const invalid = [from, to].find(tag => !renamableTag(tag))
              if (invalid) return alert(`${cmd}: invalid tag '${invalid}' (expected a visible absolute tag like #tag)`)
              // a shared view holds a part of the account: renaming there would leave the tag in two forms
              if (fixed) return alert('can not rename tags when viewing shared items')
              const affected = items.filter(item => renameTag(item.text, from, to) != item.text)
              if (!affected.length) return alert(`${cmd}: nothing to rename (no item would change)`)
              // a write replaces an open editor's text and is not saved until the editor closes
              // (write's skip_save): the text typed there would be lost and the rename left unsaved
              const editing = affected.filter(item => item.editing).map(item => item.name)
              if (editing.length) return alert(`${cmd}: can not rename while editing ${editing.join(', ')}`)
              // the items whose own label is renamed first, then by name; ten of a longer list, as deleteSubtree's
              const listed = (names: string[]) =>
                names.slice(0, 10).map(name => `\`${name}\``).join('\n') +
                (names.length > 10 ? `\n... (${names.length - 10} other${names.length == 11 ? '' : 's'})` : '')
              const names = _.sortBy(affected, [item => renamedTag(item.label, from, to) == item.label, 'name']).map(
                item => item.name
              )
              const conflicts = renameConflicts(items.map(item => item.label), from, to)
              const ids = affected.map(item => item.id)
              // (the rename and the query's clear are the command's, the user's: their intent is captured here,
              // before the dialog's wait, whose Enter answers from a timer, see userInput)
              const apply = carryInput(() => {
                // the previewed items that are still here, each renamed from the text it has NOW: a
                // change that arrived while the dialog was open is kept, never overwritten by the preview
                for (const id of ids) {
                  const index = indexFromId.get(id)
                  if (index === undefined) continue // deleted meanwhile
                  const renamed = renameTag(items[index].text, from, to)
                  if (renamed != items[index].text) _item(id).write(renamed, '' /* whole item */, { keep_time: true })
                }
                clearMindbox()
              })
              return (window['_mindbox_return'] = (async () => {
                await _modal_close() // close/cancel all modals
                const confirmed = await _modal({
                  content:
                    `Rename \`${from}\` to \`${to}\` in ${ids.length} item${ids.length == 1 ? '' : 's'}?\n\n` +
                    listed(names) +
                    (conflicts.length ? `\n\nMultiple items would be labeled:\n` + listed(conflicts) : ''),
                  confirm: 'Rename',
                  cancel: 'Cancel',
                  background: 'cancel', // changes many items: background click cancels
                })
                if (!confirmed) return
                apply()
              })())
            } else if (cmd == '/_watch') {
              if (hostname != 'localhost') return alert(`/_watch: can not watch on ${hostname}`)
              let [name, file] = args.split(/\s+/)
              if (!name || !file) return alert(`usage: ${cmd} name file`)
              // look up item
              const item = _item(name)
              if (!item) return alert(`${cmd}: item '${name}' missing or ambiguous`)
              ;(async () => {
                try {
                  // look up file
                  const resp = await fetch(`/file/${file}`)
                  if (!resp.ok) return alert(`${cmd}: failed to fetch file '${file}'`)
                  const text = await resp.text()
                  if (text != item.text) return alert(`${cmd}: contents of file ${file} does not match item ${name}`)
                  console.debug(`watching file ${file} for item ${name} ...`)
                  item.dispatch_task(
                    `${cmd} ${file}`,
                    async () => {
                      const resp = await fetch(`/file/${file}`)
                      if (!resp.ok) {
                        console.error(`${cmd}: failed to fetch file '${file}'`)
                        return
                      }
                      const text = await resp.text()
                      if (text != item.text) {
                        console.debug(`detected changes to ${file} for item ${name}`)
                        item.write(text, '')
                      }
                    },
                    0,
                    1000
                  )
                } catch (e) {
                  console.error(`${cmd}: failed to read file ${file}: ` + e)
                  return alert(`${cmd}: failed to read ${file}: ` + e)
                }
              })()
              clearMindbox()
              return
            } else if (cmd == '/_install' || cmd == '/_update') {
              const updating = cmd == '/_update'
              // parse dependents in suffix separated using <-
              // (used below to avoid following cyclic dependencies)
              let dependents = []
              if (args.includes('<-')) {
                dependents = args
                  .substring(args.indexOf('<-'))
                  .split('<-')
                  .map(s => s.trim())
                  .filter(s => s)
                args = args.substring(0, args.indexOf('<-')).trim()
              }

              // install item from specified github source
              let [path, repo, branch, owner, token] = args.split(/\s+/)
              if (!repo) repo = DEFAULT_INSTALL_REPO
              if (!branch) branch = 'master'
              if (!owner) owner = DEFAULT_INSTALL_OWNER
              // NOT read on the isolated shared origin: a github token stored there by one
              // owner's page would be readable by the next owner's code (see itemStore); an
              // in-memory installToken from item code or recursive installs is ignored there too
              if (!token && !isSharedOrigin(hostname))
                token = installToken || localStorage.getItem('mindpage_github_token')
              if (!token) token = null // no token, use unauthenticated client
              if (!path) return alert(`usage: ${cmd} path [repo branch owner token]`)
              // drop optional leading slash in paths for consistency
              if (path.startsWith('/')) path = path.substring(1)
              if (path.startsWith('/')) return alert(`invalid path '${path}'`)
              // if path is specified as #label, extract path from named item
              // note path==label is not required in general, indeed labels could be missing or non-unique
              // however path==label is required for dependencies (see below) so their paths can be inferred
              let label
              if (path.startsWith('#')) {
                label = path
                if (idsFromLabel.get(label.toLowerCase())?.length > 1)
                  return alert(`can not update multiple items labeled ${label}`)
                else if (!_exists(label)) return alert(`missing item ${label}`)
                path = _item(label).attr.path
              }
              // check file extension in path
              // default (and preferred) extension is .md for installable items
              // .markdown is also supported but preferred more for sync/backup/export purposes
              if (!path.includes('.')) path += '.md'
              else if (!path.endsWith('.md') && !path.endsWith('.markdown'))
                return alert(`${cmd}: invalid file extension in path '${path}'`)

              // distinguish "root" vs dependency installation
              // we use a global 'installing' flag, which MUST be reset on return by root
              // any returns below should be for non-root only, or inside a try/finally block
              const root = !installing // root (vs dependency) installation
              installing = true // set to false in finally block of root command

              // if root command, initialize dependency set to de-duplicate indirect dependencies
              // otherwise add the dependency set, or cancel if already added
              if (root) installed_dependencies = new Set()
              else {
                if (installed_dependencies.has(path)) {
                  console.debug(`${cmd}: skipping already-${updating ? 'updated' : 'installed'} dependency at ${path}`)
                  clearMindbox()
                  // note item label is dependency path minus default .md suffix
                  return _item('#' + path.replace(/\.md$/, '')) // return dependency
                }
                installed_dependencies.add(path)
              }

              const Octokit = window['Octokit']
              const start = Date.now()

              // clear command and return promise for processing ...
              clearMindbox()
              return (window['_mindbox_return'] = (async () => {
                let failure: string | null = null
                try {
                  // if no token, prompt for it, also mentioning rate limits
                  if (!token) {
                    await _modal_close() // close/cancel all modals
                    token = await _modal({
                      content: `MindPage needs your [Personal Access Token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/creating-a-personal-access-token) to install or update items from GitHub. Token is required even for public repos to avoid strict rate limits imposed on token-free access by GitHub.`,
                      confirm: 'Use Token',
                      cancel: 'Cancel',
                      input: '',
                      password: false,
                    })
                    if (token && !isSharedOrigin(hostname)) localStorage.setItem('mindpage_github_token', token)
                    // else token = null // no token, use unauthenticated client
                    else return // cancelled
                  }
                  const github = token ? new Octokit({ auth: token }) : new Octokit()
                  // NOTE: force-closing modals is especially important since install/update can be invoked recursively for dependencies ...
                  await _modal_close() // close/cancel all modals
                  _modal({
                    content:
                      (updating ? 'Updating' : 'Installing') + ` ${literalText(updating && label ? label : path)} ...`,
                    background: 'block',
                  })
                  // retrieve commit sha (allows comparison to later versions)
                  const {
                    data: [{ sha = 0 } = {}],
                  } = await github.repos.listCommits({
                    owner,
                    repo,
                    sha: branch,
                    path,
                    per_page: 1,
                  })
                  if (!sha) throw new Error(`${cmd}: missing commit for ${path}`)
                  // retrieve text at this commit sha
                  const { data } = await github.repos.getContent({ owner, repo, ref: sha, path })
                  let text = decode_base64(data.content)

                  // parse label from text
                  // if path was specified as #label, then parsed label must match
                  const parsed_label = parseLabel(text)
                  if (label && label != parsed_label) {
                    throw new Error(
                      `${cmd}: parsed label '${parsed_label}' for ${path} does not match specified label '${label}'`
                    )
                  }
                  // if installing/updating a dependency, then specified path (minus default suffix .md) must match parsed label
                  if (dependents.length && parsed_label.slice(1) + '.md' != path) {
                    throw new Error(
                      `${cmd}: parsed label '${parsed_label}' is invalid for dependency at ${path} for dependents ${dependents.join(
                        ' <- '
                      )}`
                    )
                  }
                  label = parsed_label
                  // if updating, label must uniquely match an existing (named) item
                  if (updating) {
                    if (!label) throw new Error(`${cmd}: could not determine item name for update from ${path}`)
                    else if (idsFromLabel.get(label.toLowerCase())?.length > 1)
                      throw new Error(`${cmd}: found multiple items labeled ${label}, can not update from ${path}`)
                    else if (!_exists(label)) throw new Error(`${cmd}: missing item ${label} to update from ${path}`)
                  }

                  const attr = {
                    sha,
                    editable: false,
                    pushable: false,
                    source: `https://github.com/${owner}/${repo}/blob/${branch}/${path}`,
                    path,
                    repo,
                    branch,
                    owner,
                    embeds: null, // may be filled in below
                    shared: null, // used separately for sharing
                  }

                  // extract embed paths
                  let embeds = []
                  for (let [m, sfx] of text.matchAll(/(?:^|\n) *```\S+:(\S+?)\n(.*?)\n```/gs))
                    if (sfx.includes('.')) embeds.push(resolve_embed_path(sfx, attr))
                  // fetch embed text and latest commit sha
                  let embed_text = {}
                  for (let path of _.uniq(embeds)) {
                    try {
                      const {
                        data: [{ sha = 0 } = {}],
                      } = await github.repos.listCommits({
                        owner,
                        repo,
                        sha: branch,
                        path,
                        per_page: 1,
                      })
                      if (!sha) throw new Error(`${cmd}: missing commit for embed ${path}`)
                      const { data } = await github.repos.getContent({
                        owner,
                        repo,
                        ref: sha,
                        path,
                      })
                      embed_text[path] = decode_base64(data.content)
                      attr.embeds = (attr.embeds ?? []).concat({ path, sha })
                    } catch (e) {
                      throw _.assign(new Error(`failed to embed '${path}'; error: ${e}`), { cause: e })
                    }
                  }
                  // replace embed block body with embed contents
                  text = text.replace(/((?:^|\n) *)```(\S+):(\S+?)\n(.*?)\n```/gs, (m, mpfx, pfx, sfx, body) => {
                    if (sfx.includes('.')) {
                      const path = resolve_embed_path(sfx, attr)
                      // store original body in attr.embeds to allow item to be edited and pushed back
                      // note if same path is embedded multiple times, only the last body is retained
                      attr.embeds.find(e => e.path == path).body = body
                      return mpfx + '```' + pfx + ':' + sfx + '\n' + embed_text[path] + '\n```'
                    }
                    return m
                  })

                  // install missing dependencies based on item text
                  // all tags (not just hidden tags) are considered dependencies
                  // dependency paths MUST match the (resolved) hidden tags
                  if (label) {
                    const deps = resolveTags(
                      label,
                      parseTags(text).all.filter(t => t != label && !isSpecialTag(t))
                    )
                    const installDep = async dep => {
                      if (_exists(dep)) return // already installed
                      const dep_path = dep.slice(1) // path assumed same as tag
                      if (!dep_path || dep_path.startsWith('/'))
                        // guard empty dep_path (e.g. #_ or #// resolving to '#') and leading '/'
                        throw new Error('invalid dependency path: ' + dep_path)
                      // skip circular dependencies
                      if (dependents.includes(dep)) {
                        console.debug(`${cmd}: skipping circular dependency ${dep} for ${label}`)
                        return
                      }
                      console.debug(`installing dependency ${dep} for ${label} ...`)
                      const command = `/_install ${dep_path} ${repo} ${branch} ${owner} <- ${[
                        label,
                        ...dependents,
                      ].join(' <- ')}`
                      const dep_item = await onEditorDone(
                        command,
                        null,
                        false,
                        false,
                        true,
                        null,
                        null,
                        false,
                        true,
                        mindbox,
                        null,
                        token
                      )
                      if (!dep_item || typeof dep_item == 'string') {
                        throw new Error(
                          `${cmd}: failed to install dependency ${dep} for ${label}` +
                            (typeof dep_item == 'string' ? `: ${dep_item}` : '')
                        )
                      } else if (dep_item.name.toLowerCase() != dep.toLowerCase()) {
                        // name/path consistency should be enforced by _install
                        throw new Error(
                          `${cmd}: invalid name ${dep_item.name} for installed dependency ${dep} of ${label}`
                        )
                      }
                    }
                    for (const dep of deps) await installDep(dep)
                    // resolve the autodep parent only AFTER ordinary dependencies settle: they can
                    // make a shorter autodep ancestor local, changing the decision
                    const parent = await installTimeAutodepParent(github, { owner, repo, branch, path }, label, text)
                    if (parent && !_exists(parent)) await installDep(parent)
                  }

                  // replace existing item or create new item
                  let item // item being updated/installed
                  if (label && _exists(label, false /*allow_multiple*/)) {
                    // confirm replacement if installing
                    if (!updating) {
                      await _modal_close() // close/cancel all modals
                      const replace = await _modal({
                        content: `Replace existing ${literalText(label)}?`,
                        confirm: 'Replace',
                        cancel: 'Cancel',
                        background: 'cancel',
                      })
                      if (!replace) {
                        console.warn(`cancelled installation of ${path} due to existing item ${label}`)
                        return
                      }
                    }
                    item = _item(label)
                    // confirm if updating "pushable" item w/ unpushed changes
                    if (updating && item.pushable && item.text != text) {
                      await _modal_close() // close/cancel all modals
                      const overwrite = await _modal({
                        content: `Overwrite unpushed changes in ${item.name}?`,
                        confirm: 'Overwrite',
                        cancel: 'Cancel',
                        background: 'cancel',
                      })
                      if (!overwrite) {
                        console.warn(`cancelled update of ${path} due to unpushed changes in ${item.name}`)
                        return
                      }
                    }
                    // maintain editable & shared flags before replacing attr (pushable is transient)
                    attr.editable = item.editable
                    attr.shared = _.cloneDeep(item.shared)
                    const prev_attr = __item(item.id).attr
                    __item(item.id).attr = attr
                    if (!item.write(text, '')) {
                      __item(item.id).attr = prev_attr
                      throw new Error(`the large write to ${item.name} was declined. The item was not replaced.`)
                    }
                  } else {
                    item = _create(text, {}, attr)
                  }

                  // wait for dom update
                  await update_dom()

                  // invoke _on_install(item)|_on_update(item) if defined as function
                  // (asked of the item's RECORD: `item` here is its _Item handle, whose debug()
                  // logging method itemDefinesFunction would read as the record's debug flag
                  // and answer no for every item, as it did until 2026-11-15)
                  if (!updating) {
                    if (itemDefinesFunction(__item(item.id), '_on_install')) {
                      Promise.resolve(
                        _item(item.id).eval(`_on_install(_item('${item.id}'))`, {
                          trigger: 'install',
                          async: item.deepasync, // run async if item is async or has async deps
                          async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                        })
                      ).catch(e => {}) // already logged
                    }
                  } else {
                    if (itemDefinesFunction(__item(item.id), '_on_update')) {
                      Promise.resolve(
                        _item(item.id).eval(`_on_update(_item('${item.id}'))`, {
                          trigger: 'update',
                          async: item.deepasync, // run async if item is async or has async deps
                          async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                        })
                      ).catch(e => {}) // already logged
                    }
                  }

                  // reset editability to discourage editing after updating to remote state
                  item.editable = false

                  // log completion and return item to indicate successful install/update
                  console.debug(
                    (updating ? 'updated' : 'installed') + ` ${path} (${item.name}) in ${Date.now() - start}ms`
                  )

                  // start watching repo path (if not already being watched) for newly installed item
                  if (!updating) watchLocalRepo(item.attr.repo)

                  // if this is root command, finalize modals & trigger push if needed
                  if (root) {
                    // if item was marked pushable and #pusher is missing, we clear it here since /_update is an explicit manual operation analogous to update_item() of #updater, which presumably set the flag; otherwise we /push the item below and let #pusher clear the flag
                    if (item.pushable && !_exists('#pusher')) _item(item.id).pushable = false // set via _Item setter

                    await _modal_close() // close/cancel all modals
                    await _modal({
                      content: `${updating ? 'Updated' : 'Installed'} ${item.name}`,
                      confirm: 'OK',
                      background: 'confirm',
                    })

                    if (item.pushable && _exists('#pusher')) onEditorDone('/push ' + item.name, null, false, false, true, null, null, false, false, mindbox)

                    // ask about reloading for changes to init/welcome items ...
                    const reload_items = items.filter(i => i.shouldReload).map(i => i.name)
                    if (reload_items.length) {
                      const s = reload_items.length > 1 ? 's' : ''
                      const ns = reload_items.length > 1 ? '' : 's'
                      const reload = await _modal({
                        content: `MindPage recommends reloading page for ${
                          reload_items.length
                        } new (or updated) item${s} that contain${ns} [init](https://mindbox.io/#features/_init) or [welcome](https://mindbox.io/#features/_welcome) code: ${reload_items.join(
                          ', '
                        )}`,
                        confirm: 'Reload',
                        cancel: 'Skip',
                        background: 'confirm',
                      })
                      if (reload) await reloadOnRequest()
                    }
                  }

                  return item
                } catch (e) {
                  const err = e?.request ? e : e?.cause // an embed adds one wrapper
                  const status = err?.request && (err.cause?.resp?.status ?? err.status)
                  const clearedToken =
                    status == 401 &&
                    !isSharedOrigin(hostname) &&
                    Boolean(token) &&
                    localStorage.getItem('mindpage_github_token') === token
                  if (clearedToken) localStorage.removeItem('mindpage_github_token')
                  const reason =
                    status == 401
                      ? `GitHub rejected the credentials (401)${
                          clearedToken
                            ? '; cleared the saved token — run again without a token argument to enter a new one'
                            : ''
                        }`
                      : e
                  failure = `${updating ? 'update' : 'install'} failed for ${path}: ${reason}`
                  console.error(failure, ...(status == 401 ? [e] : []))
                } finally {
                  // close/cancel modals (for root or any failure) and clear installing flag for root command
                  if (root || failure) await _modal_close()
                  if (root) installing = false
                }
                if (failure) return alert(failure, 'max-height: 80vh; max-height: 80dvh; overflow-y: auto')
              })())
            } else if (_exists('#commands' + cmd)) {
              const start = Date.now()
              function handleError(e) {
                const log = _item('#commands' + cmd).get_log({ since: start, level: 'error' })
                let msg = [`#commands${cmd} run(${cmd_args}) failed:`, ...log, e].join('\n')
                return alert(msg)
              }
              try {
                let cmd_item = items[_item('#commands' + cmd).index]
                // return promise so caller can wait for command output
                return (window['_mindbox_return'] = Promise.resolve(
                  _item('#commands' + cmd).eval(`run(${cmd_args})`, {
                    trigger: 'command',
                    async: cmd_item.deepasync, // run async if item is async or has async deps
                    async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                  })
                )
                  .then(carryInput((obj: any) => handleCommandReturn(cmd, cmd_item, obj, run, editing, return_alerts, handleError, mindbox)))
                  .catch(handleError))
              } catch (e) {
                handleError(e)
                throw e
              }
            } else {
              // as last effort, invoke on first listener that defines _on_command_<name>
              let found_listener = false
              for (let item of items) {
                if (!item.listen) continue
                const name = cmd.substring(1)
                if (!itemDefinesFunction(item, '_on_command_' + name)) continue
                found_listener = true
                const start = Date.now()
                function handleError(e) {
                  const log = _item(item.id).get_log({ since: start, level: 'error' })
                  let msg = [`${item.name} _on_command_${name}(${cmd_args}) failed: `, ...log, e].join('\n')
                  return alert(msg)
                }
                const ret = _item(item.id).eval(`return _on_command_${name}(${cmd_args})`, {
                  trigger: 'listen',
                  async: item.deepasync, // run async if item is async or has async deps
                  async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                })
                // return promise so caller can wait for command output
                return (window['_mindbox_return'] = Promise.resolve(ret)
                  .then(carryInput((obj: any) => handleCommandReturn(cmd, item, obj, run, editing, return_alerts, handleError, mindbox)))
                  .catch(handleError))
              }
              return alert(`unknown command ${removeZWSP(text).trim()}`)
            }
          } else if (text.match(/^\/\s+/s)) {
            // clear /(space) as a mechanism to disable search
            // (onEditorChange already ignores text starting with /)
            // text = text.replace(/^\/\s+/s, "");
          }
          // editing = text.trim().length == 0; // if text is empty, continue editing
        }
      }
    }
    if (fixed) {
      alert('can not create new item when viewing shared items')
      return
    }

    // an UNNAMED target (the owner, 2026-11-16): the box names an item by its id (`id:<id>`, as a
    // todo's row sets it) that has no unique label, so there was no label to nest a child under
    // and the text itself became a new item (`id:<id>`, the box cleared). Instead a dialog asks
    // for the item's name, the next free `<n>` filled in and selected (src/item_name.ts,
    // which also says what a name is and where it goes in the text): a refused name reopens the
    // dialog with what was typed and the reason; an accepted one is put in front of the item's
    // text as its label (write: an edit of the whole text the item has by then, saved under its
    // last acknowledged time) and the child is created under it as under any named item, by this
    // function again with the label as its text. a cancel changes nothing and keeps the box. refused before the
    // dialog: an item open in an editor (a write would replace the editor's text and stay
    // unsaved, as /_rename refuses) and one that is not editable (its editor takes no input).
    // only the text as entered asks: not one a command put in its place (/_undelete, /_dependents)
    const unnamed =
      e && text == editorText && text.trim().startsWith('id:') ? _item(text.trim(), true /* silent */) : null
    if (unnamed && !__item(unnamed.id).labelUnique) {
      // capture any selected page text immediately BEFORE the naming dialog opens and replaces it;
      // creations that open no editor (editing == false) or carry no key quote nothing (see below)
      const quote = editing ? (quoted ?? (key ? selectionQuote() : '')) : ''
      // (the creation is the key's that asked for it: its intent is captured before the dialog's wait, see userInput)
      const named = carryInput((name: string) =>
        onEditorDone(name, e, false, run, save, editing, attr, ignore_command, return_alerts, mindbox, quote)
      )
      let refused = false, alertRet: any
      const asked = nameItemAsking(unnamed.id, msg => { refused = true; alertRet = alert(msg) })
      return refused ? alertRet : (window['_mindbox_return'] = asked.then(name => (name ? named(name) : undefined)))
    }

    // if item text matches an existing _unique_ label, then we append '/# ' to avoid conflict w/ target item
    // this also ensures the new item is created _below_ target item (and easily navigated via arrow keys etc)
    // if conflict was intentional, user can edit the item (plus mindbox), but this should be quite rare
    // we also make sure a new history state is created so user can always go back if needed
    let selection_end = false // collapse the caret at the end of a new child's editor (after `/<n> `, hook text or quote)
    let quote = ''
    if (
      e /* should not be null as in for "synthetic" calls, e.g. from commands */ &&
      !clearLabel /* clearing of label should not be forced (done by certain commands that set text) */ &&
      idsFromLabel.get(text.trim().toLowerCase())?.length == 1
    ) {
      // quote selected page text ONLY when a key/button child creation opens an editor (editing == true):
      // Shift+Enter, Alt/Shift+Alt+Enter, single-modifier Cmd/Ctrl+Enter or Cmd/Ctrl+S, Shift+Cmd/Ctrl+Enter
      // in MindBox (on the window, Shift+Cmd/Ctrl+Enter and Shift+Cmd/Ctrl+S resume the last edit instead),
      // the MindBox Create button ({ code: 'Enter' }) and key_buttons' Shift+Enter all open an editor and
      // quote; any creation with 2+ of Ctrl/Alt/Cmd (Enter or S) opens no editor (editing == false) and
      // quotes nothing; synthetic callers (window._create with or without history/edit, commands) pass no
      // key (eventKey(e) == '') and quote nothing; text == editorText excludes commands that replaced text
      quote = editing ? (quoted ?? (key && text == editorText ? selectionQuote() : '')) : ''
      forceNewStateOnEditorChange = true // force new state on onEditorChange (invoked below w/ new item added)
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      const suffix = freeChildSuffix(text.trim(), idsFromLabel.keys())
      selection_end = true // place caret after the space (and any hook text or quoted selection)
      editorText = text = text.trim() + `/${suffix} `
      // the child-customization hook (the vault's notes/design/mind_task_chat.md, section 3): an
      // account's item code (an _init function of an #_init item) may define
      // window._customize_child(parent, text) to shape a child created under a parent, e.g. a
      // chat item under a #todo; what it returns (a string) is APPENDED after the allocated
      // label, which stays as the child's binding (a return that does not start with
      // whitespace is put on its own line, so the label is never extended); a hook that returns
      // nothing (or throws, logged) leaves the child as the allocated label and space
      const customize = (window as any)._customize_child
      if (typeof customize == 'function') {
        const parent_id = idsFromLabel.get(text.trim().replace(/\/\d+$/, '').toLowerCase())?.[0]
        let appended: unknown = null
        try {
          appended = parent_id ? customize(_item(parent_id), text) : null
        } catch (e) {
          console.error('_customize_child failed:', e)
        }
        if (typeof appended == 'string' && appended) {
          if (!/^\s/.test(appended)) appended = '\n' + appended // the label's boundary
          editorText = text = text.trimEnd() + appended
        }
      }
    }

    const text_modified = text != editorText // used below, e.g. to disinguish generated vs typed text

    if (text.includes('\u200B')) {
      console.warn('onEditorDone: removing ZWSPs in new item text')
      text = text.replaceAll('\u200B', '')
    }

    let itemToSave = { user: user.uid, time, attr, text }
    let item = initItemState(_.clone(itemToSave), 0, {
      id: (Date.now() + sessionCounter++).toString(), // temporary id for this session only
      editing: editing,
      saving: save,
      savingText: save ? text : null,
      savedId: null, // filled in below after save
      savedTime: 0, // filled in onSaveDone
      savedAttr: null, // filled in onSaveDone
      savedText: '', // filled in onSaveDone
      editorText: text, // since we may edit w/o calling onItemEditing (the editor's text is derived below, once)
    })
    items = [item, ...items]
    if (items.length == 1 && hideIndex == 0) hideIndex = 1 // show first item

    // update indices as needed by itemTextChanged
    indexFromId = new Map<string, number>()
    items.forEach((item, index) => indexFromId.set(item.id, (item.index = index)))
    itemTextChanged(0, text)

    // if editor text starts with a label (tag), keep it to maintain context for new item: the
    // label followed by a space (or ending the text), or by a NEWLINE (a child hook may put the
    // rest of the child on its own line; the box still navigates to the child). otherwise (the
    // branch that previously cleared the box), for a direct box creation (not a synthetic call or
    // a command that replaced the text), select the new item via `selectName` (`id:<tab id>`, or
    // its unique label when one follows leading whitespace/HTML) and upgrade that exact tab-local
    // id to `id:<savedId>` once the create write is acknowledged
    let createdBoxId: string | null = null
    if (mindbox) {
      const newLabel = items[0].labelText
      const startsWithLabel =
        !!newLabel && ((editorText + ' ').startsWith(newLabel + ' ') || editorText.startsWith(newLabel + '\n'))
      if (
        e /* should not be null as in for "synthetic" calls, e.g. from commands */ &&
        !clearLabel /* clearing of label should not be forced (done by certain commands that set text) */ &&
        startsWithLabel
      ) {
        editorText = newLabel + ' '
      } else if (e && !clearLabel && !text_modified && !ignoreEditorChanges) {
        const next = selectName(item)
        editorText = next
        if (next == 'id:' + item.id) createdBoxId = next
      } else {
        editorText = ''
      }
    }

    // hideIndex++; // show one more item
    lastEditorChangeTime = 0 // disable debounce even if editor focused
    // when opening an editor on the new item, suppress updateItemLayout's deferred scroll
    // (which is scheduled here before focus is set and would run 2 frames later, after tick()
    // has focused and positioned the new editor): tick() below focuses and scrolls once before
    // first paint
    if (!editing) armNoTargetScroll()
    const prevDisableScroll = disableScrollingOnLayout
    if (editing) disableScrollingOnLayout = true
    try {
      onEditorChange(editorText) // integrate new item at index 0
    } finally {
      disableScrollingOnLayout = prevDisableScroll
    }
    if (editing && item.target) lastScrolledTarget = item.id
    // retreat to minimal hide index to focus on new item
    // hideIndex = hideIndexMinimal;

    // hide dotted items when creating new item
    // reduces jump to new item editor
    // helps avoid loss of focus if new item editor goes off screen on ios
    showDotted = false

    if (run) {
      // NOTE: appendJSOutput can trigger item.writes that trigger saveItem, which will be skipped due to saveId being null
      appendJSOutput(indexFromId.get(item.id))
      text = itemToSave.text = item.text
      if (save) item.savingText = text // the pending first write's text (a discard before its acknowledgement restores it)
    }

    // the new item's editor text, derived ONCE from its final text (a run above may have appended output).
    // a quoted selection goes ONLY here, after that text, as the open editor's unsaved draft (Editor.svelte
    // shows a draft that differs from the text at its mount): the first write holds the item as it is created
    // without a selection, so nothing of the quote is saved, parsed for tags or macros, in the record that the
    // creation's run sees, or read by the bridge until the owner saves (or runs the item from its editor)
    item.editorText = quote ? text + `"${quote}" ` : text

    // maintain selection on created textarea if editing, to help maintain active editing context
    if (editing) {
      let textarea = textArea(-1)
      let selectionStart = textarea.selectionStart
      let selectionEnd = textarea.selectionEnd

      // for generated (vs typed) items, focus at the start for better context and no scrolling up
      // note we allow both item text and editor text to be modified together (e.g. see above for appending /#)
      if (text_modified) selectionStart = selectionEnd = 0

      // NOTE: update_dom here does not work on iOS, presumably because it leaves too much time between user input and focus, causing system to reject the change of focus
      tick().then(() => {
        const index = indexFromId.get(item.id)
        if (index == undefined) return
        let textarea = textArea(index)
        if (!textarea) {
          console.error('missing textarea for new item')
          return
        }
        // focus without browser-native scroll (which otherwise centers the textarea into
        // .column-padding above the header or disagrees with the scroll band), then bring the
        // new item into view ONCE before first paint and record it as the focused edit element
        // so the first resize layout does not refocus or re-scroll it
        textarea.focus({ preventScroll: true })
        lastFocusedEditElement = textarea
        item.lastVisible = index < hideIndex
        const sc = document.getElementById('super-container-' + item.id) as HTMLElement
        if (sc && !sc.closest('.column')?.classList.contains('hidden')) {
          const scTop = scrollTopOf(sc)
          const edTop = scTop + (textarea.getBoundingClientRect().top - sc.getBoundingClientRect().top)
          if (scTop < scroller.scrollTop || edTop > scroller.scrollTop + visualViewport.height - 200) {
            scrollTo(Math.max(pageTop(), scTop - visualViewport.height / 4))
          }
        }
        // collapse at the end of a new child (past any ZWSPs Editor inserted, e.g. into a quoted URL)
        if (selection_end) selectionStart = selectionEnd = textarea.value.length
        textarea.selectionStart = selectionStart
        textarea.selectionEnd = selectionEnd

        // scroll to caret position ...
        // restoreItemEditor(item.id)

        // NOTE: on the iPad, there is an odd bug where a tap-to-click (but not a full click) on the trackpad on create button can cause a semi-focused state where activeElement has changed but the element does not show caret or accept input except some keys such as tab, AND selection reverts to 0/0 after ~100ms (as if something is momentarily clearing the textarea, perhaps due to some external keyboard logic), and we could not figure out any reason (it is not the editor's onMount or other places where selection is set) or other workaround (e.g. using other events to trigger onCreate), except to check for reversion to 0/0 after 100ms and fix if any
        if (selectionStart > 0 || selectionEnd > 0) {
          setTimeout(() => {
            if (textarea.selectionStart == 0 && textarea.selectionEnd == 0) {
              textarea.selectionStart = selectionStart
              textarea.selectionEnd = selectionEnd
            }
          }, 100)
        }
      })
    }

    // invoke _on_create on all _listen items with the text settled by THIS creation (not whatever
    // `editorText` holds when the timer runs — e.g. `_create` restores the previous draft synchronously)
    const createText = mindbox ? editorText : ''
    setTimeout(() => {
      items.forEach(item => {
        if (!item.listen) return
        if (!itemDefinesFunction(item, '_on_create')) return
        Promise.resolve(
          _item(item.id).eval(`_on_create(\`${createText.replace(/[`\\$]/g, '\\$&')}\`)`, {
            trigger: 'listen',
            async: item.deepasync, // run async if item is async or has async deps
            async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
          })
        ).catch(e => {}) // already logged
      })
    })

    // if not saving, clear out itemToSave.text so that item will get deleted unless saved with text
    // if (!item.saving) itemToSave.text = ''

    // the PLAINTEXT SNAPSHOT for onSaveDone (review 93 §2.1): the encrypted payload must never
    // be decrypted in place while an enqueue (the create history) is still ahead of it.
    // give the outgoing payload its own cloned attribute map before `encryptItem` and reuse that
    // clone for `written` so in-place mutations to live `item.attr` while the create is pending
    // cannot reach `setDoc` or the subsequent `history` enqueue (none of `encryptItem`,
    // `fenceV1Item`, `setDoc`, `addDoc`, or `onSaveDone` mutates the map in place)
    itemToSave.attr = _.cloneDeep(itemToSave.attr)
    const written = { time: itemToSave.time, text: itemToSave.text, attr: itemToSave.attr }
    // a FAILED create must SETTLE, not wedge (review 93 §2.4): the item keeps its local text,
    // its saving state clears, the failure is surfaced, and a queued saveItem rejects through
    // the createFailed marker instead of polling savedId forever
    const failCreate = (error: unknown) => {
      if (item.savedId) return // the create itself succeeded; later failures (history) only log
      item.createFailed = error
      if (indexFromId.get(item.id) != undefined) {
        item.saving = false
        item.savingText = null
        items = items // trigger svelte render for saving state change
      }
      let detail = 'unknown error'
      try {
        detail = String((error as any)?.message ?? error)
      } catch {}
      faultNotes.note(faultToken('dlg:save-new', error))
      _modal_alert(`Could not save new item: ${detail}`)
    }
    encryptItem(itemToSave)
      .then(itemToSave => {
        // the document id is PREALLOCATED and mapped to the temp id before the write is issued:
        // the local echo (latency compensation) then classifies our own create by identity —
        // content matching could make two tabs creating identical same-millisecond content
        // skip each other's documents (see isOwnPendingChange)
        let ref
        if (!readonly) {
          ref = doc(collection(getFirestore(firebase), 'items'))
          tempIdFromSavedId.set(ref.id, item.id)
        }
        if (!readonly) fenceV1Item(itemToSave) // the publication fence at the CREATE enqueue
        ;(readonly
          ? Promise.resolve({ id: item.id, delete: Promise.resolve /* dummy promise */ })
          : setDoc(ref, itemToSave).then(() => ref)
        )
          .then(doc => {
            let index = indexFromId.get(item.id) // since index can change
            tempIdFromSavedId.set(doc.id, item.id)
            if (index == undefined) {
              // item was deleted before it could be saved
              deleteDoc(doc).catch(console.error)
              return
            }
            item.savedId = doc.id

            // upgrade the tab-local id placed in the MindBox by this creation to the persisted
            // document id so a reload keeps the selection: only when the box holds that exact
            // text at acknowledgement (updates the current history entry in place — including a
            // later entry written meanwhile by a fresh select of the same item — without adding a
            // step or moving focus/caret). guarded so a view/history error is reported without
            // skipping the save bookkeeping below
            if (createdBoxId && doc.id !== item.id && editorText === createdBoxId) {
              try {
                const savedQuery = 'id:' + doc.id
                const box = textArea(-1)
                const selection =
                  box && document.activeElement === box
                    ? { start: box.selectionStart, end: box.selectionEnd, dir: box.selectionDirection }
                    : null
                // carry any kept-times visit onto the persisted id before the settled/fallback
                // paths diverge, so a pending same-id debounce fallback still sees it
                if (keptTimesQuery === createdBoxId.trim()) keptTimesQuery = savedQuery.trim() || null
                // when the page has already settled on this tab-id query with no change pending,
                // upgrade box text, query/inert bookkeeping, history entry, and listeners in place;
                // otherwise fall back to full onEditorChange
                if (!upgradeSettledQuery(createdBoxId, savedQuery, item)) {
                  replaceStateOnEditorChange = true // update current entry in place, no new history step
                  lastEditorChangeTime = 0 // apply immediately even if MindBox is focused
                  onEditorChange(savedQuery)
                }
                if (selection) {
                  const map = (offset: number) =>
                    offset >= createdBoxId.length ? savedQuery.length : Math.min(offset, savedQuery.length)
                  tick().then(() => {
                    const el = textArea(-1)
                    if (el && document.activeElement === el && el.value === savedQuery) {
                      el.setSelectionRange(map(selection.start), map(selection.end), selection.dir)
                    }
                  })
                }
              } catch (err) {
                console.error(err)
              } finally {
                replaceStateOnEditorChange = false
              }
            }

            wakeStoreSaves(item) // wake any store save that parked on missing savedId (instead of sleeping 1s)

            // if saving is disabled, we stop here after creating item and setting its permanent id (item.savedId)
            // if editing, item contents are considered unsaved, and a cancel/discard will empty-out & delete item
            // if not editing, item is still considered unsaved, but is likely to get saved programmatically
            // in either case, item is actually saved at this point, e.g. will reappear on a forced reload
            // this gets quite confusing if not editing, so this combination (!save & !edit) is discouraged
            // we could save w/ empty text (commented out above) and auto-delete on init, but feels overkill
            // (especially since programmatic saving is likely, and trying to prevent saving feels contrived)
            if (!save) return

            // if (!item.editing) onSaveDone(item.id, written)
            onSaveDone(item.id, written).finally(() => {
              // for consistency with saveItem, we have to clear saving flag unless there is a saveTask
              if (!item.saveTask) {
                item.saving = false
                item.savingText = null // required when saving == false
                items = items // trigger svelte render for saving state change
                scheduleReconcile(item) // intent cleared here too: see scheduleReconcile
              }
            })

            // also save to history (using persistent doc.id) ...
            if (!readonly) {
              fenceV1Item(itemToSave) // the SECOND enqueue of the create payload (review 93 §2.2)
              addDoc(collection(getFirestore(firebase), 'history'), {
                item: doc.id,
                ...itemToSave,
                saved_at: serverTimestamp(),
              })
                .then(() => lastChangeController.onHistoryStored(item.id, doc.id))
                .catch(console.error)
            }
          })
          .catch(e => {
            console.error(e)
            failCreate(e)
          })
      })
      .catch(e => {
        console.error(e)
        failCreate(e)
      })

    return (window['_mindbox_return'] = _item(item.id)) // return created item
  }

  function focusOnNearestEditingItem(index: number) {
    // console.debug("focusOnNearestEditingItem", index, editingItems);
    let near = Math.min(...editingItems.filter(i => i > index && i < hideIndex))
    if (near == Infinity) near = Math.max(...[-1, ...editingItems.filter(i => i < hideIndex)])
    focusedItem = near
    if (near == -1) return // do not auto-focus on editor
    tick().then(() => textArea(near).focus())
  }

  async function onSaveDone(id: string, savedItem) {
    // console.debug('saved item', id, __item(id).savedId, __item(id).name, savedItem.attr)
    savedItem = await decryptItem(savedItem) // in case encrypted
    const index = indexFromId.get(id)
    if (index == undefined) return // item was deleted
    let item = items[index]
    item.savedTime = savedItem.time
    item.savedAttr = _.cloneDeep(savedItem.attr) // just in case not cloned already
    if (item.attr) item.attr = stripAttrToken(item.attr)
    item.savedText = savedItem.text
    items[index] = item // trigger dom update
  }

  function onItemEscape(e) {
    if (!editorText) return true // not handled
    if (!e.shiftKey) return true // not handled (want shift key also)
    editorText = ''
    forceNewStateOnEditorChange = true // force new state
    // finalizeStateOnEditorChange = true; // finalize state
    lastEditorChangeTime = 0 // disable debounce even if editor focused
    onEditorChange(editorText)
    // restore focus (can be necessary e.g. if edited item was also "target" item)
    const focusElement = document.activeElement as HTMLElement
    setTimeout(() => focusElement.focus())
    return false // escape handled
  }

  let lastEditTime = 0 // updated in onItemEdited
  let lastReaderScrollTime = 0 // reader's own scroll input (wheel, touchmove, scroll keys, app key scrolls)
  let readerScrollSeq = 0 // monotonic count of noteReaderScroll calls (unaffected by onScroll's 250 ms clamp/inertia extension)
  const scrollFocus = createScrollFocusState()
  function noteReaderScroll(trustedFocus = (!ios && !android) || focusInputActive()) {
    const now = Date.now()
    lastReaderScrollTime = now
    if (trustedFocus) noteReaderScrollInput(scrollFocus, now)
    readerScrollSeq++
  }
  const READER_SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'Space', 'ArrowUp', 'ArrowDown'])
  let layoutPending = false
  let layoutTimer: ReturnType<typeof setTimeout> | null = null
  let earlyLayoutToken = 0
  let earlyLayoutQueued = false
  let earlyLayoutTimer: ReturnType<typeof setTimeout> | null = null
  function cancelEarlyLayout() {
    earlyLayoutToken++
    earlyLayoutQueued = false
    if (earlyLayoutTimer != null) {
      clearTimeout(earlyLayoutTimer)
      earlyLayoutTimer = null
    }
  }
  const canLayoutEarly = () =>
    renderingVisibleItems &&
    !hasUnrenderedVisibleItems() &&
    Date.now() - lastEditTime >= 500 &&
    Date.now() - lastReaderScrollTime >= 500
  // A TOGGLE'S TAP, UNTIL THE OWNER'S NEXT INPUT (its resize is reported as `inert toggle` by an inert section, as
  // `toggle` by item code's toggle through the item's resize hook): the tap gives the keyboard focus back to the
  // editor that had it, and a layout pass would then scroll to that editor's caret, away from what the owner has
  // just opened (the code review of 2026-11-20). While this is set a pass leaves the editor its focus, in a new
  // textarea too, and scrolls to no caret, whatever queued it (the toggle's own growth, or a picture in the opened
  // part that loads afterwards): as on the app before the give-back, where the tap left the focus on the body. A
  // key or a pointer press of the owner's ends it (heard at the window, below INPUT_EVENTS' listeners)
  type CollapsedToggle = { id: string; scrollSeq: number; inputSeq: number; editTime: number; editorText: string }
  let toggleResized = false
  let toggleInputSeq = 0
  let collapsedToggle: CollapsedToggle | null = null
  function collapsedToggleActive(c: CollapsedToggle | null): c is CollapsedToggle {
    return (
      !!c &&
      !modal?.visible() &&
      !deleteConfirmPending &&
      readerScrollSeq === c.scrollSeq &&
      toggleInputSeq === c.inputSeq &&
      lastEditTime === c.editTime &&
      editorText === c.editorText
    )
  }
  function scrollCollapsedToggle(c: CollapsedToggle | null) {
    if (!collapsedToggleActive(c)) return
    const elem = document.getElementById('super-container-' + c.id)
    if (!elem || elem.classList.contains('hidden') || elem.closest('.column')?.classList.contains('hidden')) return
    const box = (elem.querySelector(':scope > .container') as HTMLElement | null) ?? elem
    const rect = box.getBoundingClientRect()
    if (rect.height <= 0 || rect.width <= 0) return
    const vpTop = visualViewport?.offsetTop ?? 0
    const vpHeight = visualViewport?.height ?? innerHeight
    if (rect.top >= vpTop) return
    const up = vpTop + vpHeight / 4 - rect.bottom
    if (up <= 0) return
    const current = scroller.scrollTop
    const target = Math.max(pageTop(), current - up)
    if (target >= current) return
    // This target is already in scrollTop coordinates. Cancel the offset scrollTo adds.
    const offset =
      scrollOffset(innerHeight, document.body.offsetHeight, document.documentElement.clientWidth, visualViewport)
    scrollTo(target - offset)
  }
  function onItemResized(id, container, trigger: string) {
    const isToggle = !!trigger?.endsWith('toggle')
    if (isToggle) {
      toggleResized = true
      collapsedToggle = null
    }
    if (!container) return
    const index = indexFromId.get(id)
    if (index == undefined) return // item was deleted
    let item = items[index]
    // exclude any ._log elements since they are usually collapsed (those of the item's rendered
    // content alone: markup of that class elsewhere in the box is no log)
    let logHeight = 0
    container.querySelectorAll(':scope > .item > .content ._log').forEach(log => (logHeight += log.offsetHeight))
    const height = container.offsetHeight - logHeight
    const prevHeight = item.height
    if (prevHeight == 0) {
      if (height <= 0) console.warn(`invalid height (${height}) for item ${item.name} at index ${index}`)
      else {
        item.resolve_height?.(height)
        item.resolve_height = null
      }
    }
    // count number of elements that will trigger additional resizes
    // if height>0 and no more resizes are expected, set rendered=true & invoke resolve_render (if set up)
    // otherwise reset rendered=false, typically due to re-render w/ pendingElems>0 (height=0 would trigger warning)
    item.pendingElems =
      container
        .querySelector(':scope > .item > .content')
        ?.querySelectorAll(
          ['script', 'img[_rendering]:not([_rendered])', ':is(span.math,span.math-display):not([_rendered])'].join()
        )?.length ?? 0
    let just_rendered = false
    if (height > 0 && item.pendingElems == 0) {
      if (!item.rendered) {
        item.rendered = true
        just_rendered = true
        // console.debug('item rendered', item.name, trigger)
      }
      // resolve any pending render promise (see renderItem), regardless of the rendered flag, which
      // persists when an item is unmounted (e.g. beyond hideIndex) and mounted again to be rendered
      if (item.resolve_render) {
        item.resolve_render(container.closest('.super-container'))
        item.resolve_render = null
      }
    } else if (item.rendered) {
      item.rendered = false
      // console.debug(
      //   'item unrendered',
      //   item.name,
      //   trigger,
      //   container
      //     .querySelector(':scope > .item > .content')
      //     ?.querySelectorAll(
      //       ['script', 'img[_rendering]:not([_rendered])', ':is(span.math,span.math-display):not([_rendered])'].join()
      //     )
      // )
    }

    if (height == prevHeight && !just_rendered) return // nothing has changed
    if (height <= 0 && prevHeight > 0) {
      // note zero height is fairly common with latest svelte (4.2.19) and console.trace() shows that these are all due to svelte's internal 'destroy' calls as items are removed from the page (as you reveal and then hide items) and simply ignoring the zero height and remembering the last positive height seems reasonable in these cases, so we just comment out this warning as long as we don't find other issues
      // console.warn(`ignoring invalid height ${height} (was ${prevHeight}) for item ${item.name} at index ${index}`)
      // console.trace()
      return
    }
    // console.debug(`item ${item.name} height changed from ${prevHeight}} to ${height}`);

    item.height = height
    if (prevHeight > 0 && height > 0 && height !== prevHeight && !(item.dotted && !showDotted)) {
      shiftHost?.active?.noteItemHeight(id, index, (height - prevHeight) * appliedZoom)
    }
    const toggleCollapsed = isToggle && prevHeight > 0 && height < prevHeight

    // NOTE: Heights can fluctuate due to async scripts that generate div contents (e.g. charts), especially where the height of the output is not known and can not be specified via CSS, e.g. as an inline style on the div. We tolerate these changes for now, but if this becomes problematic we can skip or delay some layout updates, especially when the height is decreasing, postponing layout update to other events, e.g. reordering of items.
    const needsLayout =
      just_rendered ||
      height == 0 ||
      prevHeight == 0 ||
      Math.abs(height - prevHeight) > 300 ||
      // cumulative drift from the height the last layout used: images/charts growing in small
      // steps previously triggered no layout at all until an unrelated pass (e.g. the periodic
      // time-string update) ran, which is why a shared page could take 10+ seconds to wrap
      (item.layoutHeight != null && Math.abs(height - item.layoutHeight) > 300)
      // height < 0.5 * prevHeight ||
      // height > prevHeight + 100
    let snap: CollapsedToggle | null = null
    if (toggleCollapsed) {
      snap = { id, scrollSeq: readerScrollSeq, inputSeq: toggleInputSeq, editTime: lastEditTime, editorText }
      if (needsLayout || layoutPending) collapsedToggle = snap
      else tick().then(() => { if (!disableScrollingOnLayout) scrollCollapsedToggle(snap) })
    }
    if (needsLayout) {
      if (!layoutPending) {
        layoutPending = true
        const fromUser = userInput()
        const atClampMax = (pos: number) =>
          Math.abs(Math.max(0, scroller.scrollHeight - scroller.clientHeight) - pos) <= 1
        let clampTop: number | null = null
        const fastReady = (allowClamp = false) => {
          const now = Date.now()
          return (
            fromUser &&
            snap != null &&
            collapsedToggle === snap &&
            collapsedToggleActive(snap) &&
            rendered && !loadingVisible && !renderingVisibleItems && !hasUnrenderedVisibleItems() &&
            !just_rendered && totalItemHeight > 0 &&
            lastDocumentWidth > 0 && getDocumentWidth() == lastDocumentWidth &&
            editingItems.length == 0 && focusedItem < 0 &&
            !editorChangePending && !disableScrollingOnLayout && !popStateScrollPending &&
            now - lastEditTime >= 500 &&
            now - lastReaderScrollTime >= 500 &&
            (now - lastScrollTime >= 500 ||
              (allowClamp && clampTop != null && scroller.scrollTop === clampTop && atClampMax(clampTop)))
          )
        }
        let fast = fastReady()
        if (fast && lastObservedScrollTop != null) {
          const cur = scroller.scrollTop
          if (cur < lastObservedScrollTop && atClampMax(cur)) clampTop = cur
        }
        const tryLayout = () => {
          if (fast) {
            fast = false
            if (!fastReady(true)) {
              layoutTimer = setTimeout(tryLayout, totalItemHeight > 0 ? 250 : 50)
              return
            }
          } else if (Date.now() - lastEditTime < 500 || Date.now() - lastScrollTime < 500) {
            // NOTE: checking lastEditTime helps reduce editor issues (e.g. jumping of cursor) related to resizing while editing, but does NOT solve all issues, especially those not related to resizing.
            // try again later
            layoutTimer = setTimeout(tryLayout, 250)
            return
          }
          layoutTimer = null
          updateItemLayout()
          layoutPending = false
        }
        // if totalItemHeight == 0, then we have not yet done any layout with item heights available, so we do not want to delay too long, but just want to give it enough time for heights to be reasonably accurate
        layoutTimer = setTimeout(tryLayout, fast ? 0 : totalItemHeight > 0 ? 250 : 50) // try now
      }
      // when the last unrendered visible item finishes rendering while the loading overlay is up,
      // queue ONE check after the sibling afterUpdate delay-0 reports from this pass and recheck
      // the whole condition (including no recent item-editor typing and no recent reader scroll);
      // only then cancel the delayed layout timer and lay out, else the delayed path above stands
      if (just_rendered && index < hideIndex && canLayoutEarly() && !earlyLayoutQueued) {
        earlyLayoutQueued = true
        const token = ++earlyLayoutToken
        tick().then(() => {
          if (token != earlyLayoutToken) return
          earlyLayoutTimer = setTimeout(() => {
            if (token != earlyLayoutToken) return
            earlyLayoutQueued = false
            earlyLayoutTimer = null
            if (!canLayoutEarly()) return
            if (layoutTimer != null) {
              clearTimeout(layoutTimer)
              layoutTimer = null
            }
            layoutPending = false
            updateItemLayout(lastReaderScrollTime)
          }, 0)
        })
      }
    }
  }

  function itemShowLogs(id: string, autohide_after: number = 15000) {
    let index = indexFromId.get(id)
    if (index == undefined) return
    items[index].showLogs = true
    const dispatchTime = (items[index].showLogsTime = Date.now())
    if (autohide_after >= 0) {
      setTimeout(() => {
        let index = indexFromId.get(id)
        if (index == undefined) return
        if (dispatchTime == items[index].showLogsTime) items[index].showLogs = false
      }, autohide_after)
    }
  }

  function itemHideLogs(id: string) {
    let index = indexFromId.get(id)
    if (index == undefined) return
    items[index].showLogs = false
  }

  // an item's status or progress, for its running mark (see _Item's status). THEY ARE WRITTEN ON
  // THE RECORD THROUGH A LOCAL REFERENCE, and the item's one mounted component hears of them
  // through its own hook (Item.svelte, itemHooks.running_mark), which writes them on its mark.
  // an assignment to `items[index].status` invalidates the route's whole keyed list instead: every
  // mounted item is then updated, and each update schedules a check of that item's height (its
  // logs scanned, its offsetHeight read). measured on the first version of this function: one
  // changed fraction, a check for every one of the mounted items, and a writer can report at
  // every step of its work. an item that has no component takes the values from its record when
  // it gets one (the props status and progress).
  // WHAT THE MARK SHOWS OF A PROGRESS IS ITS RUN'S (shownProgress): the progress itself stays on
  // the record, since the getter reads it as the line gave it, also after the run; but a mark
  // that kept showing it began the item's NEXT run filled as far as the last one got, a full
  // ring where the item has only just started (a writer need not clear what it reports: the
  // sampler's show_status(html, r) skips an r of 0, and a run that writes a status alone writes
  // no progress at all). so the shown progress goes when the item's last running reference is
  // released (itemRunEnded), and the next run's mark turns until that run reports a progress.
  // the one exception: a positive progress written while the item does NOT run is the shown one
  // from then on, and the next run's mark begins filled with it (nothing ends a run that has not
  // begun)
  // an item began or ended running or carrying an agent's mark, or left the page while it did:
  // an event on the window says so to item code that shows those items wherever they are (the
  // #vault item's sparkle counts them), since such an item need not have an element on the page
  // and nothing else tells of it. a status or a progress is no such change
  const notifyRunningChange = () => window.dispatchEvent(new Event('mindpage-running-change'))
  function itemShowStatus(id: string, shown: { status?: string; progress?: number; acting?: string }) {
    const record = items[indexFromId.get(id)]
    if (!record) return
    const acted = !!record.acting
    if ('status' in shown) record.status = shown.status
    if ('progress' in shown) record.progress = record.shownProgress = shown.progress
    if ('acting' in shown) record.acting = shown.acting
    window['_item_hooks']?.[id]?.running_mark(!!record.running, record.status, record.shownProgress, record.acting)
    if (acted != !!record.acting) notifyRunningChange()
  }
  function itemRunEnded(id: string) {
    const record = items[indexFromId.get(id)]
    if (!record) return
    const hadProgress = record.shownProgress != null
    if (hadProgress) record.shownProgress = null
    if (hadProgress || record.acting)
      window['_item_hooks']?.[id]?.running_mark(false, record.status, record.shownProgress, record.acting)
  }
  // ONE RUNNING REFERENCE of an item, taken (true) or released (false) on its record: `running` is
  // a COUNT, since runs nest and overlap (a run's own, a chat call's, the #vault item's on a chat
  // it holds, an Option-run's on each dependency of the parent it runs), and when it returns to 0
  // what the item's mark showed of the run goes (itemRunEnded). _Item's `running` setter counts
  // here and then re-ranks the items; an Option-run counts its own here (onItemRun). nothing else
  // changes the count of a record once it is made
  function countRunning(record, running: boolean) {
    const was = !!record.running
    record.running += running ? 1 : -1
    if (record.running < 0) {
      console.error('attempted running=false when already false', record.name)
      record.running = 0
    }
    if (!record.running) itemRunEnded(record.id)
    else if (!was && record.acting)
      window['_item_hooks']?.[record.id]?.running_mark(true, record.status, record.shownProgress, record.acting)
    if (was != !!record.running) notifyRunningChange()
  }

  // a status as the status line held it, which is what the status getter gave back until
  // 2026-11-19: the html of a div that was given the status as its html (`it&#39;s` reads `it's`
  // and a bare `&` reads `&amp;`, an open tag reads closed, null reads '' and a number or
  // undefined as its text). the div is of the inert document of a template, where nothing of a
  // status loads or runs
  const statusHtml = (() => {
    let line: HTMLDivElement
    return (status): string => {
      line ??= document.createElement('template').content.ownerDocument.createElement('div')
      line.innerHTML = status
      return line.innerHTML
    }
  })()

  function removeBlock(text: string, type: string) {
    return text.replace(blockRegExp(type), '')
  }

  function clearBlock(text: string, type: string) {
    return text.replace(blockRegExp(type), (m, pfx, t) => pfx + '```' + t + '\n```')
  }

  function appendBlock(text: string, type: string, block) {
    if (typeof block != 'string') block = '' + block
    if (block.length > 0 && block[block.length - 1] != '\n') block += '\n'
    const regex = blockRegExp(type)
    let count = 0
    text = text.replace(regex, (m, pfx, t) => pfx + '```' + t + '\n' + (count++ == 0 ? block : '') + '```')
    if (count == 0) text = [text, '```' + type + '\n' + block + '```'].join('\n')
    return text
  }

  function appendJSOutput(index: number) {
    let item = items[index]
    if (!item.runnable) return item.text // item not runnable, ignore
    // check js_input
    const async = item.deepasync
    let jsin = extractBlock(item.vaultScan?.grammarText ?? item.text, 'js_input')
    // if js_input block is missing (not just empty), then we depend on _run function handling a non-js input block (otherwise item should not be marked runnable) so we output an error message if _run function is missing
    if (!jsin && !item.lctext.match(blockRegExp('js_input(?:_hidden|_removed)? *'))) {
      jsin = `if (typeof _run != 'function') console.error('missing _run function for non-js _input block; enabling #_tag may be missing (e.g. #_typescript for ts_input)')`
    }
    // always defer to _run function if defined, even if there is js_input (for custom handling of js code), but allow skipping by returning null
    // note this does not apply to debug items which already contain complete run/eval logic from a prior run/eval
    if (!item.debug)
      jsin = [
        `if (typeof _run == 'function') { const out = ${async ? 'await ' : ''}_run(); if (out !== null) return out }`,
        jsin,
      ].join('\n')
    jsin = jsin.trim()
    // if (!jsin) return item.text // input missing or empty, ignore
    let jsout
    const start = Date.now()
    try {
      let run_options
      try {
        run_options = _item(item.id).eval(`typeof _run_options != 'undefined' ? _run_options : null`)
      } catch {} // already logged
      jsout = _item(item.id).eval(jsin, { debug: item.debug, async, trigger: 'run' /*|create*/, ...run_options })
    } catch {} // already logged, just continue
    // append _output and _log and update item for changes (via itemTextChanged below)
    // ignore promise output for appending _output
    if (!(jsout instanceof Promise)) {
      // stringify output
      if (jsout !== undefined && typeof jsout != 'string') jsout = '' + stringify(jsout)
      const outputConfirmLength = 256 * 1024
      if (jsout !== undefined && jsout.length >= outputConfirmLength)
        if (!confirm(`Write ${jsout.length} bytes (_output) into ${item.name}?`)) jsout = undefined
      // candidate-safe block append (review 149 §2): a malformed candidate can hold a
      // nested _output opener that a raw appendBlock context could disturb
      if (jsout !== undefined) item.text = editInertText(item.text, g => appendBlock(g, '_output', jsout))
    }
    // instead of write_log we can appendBlock to avoid triggering an extra save
    // _item(item.id).write_log() // auto-write log
    const log = _item(item.id).get_log({ since: start }).join('\n')
    if (log) {
      item.text = editInertText(item.text, g => appendBlock(g, '_log', log))
      _item(item.id).show_logs()
    }
    // NOTE: index can change during JS eval due to item.writes
    itemTextChanged(indexFromId.get(item.id), item.text)
    return jsout
  }

  // plaintext payloads of creates issued but not yet acknowledged: a pending 'added' echo from
  // the shared mutation queue carries a server-assigned id no local map knows yet, so it is
  // recognized as our own by payload (see isOwnPendingChange)

  // Keep or reopen unsent text on a blocked fixed-page save (preserving any newer open typing)
  function blockFixedSave(item, unsentText: string, rejectBlocked = false) {
    let reopened = false
    if (unsentText != item.savedText) {
      if (!item.editing) {
        const idx = indexFromId.get(item.id)
        if (idx !== undefined) {
          editItem(idx)
          item.editorText = insertZWSP(unsentText)
          reopened = true
        }
      }
      item.text = item.savedText
    }
    if (item.savedId && deferredRemoteChanges.has(item.savedId) && !hasLocalIntent(item)) scheduleReconcile(item)
    if (reopened) {
      items = items
      lastEditorChangeTime = 0
      onEditorChange(editorText)
    }
    if (!rejectBlocked) return Promise.resolve()
    return Promise.reject(
      Object.assign(new Error('save blocked: item is no longer shared on this page'), { code: 'FIXED_REMOVED_BLOCKED' })
    )
  }

  function submitItemUpdate(item, written, itemToSave) {
    return submitWithFixedWithdrawal(
      item,
      {
        fixed,
        savedHasKey: !!item.savedAttr?.shared?.keys?.includes(shared_key),
        outgoingHasKey: !!written.attr?.shared?.keys?.includes(shared_key),
        token: ++fixedWithdrawalSeq,
      },
      () => updateDoc(doc(getFirestore(firebase), 'items', item.savedId), itemToSave)
    )
  }

  function saveItem(id: string, silent = null, rejectBlocked = false) {
    // console.debug('saving item', id)
    const index = indexFromId.get(id)
    if (index == undefined) return // item deleted
    let item = items[index]
    if (hasFixedRemovalHold(item)) return blockFixedSave(item, item.text, rejectBlocked)
    if (item.text.includes('\u200B')) {
      console.warn(`saveItem: removing ZWSPs in ${item.name}`)
      item.text = item.text.replaceAll('\u200B', '')
    }
    // allow silent-saving of minor changes to prevent unnecessary UX interruptions, esp. on slow connections
    // note this also affects manual save UX in onItemSave
    silent ??= item.text == item.savedText /* && item.time == item.savedTime */
    if (!silent) {
      item.saving = true
      item.savingText = item.text // required when saving == true
      items = items // trigger svelte render for saving state change
    }
    // VERSION the intent, do not merely flag it: hasLocalIntent answers "is a save in flight NOW",
    // which a save that starts and finishes inside a reconcile's server read escapes entirely (see
    // src/reconcile.ts). item CREATION deliberately does NOT version: deferrals are keyed by
    // savedId, which does not exist until the create's write resolves, so no reconcile can observe
    // a create's intent at all
    let endSaveTask: (() => void) | null = null
    const seq = (item.saveSeq = (item.saveSeq ?? 0) + 1)
    const task = (item.saveTask = Promise.allSettled([item.saveTask])
      .then(async () => {
        // wait for persistent id as long as item is not deleted in mean time — and REJECT if
        // the create failed (review 93 §2.4): polling savedId forever wedged the item
        while (_exists(item.id) && !item.savedId) {
          if (item.createFailed) throw item.createFailed
          await _delay(1000)
        }
        if (hasFixedRemovalHold(item)) return blockFixedSave(item, item.text, rejectBlocked)
        if (!readonly) {
          const curIndex = indexFromId.get(item.id)
          if (curIndex !== undefined && item.hash !== hash(item.text)) {
            itemTextChanged(curIndex, item.text, true, false, true, false, true /* save_intent */)
          }
          if (item.pendingShareRemovals?.size) consumeShareRemovals(item)
        }
        let itemToSave = {
          // NOTE: using set is no longer necessary since we are no longer converting older unencrypted items, and update is desirable because it fails (with permission error) when the item has been deleted, preventing zombie items due to saves from stale tabs (especially background writes/saves that trigger without chance to reload).
          // user: user.uid, // allows us to use set() instead of update()
          time: item.time,
          attr: stripAttrToken(_.cloneDeep(item.attr)),
          text: item.text,
        }
        if (readonly) {
          await onSaveDone(item.id, itemToSave)
          item.ackedSaveSeq = seq
          return
        }

        // the plaintext payload is tracked until the server acknowledges the write: within that
        // window it can echo back through the listener as a pending change and must be
        // recognized as OUR OWN (see isOwnPendingChange). savingText cannot serve this purpose:
        // it is overwritten at enqueue by a newer save while this write is still in flight
        const written = { time: itemToSave.time, text: itemToSave.text, attr: _.cloneDeep(itemToSave.attr) }
        ;(item.unackedWrites ??= []).push(written)
        try {
          itemToSave = await encryptItem(itemToSave)
          fenceV1Item(itemToSave) // the publication fence, at THIS enqueue seam (review 92 §2)
          if (hasFixedRemovalHold(item)) return blockFixedSave(item, item.text, rejectBlocked)
          await submitItemUpdate(item, written, itemToSave)
          // the PLAINTEXT SNAPSHOT goes to onSaveDone (review 93 §2.1): passing the encrypted
          // payload let its awaited in-place decrypt strip the cipher BEFORE the history spread
          // below — publishing PLAINTEXT history on every update since 7089dc4d (2024-06-27).
          // the payload stays encrypted for its second enqueue, and the redundant decrypt (and
          // its session acquisition) disappears
          await onSaveDone(item.id, written)
          item.ackedSaveSeq = seq
        } finally {
          const w = item.unackedWrites.indexOf(written)
          if (w >= 0) item.unackedWrites.splice(w, 1)
        }

        // also save to history ...
        fenceV1Item(itemToSave) // history is a SECOND enqueue of the same payload
        await addDoc(collection(getFirestore(firebase), 'history'), {
          item: item.savedId,
          user: user.uid,
          ...itemToSave,
          saved_at: serverTimestamp(),
        })
        lastChangeController.onHistoryStored(item.id, item.savedId)
      })
      .finally(() => {
        endSaveTask?.()
        if (item.saveTask == task) {
          delete item.saveTask
          item.saving = false
          item.savingText = null // required when saving == false
          items = items // trigger svelte render for saving state change
          // local intent for this document ENDS HERE: a change deferred behind it reconciles now.
          // a NEWER task means intent continues, and that task's own finally schedules instead
          scheduleReconcile(item)
        }
      }))
    endSaveTask = saveTasks.begin()

    return task
  }

  // https://stackoverflow.com/a/9039885
  function isIOS() {
    if (typeof navigator == 'undefined') return false
    return (
      ['iPad Simulator', 'iPhone Simulator', 'iPod Simulator', 'iPad', 'iPhone', 'iPod'].includes(navigator.platform) ||
      // iPad on iOS 13 detection
      (navigator.userAgent.includes('Mac') && 'ontouchend' in document)
    )
  }
  // https://stackoverflow.com/a/6031480
  function isAndroid() {
    if (typeof navigator == 'undefined') return false
    return navigator.userAgent.toLowerCase().includes('android')
  }

  const android = isAndroid()
  const ios = isIOS()
  // an active `t` Home Screen icon (hooks.server.js + app.html) or the marked native shell
  // (data-mindpage-edges on exact root, activated in app.html before styles or layout run)
  const translucent = isClient && document.documentElement.dataset.translucent === 'active'
  const shellEdges = translucent && document.documentElement.hasAttribute('data-mindpage-edges')

  function deleteItem(index, confirm_delete = null, confirm_msg = null): boolean {
    if (fixed) {
      _modal('can not delete item when viewing shared items')
      return false
    }
    const item = items[index]
    // by default, confirm if item has saved/saving text (not new item) & unique label
    confirm_delete ??= (item.savedText || item.savingText) && item.labelUnique
    if (confirm_delete && !confirm(confirm_msg || `Delete ${item.name}?`)) return false
    // savedId and the display name are read BEFORE itemTextChanged(index, '') clears labels:
    // savedId names the Firestore document and hidden store, while session item.id keys the
    // reload hold so it deduplicates cleanly with unsavedEntries and #pusher
    const { contextLabel, savedId } = item
    const ownDeleteLabel = item.labelUnique ? item.labelText || item.label : ''
    const deleteName = unsavedName(
      ownDeleteLabel,
      item.savingText ?? item.savedText,
      ownDeleteLabel ? '' : selectName(item)
    )
    // whether the query selects this item, read before the removal clears its label (see followSelection)
    const selectedBefore = selectsAlready(editorText, item)
    // a deleted item has no expansion: itemTextChanged merges item.expanded.item's tags into the
    // tag counts (tagsExpandedWithMacros), so a stale expansion kept the deleted label counted
    // and no tagger turned `missing` (the owner's report, 2026-10-01: the bridge's children carry
    // an `<<agent(...)>>` macro); the listener's removal below resets it the same way
    item.expanded = null
    itemTextChanged(index, '') // clears label, deps, etc
    items.splice(index, 1)
    if (index < hideIndex) hideIndex-- // back up hide index
    // update indices as needed by onEditorChange
    indexFromId = new Map<string, number>()
    items.forEach((item, index) => indexFromId.set(item.id, (item.index = index)))
    // deletion can affect ordering (e.g. due to missingTags), so we need onEditorChange
    // we also clear (or back up to contextLabel) query if deleted item was being targeted
    if (selectedBefore) {
      replaceStateOnEditorChange = true // do not create new entry
      editorText = contextLabel // can be ''
    }
    lastEditorChangeTime = 0 // disable debounce even if editor focused
    onEditorChange(editorText)
    if (item.running || item.acting) notifyRunningChange()
    if (
      selectedBefore &&
      contextLabel &&
      editorText == contextLabel &&
      !narrating &&
      !disableScrollingOnLayout &&
      !popStateScrollPending &&
      focusedItem < 0 &&
      items.some(item => item.target)
    ) {
      // scroll to the backed-up parent target as the arrow keys do (no history entry added;
      // yield if the query moves on, another item editor gains focus, a popstate restore is
      // pending, or the reader scrolls during the DOM wait)
      const scrollSeq = readerScrollSeq
      update_dom().then(() => {
        if (
          editorText == contextLabel &&
          !narrating &&
          focusedItem < 0 &&
          !popStateScrollPending &&
          readerScrollSeq == scrollSeq
        )
          scrollToTarget()
      })
    }
    deletedItems.unshift({
      time: item.savedTime,
      attr: _.cloneDeep(item.savedAttr),
      text: item.savingText ?? item.savedText, // use saving text if was saving
    }) // for /undelete
    noteDeletedSavedId(savedId)
    if (!readonly && savedId) {
      // the item's hidden store goes with it, but only once THIS delete has resolved: a rejected
      // owner delete never cascades (it is logged, as before, and a store it leaves is reported
      // then), and one still pending (offline) cascades when it lands. the principal is captured
      // here, before that wait, and rechecked after it. the store's name is IN FLIGHT from here
      // to the cascade's last word (see cascadingStores), so the report below does not announce
      // as an orphan a store that is about to go with its item. nothing is awaited: deleteItem
      // stays synchronous and callers read its boolean
      const db = getFirestore(firebase)
      const principal = user?.uid
      const store = 'global_store_' + savedId
      storePublisher.forgetOwner(store)
      // record a settled store that this tab does not owe a save to BEFORE issuing the owner
      // delete, so if this window goes away before the cascade finishes, the next load removes it
      // (storage access can throw; the note never keeps a deletion from happening)
      const holder = canonicalHolders(hiddenIndex()).get(store)
      const note =
        !anonymous && principal && holder && !holder.pending_create && !holder.adopt_id && !hiddenPersistence.owes(store)
          ? { name: store, id: holder.id, user: principal }
          : null
      if (note) updateOwedStoreCleanups(() => localStorage, entries => addOwedStoreCleanup(entries, note))
      cascadingStores.set(store, null)
      holdOwnerDelete(
        deleteHolds,
        db,
        item.id,
        deleteName,
        () => deleteDoc(doc(db, 'items', savedId)),
        () => cascadeStoreDelete(db, savedId, principal, 0, undefined, note),
        e => {
          console.error(e)
          settleStoreCascade(store, canonicalHolders(hiddenIndex()).has(store), note)
        }
      )
    }
    // this item's global_store_<id>, wherever the cascade leaves it or has yet to delete it, is
    // now an ORPHAN, and the listener echo of our own removal is classified as ours and skipped,
    // so nothing else requests the reclassification. requested AFTER the local removal (design §5
    // of notes/design/mind_page_hidden_gc.md in the vault repo): before the splice a usable
    // authority saw the owner still present and cleared the pending bit, so the orphan went
    // unreported until an unrelated event; and after the delete is issued, so that nothing the
    // report does can keep the delete from the server. a store whose cascade is in flight is
    // left out of this report, and reported at the cascade's last word if it stayed
    requestHiddenCleanup()
    // if deleted item was being navigated, go back to previous state
    // if (navigated && sessionStateHistoryIndex > 0) update_dom().then(() => history.back())
    return true
  }

  // delete an item and every item under it in the tree: the items whose ANCESTRY names its label
  // (the derived lineage, the textual levels with the tag parents spliced in, the relation the
  // arrow keys walk: a renamed node moved under this item by its hidden parent tag belongs, a
  // nested item moved elsewhere by its own does not; the vault's subtree_delete review 0),
  // confirmed as ONE batch (the count and the first names), the descendants first (deepest first)
  // and the item last, so the mindbox backs up to the item's context as a single deletion does;
  // the selection and its order are fixed before the first deletion (each deletion re-derives the
  // lineage), each index looked up by id just before deleteItem, so the undelete list holds every
  // one, the item first (the owner's shortcut for chat subtrees, 2026-10-02).
  // ONLY AN ITEM WITH A UNIQUE NAME HAS ITEMS UNDER IT: a label that several items carry is
  // nobody's name, and the items whose ancestry names it are under none of them (the owner,
  // 2026-11-28: every `#todo` item was asked about the items under the label `#todo`, and its
  // subtree deletion would have taken them)
  function subtreeDescendants(item) {
    const descendants = item?.label && item.labelUnique ? items.filter(other => (other.ancestors ?? []).includes(item.label)) : []
    descendants.sort(
      (a, b) => (b.ancestors?.length ?? 0) - (a.ancestors?.length ?? 0) || a.label.localeCompare(b.label)
    )
    return descendants
  }

  function formatSubtreeList(descendants) {
    const names = descendants.map(other => other.name)
    return names.slice(0, 10).join('\n') + (names.length > 10 ? `\n… and ${names.length - 10} more` : '')
  }

  // guards against stacking a second delete-with-children confirmation (or deleting behind it)
  // before Modal.svelte's show() microtask flips modal.visible() to true
  let deleteConfirmPending = false

  // (the promise is of whether the item was deleted, alone or with its subtree: false for a Cancel, for an item
  // that went meanwhile, for a subtree that holds unsaved typing, and where nothing was asked: a question of this
  // kind is open or pending. Behind another modal that is still to show, this one queues and the promise waits for
  // its own answer. The app's own callers do not wait for it: deleteAsking does, and passes `before`, which is
  // called first at every answer that asks for a deletion: see apply)
  function confirmDeleteWithDescendants(
    index: number,
    { fromEditor = false, descendants = null, before = null } = {}
  ): Promise<boolean> {
    if (deleteConfirmPending || modal.visible()) return Promise.resolve(false)
    const item = items[index]
    const shown = descendants ?? subtreeDescendants(item)
    if (!shown.length) return Promise.resolve(false)
    const { id } = item
    const shownIds = new Set(shown.map(other => other.id))
    const count = `${shown.length} item${shown.length == 1 ? '' : 's'}`
    const heading = literalText(`${item.name} has ${count} under it that would be left behind:`)
    const list = literalText(formatSubtreeList(shown)).replace(/\n/g, '<br>')
    const content = `${heading}\n\n<div class="delete-list">${list}</div>`
    deleteConfirmPending = true
    const apply = carryInput((choice: boolean | 'extra' | undefined): boolean | Promise<boolean> => {
      deleteConfirmPending = false
      // the caller's `before` first, at an answer that asks for a deletion: its code can change the page (a selection
      // reorders the list, so no index read before it holds after it), and where it throws nothing is deleted or
      // changed (the vault's list_delete review 1: called later, it made the deletion take another item)
      if ((choice === true || choice === 'extra') && before) {
        try {
          before()
        } catch (e) {
          console.error(e)
          return false
        }
      }
      const i = indexFromId.get(id)
      if (i === undefined) return false
      if (choice === true || choice === 'extra') {
        const current = subtreeDescendants(items[i])
        if (current.length && (current.length != shownIds.size || current.some(other => !shownIds.has(other.id)))) {
          // descendant membership changed while the question was open: delete nothing and ask again
          // (where every descendant went meanwhile, nothing is left to ask about: the item alone is deleted)
          return confirmDeleteWithDescendants(i, { fromEditor, descendants: current, before })
        }
        // a subtree's deletion would take what the open editor of an item under this one holds beyond what an
        // undelete brings back, the text last saved or being saved (deleteItem's record): typed and not saved, or
        // left there by a Run from that editor, which copies the typing into the item's own text too, so that
        // editorUnsaved alone is false for it (the vault's list_delete reviews 0 and 1). Nothing is deleted, and
        // the item is named. An open editor that holds no more than that record stands in no one's way
        const typed =
          choice === 'extra'
            ? current.find(
                other =>
                  other.editing &&
                  other.editorText != null &&
                  removeZWSP(other.editorText) != removeZWSP(other.savingText ?? other.savedText ?? '')
              )
            : undefined
        if (typed) {
          _modal(literalText(`can not delete the items under ${items[i].name}: ${typed.name} has unsaved changes (save or cancel that edit first)`))
          return false
        }
        items[i].editing = false
        items[i].focused = false
        const ta = textArea(i)
        if (ta && document.activeElement == ta) ta.blur()
        if (choice === 'extra' && current.length) return deleteSubtree(i, false /* confirmed in modal */, current)
        return deleteItem(i, false /* confirmed in modal */)
      } else if (fromEditor && items[i].editing) {
        textArea(i)?.focus()
      }
      return false
    })
    return _modal(content, {
      confirm: 'Delete item',
      extra: 'Delete subtree',
      cancel: 'Cancel',
      background: 'cancel',
      style: 'display: flex; flex-direction: column; max-height: calc(100vh - 20px); max-height: calc(100dvh - 20px)',
    }).then(apply, err => {
      deleteConfirmPending = false
      console.error(err)
      return false
    })
  }

  // a deletion asked for by item code (Item.delete_asking) that asks what the app's own asks, as the shortcut
  // does: an item with items under it gets the question above, and its answer is awaited; any other is
  // deleted as Item.delete deletes it, at once (item code that acts on the outcome within its gesture still can)
  function deleteAsking(index: number, confirm_delete = null, before: (() => void) | null = null): boolean | Promise<boolean> {
    if (fixed) {
      _modal('can not delete item when viewing shared items')
      return false
    }
    const descendants = subtreeDescendants(items[index])
    if (!descendants.length) return deleteItem(index, confirm_delete)
    return confirmDeleteWithDescendants(index, { descendants, before })
  }

  function deleteSubtree(index: number, confirm_delete = true, preselected = null): boolean {
    if (fixed) {
      _modal('can not delete items when viewing shared items')
      return false
    }
    const item = items[index]
    const descendants = preselected ?? subtreeDescendants(item)
    if (confirm_delete) {
      const listed = formatSubtreeList(descendants)
      const count = `${descendants.length} item${descendants.length == 1 ? '' : 's'}`
      const msg = descendants.length ? `Delete ${item.name} and ${count} under it?\n\n${listed}` : `Delete ${item.name}?`
      if (!confirm(msg)) return false
    }
    // suppress per-item layout/delete scrolls across intermediate descendants only when the root
    // itself is selected at entry, so a root/keyboard batch scrolls at most once (on the root)
    // while an API batch with a tag-child or unrelated selection keeps its scroll
    const prevDisableScroll = disableScrollingOnLayout
    if (selectsAlready(editorText, item)) disableScrollingOnLayout = true
    try {
      for (const other of descendants) {
        const i = indexFromId.get(other.id)
        if (i !== undefined) deleteItem(i, false /* confirmed as the batch */)
      }
    } finally {
      disableScrollingOnLayout = prevDisableScroll
    }
    const i = indexFromId.get(item.id)
    return i === undefined || deleteItem(i, false /* confirmed as the batch */)
  }

  function onItemEditing(
    index: number,
    editing: boolean,
    cancelled: boolean = false,
    run: boolean = false,
    e: KeyboardEvent = null
  ) {
    // console.debug(`item ${index} editing: ${editing}, editingItems:${editingItems}, focusedItem:${focusedItem}`);
    let item = items[index]

    // if a remote change was held back during an active IME composition, apply it before reading
    // editorText so saving/running keeps both and cancelling compares against the right draft
    if (!editing) flushPendingRemoteToOpenEditor(item)

    // copy item.text to item.editorText or vice versa
    // make sure to remove any ZWSPs from editorText
    // (a cancellation or deletion that has to ask first copies nothing: the draft stays in the editor while the app
    // asks and after a Cancel, so that asking changes nothing. the item's own text, which its code reads, a save of
    // its time or attributes writes and the bridge is sent, changes only when an edit ends)
    const draft = editing ? null : item.editorText.replace(/\u200B/g, '')
    const asks = !editing && cancelled && draft != item.savedText && !item.saving
    const deleteIntent =
      !editing &&
      !asks &&
      (cancelled
        ? !(item.savingText ?? item.savedText).trim()
        : !!e?.['_delete'] || !!e?.['_deleteClick'] || (draft ?? '').trim().length == 0)
    if (!editing && !cancelled && !deleteIntent && hasFixedRemovalHold(item) && draft != item.savedText) {
      item.editing = true
      items = items
      blockFixedSave(item, draft)
      return
    }
    if (editing) item.editorText = item.text
    else if (!asks && !deleteIntent) item.text = draft

    // if cancelled, restore savedText (or savingText if saving)
    // we do not restore time so item remains "soft touched"
    // we also do not restore attr
    if (cancelled) {
      const discardEdits = () => {
        // item.time = item.savedTime;
        // item.attr = _.cloneDeep(item.savedAttr);
        item.text = item.savingText ?? item.savedText
        item.editorText = item.text
        // invalidate item elem in case saved/saving text was rendered/cached
        _item(item.id).invalidate_elem_cache({ force_render: true, render_delay: 0 })
        // note we still have to save attribute changes, see _update_attr_async
        if (attrNeedsSave(item)) saveItem(item.id)
      }
      // confirm cancellation when there are unsaved changes and item is not already saving
      if (asks) {
        _modal(`Discard unsaved changes to ${item.uniqueLabel || 'item'}?`, {
          confirm: 'Discard',
          cancel: 'Cancel',
          background: 'cancel',
        }).then(
          // (the discard is the key's or the click's that asked for it: its intent is captured before the dialog's wait)
          carryInput((confirmed: boolean) => {
            if (confirmed) {
              const current = indexFromId.get(item.id)
              if (current === undefined) return
              const target = items[current]
              if (!(target.savingText ?? target.savedText).trim()) {
                // discarding this edit would delete the item: if items are under it, decide
                // the deletion before clearing its backing text or saving attributes
                if (fixed) {
                  _modal('can not delete item when viewing shared items').then(() => textArea(target.index)?.focus())
                  target.editing = true
                  return
                }
                if (deleteConfirmPending || modal.visible()) {
                  target.editing = true
                  return
                }
                const descendants = subtreeDescendants(target)
                if (descendants.length) {
                  target.editing = true
                  confirmDeleteWithDescendants(current, { fromEditor: true, descendants })
                  return
                }
              }
              discardEdits()
              target.editing = false
              onItemEditing(current, false, false /* do not treat as cancellation, already discarded */)
            }
          })
        )
        item.editing = true // back to editing for now (the editor keeps its draft, the item its text)
        if (item.remoteConflict) items = items
        return
      }
      if (!deleteIntent) discardEdits()
    }

    if (deleteIntent) {
      // deletion in fixed (shared) mode is disallowed
      if (fixed) {
        _modal('can not delete item when viewing shared items').then(() => textArea(item.index)?.focus())
        item.editing = true
        return
      }
      // do not stack a second delete dialog or delete behind an open modal
      if (deleteConfirmPending || modal.visible()) {
        item.editing = true
        return
      }
      // if this item has items under it in the tree, ask in the app's modal before deleting
      const descendants = subtreeDescendants(item)
      if (descendants.length) {
        item.editing = true
        confirmDeleteWithDescendants(index, { fromEditor: true, descendants })
        return
      }
      // no items under it: preserve existing single-item delete behavior
      if (cancelled) {
        item.text = item.savingText ?? item.savedText
        item.editorText = item.text
        if (attrNeedsSave(item)) saveItem(item.id)
      }
      if (!item.log) item.time = Date.now()
      // skip confirmation for editor shortcut on non-empty draft for consistency with global shortcut
      const confirm_delete = (draft ?? '').trim() && e?.['_delete'] ? false : null
      const confirm_msg = `Delete ${item.uniqueLabel || 'item'}?`
      if (!deleteItem(index, confirm_delete, confirm_msg)) {
        textArea(item.index)?.focus() // refocus on editor
        item.editing = true
      }
      return // item deleted (or kept open on cancel)
    }

    // update time for non-log item (suppress automatic touch while a fixed-page removal hold is active)
    if (!item.log && !hasFixedRemovalHold(item)) item.time = Date.now()

    if (editing) {
      // started editing
      item.editingPromoted = false
      item.remoteConflict = false
      item.pendingRemoteBase = null
      item.composing = false
      editingItems.push(index)
      pushController.onBlockerStateChange()
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(editorText) // editing state (and possibly time) has changed
      // retreat to minimal hide index to focus on edited item
      // hideIndex = hideIndexMinimal
      // layout above does not trigger focus/scroll since editor is not rendered at that point
      // if (ios) textArea(-1).focus(); // allows refocus outside of click handler
      // on ios we still need a well-timed focus() call to bring up the keyboard
      // as in onEditorDone, update_dom turns out to be too slow to switch focus but tick works
      const dispatchTime = Date.now()
      tick().then(() => {
        textArea(item.index)?.focus()
        lastFocusedEditElement = textArea(item.index) // prevent refocus/scroll in layout (e.g. after resize)
        if (lastScrollTime < dispatchTime) restoreItemEditor(item.id) // scroll to caret
      })
    } else {
      // stopped editing
      item.editingPromoted = false
      item.remoteConflict = false
      item.pendingRemoteBase = null
      item.composing = false
      editingItems.splice(editingItems.indexOf(index), 1)
      // NOTE: onItemFocused may not get invoked (and item.focused may remain true) on destroyed editors
      if (focusedItem == index) {
        focusedItem = -1
        item.focused = false
      }
      const selection = selectionOf(item) // read before the text changes the item's name
      itemTextChanged(index, item.text, true, true, false, false, !cancelled /* save_intent */)
      // clear _output and execute javascript unless cancelled
      if (run && !cancelled && item.runnable /* just updated */) {
        item.text = clearRunArtifacts(item.text)
        itemTextChanged(index, item.text, true, true, false, false, true /* save_intent */) // updates tags, label, deps, etc before JS eval
        appendJSOutput(index)
      }
      // remember item for resumeLastEdit
      // if (!cancelled) lastEditItem = item.id;
      lastEditItem = item.id
      // if alt/option+cmd are held together, restore (i.e. do not modify) savedTime
      if (e?.altKey && e?.metaKey) item.time = item.savedTime
      if (!cancelled && (item.time != item.savedTime || item.text != item.savedText || attrNeedsSave(item)))
        saveItem(item.id)
      if (fixed && item.savedId && deferredRemoteChanges.has(item.savedId) && !hasLocalIntent(item))
        scheduleReconcile(item)

      // a query that selected the item follows it to its new name, unless a run's code has navigated since
      // (followSelection)
      followSelection(item, selection)
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(editorText) // item time and/or text may have changed

      // NOTE: we do not focus back up on the editor unless we are already at the top
      //       (especially bad on iphone due to lack of keyboard focus benefit)
      if (editingItems.length > 0 || scroller.scrollTop == 0) focusOnNearestEditingItem(index)

      // scroll up to item to bring it to ~upper-middle of page, snapping up to header
      // (most helpful for items that are much taller when editing)
      if (!narrating) {
        update_dom().then(() => {
          const div = document.querySelector('#super-container-' + item.id)
          if (!div) return // item deleted or hidden
          const itemTop = scrollTopOf(div)
          if (itemTop < scroller.scrollTop)
            scrollTo(Math.max(pageTop(), itemTop - visualViewport.height / 4))
        })
      }
    }
  }

  // WARNING: onItemFocused may NOT be invoked when editor is destroyed
  function onItemFocused(index: number, focused: boolean) {
    if (focused) {
      focusedItem = index
      if (!ios && !android) focus() // on mobile, element focus stays local (trusted press/key claims app focus)
    } else focusedItem = -1
    // console.debug(
    //   `item ${index} focused: ${focused}, focusedItem:${focusedItem}`
    // );
  }

  function onItemEdited(index: number, text: string) {
    lastEditTime = Date.now()
  }

  // `own_editor`: the run was asked for from THIS item's own editor (its edit menu's Run, its Option+Enter):
  // `true` at the gesture. an installed item's inputs are then the ones its editor shows (see its branch
  // below). that an editor is open says nothing of who asked, and a run can WAIT (for previews, for an
  // Option-run's dependencies) while its item's edit is discarded or changed: so the draft is taken ONCE,
  // at the gesture, a run that waited is carried on with that string, and the installed branch runs it only
  // while the editor still holds exactly that draft, and does nothing otherwise (neither a discarded input
  // nor a newer draft was asked for). never passed to a dependency's run, an autorun, or a /run item's run
  function onItemRun(index: number = -1, e: MouseEvent = null, touch_first = true, own_editor: boolean | string = false) {
    if (index < 0) index = focusedItem
    let item = items[index]
    const draft_of = (item): string | null => (item.editing ? item.editorText.replace(/\u200B/g, '') : null)
    const own_draft: string | false = own_editor === true ? (draft_of(item) ?? false) : own_editor

    // if alt-modified, run all runnable dependencies (sequentially) before running this item
    if (e?.altKey) {
      // THE RECORDS THIS RUN TAKES, not their ids: an item can leave the page and come back under its
      // id while the run waits (on a shared page, its key removed and restored from another tab: the
      // removal takes its record out of the page, the addition makes a new one), and the record then
      // at that id is not the one this run marked or holds, and another run can hold it. so at each of
      // the Option-run's own steps (the dispatch of a run, a release, the parent's status and its
      // clearing) the record is asked whether it is still the one on the page (`current`). a run once
      // dispatched is the ordinary Run's, which can wait again and looks its item up by id, as on the
      // released base (the vault's issue "Ordinary Run Looks Records Up By Id After An Await")
      const current = record => items[indexFromId.get(record.id)] === record
      _item(item.id).running = true
      // (each run of the chain is the gesture's: its intent is captured here, before the waits for the
      // dependencies, and handed to every run, the parent's last one included, see userInput)
      const run = carryInput((index: number, own: string | false = false) => onItemRun(index, null /* no alt-runs */, touch_first, own))
      return (async () => {
        const runnable_deps = item.deps.filter(dep => (__item(dep).runnable ? dep : null)).filter(s => s)
        // each dependency is marked running until its run ends by ONE counted reference of this
        // run's, taken here on its record (as the `running` setter takes one, but without its
        // re-ranking, as the marking had none: each dependency's run re-ranks the items) and
        // released, that one alone, when the dependency's run ends, or when the loop ends before
        // it does. so a dependency that another run holds keeps that run's reference, and what its
        // mark shows of that run. (until 2026-11-19 the marking wrote `true` and then `false` over
        // the count: the other run's reference was gone, its mark with it, and its own release
        // then logged that the item was not running.) a dependency whose record is no longer on
        // the page when its turn comes (gone, or back as a new record) is a MISSING one: as the
        // lookup of a missing dependency always has, it stops the loop, the holds that remain are
        // released, and neither the dependencies after it nor the parent run. its record's hold is
        // no one's to release, and a new record under its id keeps its own count and fill. a PARENT
        // that has left the page stops the loop the same way, asked at the top of each dependency's
        // turn, before any more of its work is started (an input can write items or start other
        // work, which balanced counts do not undo)
        const records = new Map<string, any>(runnable_deps.map(dep => [dep, __item(dep)]))
        const held = new Set<string>(runnable_deps)
        const release = (dep: string) => {
          if (!held.delete(dep)) return // released already
          const record = records.get(dep)
          if (current(record)) countRunning(record, false) // (asked first: countRunning's end of the display looks the item up by its id)
        }
        for (const dep of held) countRunning(records.get(dep), true)
        try {
          for (let dep of runnable_deps) {
            if (!current(item)) throw new Error(`item ${item.id} deleted`) // the parent left the page: no more of its work
            const record = records.get(dep)
            if (!current(record)) throw new Error(`item ${dep} deleted`) // a missing dependency
            _item(item.id).status = `running ${record.name} …`
            try {
              await run(record.index) // (the gesture's, as the parent's run below: see `run` above)
            } finally {
              release(dep)
            }
          }
        } finally {
          for (const dep of [...held]) release(dep) // the loop ended early: the dependencies it did not reach
        }
        // (the parent's cached index is another item's once its record has left the page)
        if (!current(item)) throw new Error(`item ${item.id} deleted`)
        _item(item.id).status = 'running …'
        return run(item.index, own_draft)
      })().finally(() => {
        if (!current(item)) return // its record left the page: a new one under its id holds nothing of this run's
        _item(item.id).status = ''
        _item(item.id).running = false
      })
    }

    // preview all previewable items before running
    const pending_previews = items.filter(item => item.previewable).map(previewItem)
    if (pending_previews.length) {
      // (the run is the click's: its intent is captured here, before the wait for the previews, see userInput)
      return Promise.all(pending_previews).then(
        carryInput(() => {
          // the record that asked, looked up again by its id (as the Option-run does above): one that was
          // removed or replaced while the previews ran is not run, and nothing of its run (its editor's
          // draft least of all) goes to whatever stands at its old index. it is an ERROR, as the
          // Option-run's own: an Option-run that awaits this run as a dependency's must stop there
          // and not go on to its parent
          if (items[indexFromId.get(item.id)] !== item) throw new Error(`item ${item.id} deleted`)
          return onItemRun(item.index, e, touch_first, own_draft)
        })
      )
    }

    // create separate "run item" for installed items
    if (item.attr?.source) {
      if (!item.name.startsWith('#')) {
        _modal('cannot run unnamed installed item')
        return
      }
      const run_name = item.name + '/run'
      let run_item = _item(run_name, { silent: true })

      // copy only input blocks, prepend label and dependency on parent
      // NOTE: this must accept the SAME blocks as the runnable flag above (which decides whether
      // the button is shown at all). it did not: hidden/removed input blocks made an item
      // runnable but matched nothing here, so `match` returned null and `.join` threw an
      // uncaught TypeError — every installed item whose inputs are all hidden (e.g. the
      // #agent/chat/* providers, whose only block is js_input_removed) had a dead run button
      const input_regex = inputBlockRegExp() // the SAME grammar the runnable flag uses
      // SOURCE-SIDE selection via the edit seam (reviews 148 §1.2, 150 §2.3): the match
      // runs over the grammar view -- so a candidate-nested js_input is never selected --
      // and restoration carries a candidate INSIDE a selected input into the child as its
      // exact raw envelope (the child's own scanner masks it), never as a literal marker.
      // suffix normalization (hide inputs via _removed, without doubling an existing
      // suffix) also happens on the grammar view, so it cannot rename a nested opener
      // inside a restored envelope. candidates outside the selected inputs are dropped.
      // a Run from the item's OWN editor reads the inputs its owner saw there at the gesture (own_draft, see
      // the head of this function), as the in-place run below adopts the draft. any other run (an autorun, a
      // dependency's run in another item's Option-run, a run asked for by code) reads the item's text, an
      // open editor or not: a draft is not run before its owner runs or saves it. the item's own text and
      // its stored source are not touched here
      if (own_draft !== false && draft_of(item) !== own_draft) return // the editor closed or its draft changed while the run waited
      const source_text = own_draft !== false ? own_draft : item.text
      let inputs_text: string | null = null
      try {
        inputs_text = editInertText(
          source_text,
          grammar => {
            const inputs = grammar.match(input_regex)
            if (!inputs) return '' // no inputs: drops everything; refused below
            return inputs
              .join('\n')
              .trim()
              .replace(input_regex, m => m.replace(/_input(?:_hidden|_removed)?(?= |$)/im, '_input_removed'))
          },
          { allowDrop: true }
        )
      } catch {
        inputs_text = null // an unclaimable candidate split: refuse rather than leak
      }
      if (!inputs_text) {
        // a draft whose last input was removed (a Run from the item's own editor: the button shows by the
        // saved text), or the two regexes drifting apart: a modal beats an uncaught error
        _modal(`cannot run installed item ${item.name}: no input blocks found`)
        return
      }
      let run_text = run_name + ' ' + item.label.replace(/^#/, '#_') + '\n' + inputs_text

      // focus on run item (w/o scrolling) unless it (or a descendant) is already focused
      if (!editorText.trim().toLowerCase().startsWith(run_name.toLowerCase())) {
        const wasScrollingDisabled = disableScrollingOnLayout
        disableScrollingOnLayout = true
        lastEditorChangeTime = 0 // force immediate update
        forceNewStateOnEditorChange = true // force new state
        onEditorChange(run_name)
        disableScrollingOnLayout = wasScrollingDisabled
        // in case code depends on mindbox text, update it now
        // alternative is to dispatch the running pending on dom update
        textArea(-1).value = run_name
      }

      if (!run_item) {
        run_item = _create(run_text, { run: true })
        if (!run_item) throw new Error('failed to create new item to run')
      } else {
        // if js_input modified, confirm overwrite
        if (
          hash(run_item.read('js_input')) != _item(item.id).global_store.run_hash &&
          !confirm(`Overwrite changes in js_input block in ${run_name}?`)
        )
          return
        run_item.write(run_text, '' /* replace whole item */)
        onItemRun(run_item.index, e, touch_first)
      }
      // store hash of js_input to detect changes to js_input block in run item
      _item(item.id).global_store.run_hash = hash(run_item.read('js_input'))
      return
    }

    const runItem = () => {
      const index = indexFromId.get(item.id)
      if (index === undefined) return // item deleted
      // ONE range for the whole run: the editor's selection as it stands once a held-back remote
      // change is in, by raw characters and with its direction. the run writes the editor twice
      // (the old output cleared, then the new one in), and a range read again at the second write
      // would be the first write's, cut to the shorter text in between: a second Run collapsed a
      // selection below the output (the code review of 2026-11-29). it is put back against the
      // final text also where item code has written that text already
      let range = null
      if (item.editing) {
        flushPendingRemoteToOpenEditor(item)
        range = openEditorRange(item)
        item.text = item.editorText.replace(/\u200B/g, '')
      }
      item.text = clearRunArtifacts(item.text)
      if (item.editing) writeOpenEditorText(item, item.text, undefined, range)
      const selection = selectionOf(item) // read before the text changes the item's name
      itemTextChanged(index, item.text) // updates tags, label, deps, etc before JS eval
      const jsout = appendJSOutput(index) // can return promise
      item.time = Date.now()
      if (item.editing) writeOpenEditorText(item, item.text, undefined, range)
      // a query that selected the item follows it to its new name, unless the run's code has navigated since
      // (followSelection)
      followSelection(item, selection)
      lastEditorChangeTime = 0 // force immediate update (editor should not be focused but just in case)
      onEditorChange(editorText) // item time/text has changed
      return jsout // can be promise
    }
    // run immediately if touch_first == false OR if item is editing (so touch is redundant)
    if (!touch_first || item.editing) return runItem()
    else {
      // touch first to avoid delayed scroll-to-top on cpu-intensive runs
      onItemTouch(index)
      return update_dom().then(carryInput(runItem)) // return promise to allow pending dependents for alt-modified runs (see above); the user's input carried (see userInput)
    }
  }

  function onItemSave(index: number = -1, e: MouseEvent = null) {
    if (index < 0) index = focusedItem
    const item = items[index]
    if (!item.editing) return // should not happen unless editing
    if (hasFixedRemovalHold(item)) return void blockFixedSave(item, item.savedText)
    flushPendingRemoteToOpenEditor(item)
    // fetch editor text into item.text, remove any ZWSPs
    item.text = item.editorText.replace(/\u200B/g, '')
    item.remoteConflict = false

    // note we want to trigger itemTextChanged, which e.g. will trigger _on_item_change based on deephash change, NOT based on change from savedText, which can be somewhat arbitrary when saves get delayed/chained and cause user edits (to item.text) to get bundled into the delayed save without triggering itemTextChanged/_on_item_change; note coupling itemTextChanged/_on_item_change with user-triggered save is pretty intuitive even though technically it is not necessary (e.g. triggering could always get delayed until close of editing as a rule)
    // if (item.text != item.savedText) itemTextChanged(index, item.text)
    const selection = selectionOf(item) // read before the text changes the item's name
    itemTextChanged(index, item.text, true, true, false, false, true /* save_intent */) // updates item.time on deephash change
    saveItem(item.id, false /* silent */) // save and indicate saving

    // a query that selected the item follows it to its new name (followSelection)
    followSelection(item, selection)
    lastEditorChangeTime = 0 // disable debounce even if editor focused
    onEditorChange(editorText)
  }

  // whether `item` is the window's selection already (shared by onItemTouch and selectItem: a query with
  // extra terms, a labeled item's id reference, or a pending typed change is not this selection)
  const isSelected = (item): boolean => selectsAlready(editorText, item) && !!item.target && !editorChangePending

  // the app's single click entry for an item's number (Item.svelte's window._handleNumberClick -> here):
  // maps the item id to its current index and delegates to onItemTouch (nothing for an id that is gone)
  function onNumberClick(id: string, e: MouseEvent = null) {
    const index = indexFromId.get(id)
    if (index === undefined) return
    onItemTouch(index, e)
  }

  // a click on an item's number (Item.svelte's onIndexClick via window._handleNumberClick -> onNumberClick),
  // and a run's touch (onItemRun, without an event). What the click asks for is decided in
  // src/number_click.ts, from the modifiers held and whether this item is already the window's selection
  // (`isSelected`, above; the button's green `matching` class still means the item matches the query and no
  // longer says what a click does): a plain click SELECTS any other item whatever its number's colour, and
  // MOVES only the item that is already selected (its time set to now and saved: the item goes up as far as
  // its time takes it, since the ranking reads its other criteria first; the owner, 2026-11-29); Shift+click
  // always selects; Option, Cmd and Option+Cmd move as before. A select asks for no save, so it comes
  // before the #log question, which only a click that moves the item asks
  function onItemTouch(index: number, e: MouseEvent = null) {
    const action = numberClick(e, isSelected(items[index]))
    if (action == 'select') {
      selectItem(items[index].id)
      return
    }
    if (items[index].log && !confirm(`Modify time for #log item?\ncreation time/ordering will be lost`)) return
    // if (items[index].time > newestTime) console.warn('invalid item time')
    if (items[index].time > newestTime) newestTime = items[index].time
    if (action == 'back') {
      // move item time back 1 day, or 30 days if shift is also held
      items[index].time = items[index].time - (e.shiftKey ? 30 : 1) * 24 * 3600 * 1000
    } else if (action == 'down') {
      if (index == items.length - 1 || items[index].time < items[index + 1].time) {
        _modal('can not move item down')
        return
      }
      items[index].time = items[index + 1].time - 1
    } else if (action == 'up') {
      if (index == 0 || items[index].time > items[index - 1].time) {
        _modal('can not move item up')
        return
      }
      items[index].time = items[index - 1].time + 1
    } else {
      items[index].time = Date.now()
    }
    saveItem(items[index].id)
    regroupTimeRowsPending = regroupTimeRowsForced = true // an explicit time change (the index button; a run with touch_first): the next layout regroups the time rows, whatever it moves
    if (!e) armNoTargetScroll()
    lastEditorChangeTime = 0 // force immediate update (editor should not be focused but just in case)
    onEditorChange(editorText) // item time has changed
    // onEditorChange(""); // item time has changed, and editor cleared
  }

  // SELECTING AN ITEM (the owner, 2026-11-18): the view of that item, as a click on a tag that names it
  // gives. ONE path for every select that is not a tag's or a link's own click: a click on the item's number
  // (onItemTouch) and item code (_Item.select: a todo's row in the #todoer widget and its notifications,
  // which set the MindBox themselves before, a typed query's entry that the next row's click replaced).
  // - The query becomes the item's SELECT NAME (selectName, src/number_click.ts): its label when that is
  //   unique (under its label the app lists the item's children and its keyboard navigation works), else
  //   its id reference in the form that outlives the tab, `id:<saved id>`, as soon as the item's creation is
  //   acknowledged (`savedId`, as the copy shortcut names an item). THE TAB-ONLY WINDOW: an item created in
  //   this tab and selected BEFORE that acknowledgement is selected by the tab's own id; that view works in
  //   this tab, and its address and its history entry name nothing after a reload or in another tab (a
  //   reload reads the documents' ids). The window lasts as long as the write does: a slow or an offline one
  //   keeps it open for the whole outage. What writes such an entry meanwhile is a box creation whose text
  //   left `id:<tab id>` in the box (onEditorDone, `createdBoxId`) or a FRESH selection of the item by its
  //   id (from a number, a todo's row or item code): an item with a unique label is selected by the label,
  //   which works throughout, and a select of a selection already shown and settled adds no entry. WHICH
  //   ENTRY FOLLOWS: when a creation wrote `id:<tab id>` into the box (`createdBoxId`), its acknowledgement
  //   updates the CURRENT history entry in place to `id:<saved id>` whenever the box holds that exact text
  //   at acknowledgement time — whether that is the creation's own entry or a later entry written meanwhile
  //   by a fresh select of the same item (create A offline, select B, Shift+click A's number, come back
  //   online: the later current entry gets `id:<saved id>` and the creation's own earlier entry keeps
  //   `id:<tab id>`). Every other entry written before the acknowledgement — one no longer current then, or
  //   any entry for a creation that did not write `id:<tab id>` into the box — is left as written (so is a
  //   select of the same view afterwards; one from another view uses the saved id). A LIMIT LEFT AS IT IS,
  //   not a necessity: the
  //   creation already reserves its document's id before the write (onEditorDone maps it to the tab's id
  //   and issues setDoc on it) and publishes it as `savedId` at the acknowledgement; naming an item by the
  //   reserved id earlier would be a navigation decision of its own, which this change does not take. What
  //   outlives the tab is therefore the selection of a PERSISTED item, on a writable notebook.
  //   Without the space a tag's click appends for the text typed after it: the box is not left focused.
  // - In a history entry of its own, final like a tag's click and forced, whatever the entry shown is: Back
  //   returns to the view the select was made in, and a reload or a query typed afterwards keeps the entry.
  //   AT ITS PLACE: the live position is written on the entry being left first, through the writer the
  //   scroll listener uses (updateState: for the view shown, kept through a stop's return, never on a
  //   position that is not the entry's), under two conditions that are this select's own: nothing before the
  //   page has taken its first-load position, and nothing while a traversal's restore is pending (the page
  //   then still shows the departed view under the destination's index). The listener's write comes 250 ms
  //   after a scroll and is dropped once the entry is left, so a reader who scrolled and clicked within that
  //   time came back to the position from before the scroll.
  // - NO ENTRY when the view shown is this selection already (selectsAlready: the query is the select name
  //   or the item's other id spelling, trimmed and without case; `#name ` after a tag's click): there is no
  //   other view to return to, and the page only scrolls. The view SHOWN, not the box's text: a name typed
  //   or pasted into the box is `editorText` at once and is applied when its debounce ends, and until then
  //   the list is the previous query's (a change is pending, and the item is not the target). A select made
  //   then applies at once like any other, which disarms that debounce (onEditorChange); skipped, it left
  //   the previous target shown and scrolled to, and the debounce then recorded the name as a typed query,
  //   which replaces an entry that is not final.
  // - The page scrolls to the item where it is out of view, as after a tag's click (scrollToTarget).
  // - No save is asked for. The query's ranking touches times as it does for every query: the target's (a
  //   soft touch, which Back undoes; never a #log item's, so no #log question is asked) and those of items
  //   being edited or run. A save asked for on other grounds reads the item when its turn comes, and stores
  //   a soft-touched time if the item holds one then.
  // - The MindBox gives up the focus, as it did when the widget set it: the page scrolls away from it (a
  //   phone would keep its keyboard over the item). An item's editor is left as it is: a click on a number
  //   has taken the focus from it already, as every click outside an editor does.
  // Whatever the item is doing (being edited, saving, running), and on a visitor's page, where nothing is
  // saved: a select changes the view alone.
  // A SHARED (fixed) page selects nothing: it shows no MindBox, its matching and target are off (no item is
  // ever selected there, and no number is ever green) and a query that names an item shows that item alone
  // only for some names (onEditorChange looks the lowercased query up among the names as written), so a
  // select would add a history entry that changes nothing on the page for the others. (A plain click on a
  // number there used to set the item's time, which moves nothing on a page in the sharer's order, and to
  // save it when the visitor was the sharer.)
  // Returns whether the item was selected: false on a shared page and for an item deleted meanwhile
  function selectItem(id: string): boolean {
    const index = indexFromId.get(id)
    if (index === undefined || fixed) return false
    const item = items[index]
    textArea(-1)?.blur()
    forgetMindboxRestore()
    if (!isSelected(item)) {
      if (headerScrolled && !popStateScrollPending) updateState(scrollStamp(scroller.scrollTop))
      forceNewStateOnEditorChange = true // a new entry, like a tag's click
      finalizeStateOnEditorChange = true // kept by a reload and by a query typed afterwards
      tick().then(() => editor.setSelection(editorText.length, editorText.length))
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(selectName(item))
    }
    if (!narrating) scrollToNewTarget()
    return true
  }

  // THE QUERY FOLLOWS ITS ITEM through a change of the item's name (a label added, changed or removed by an
  // edit, a run or a save) and through its deletion (deleteItem). Whether the query is the item's selection
  // is asked BEFORE the change, of the item as it is then (selectsAlready: its unique label, or either
  // spelling of an unnamed item's id), and kept as that query, to the letter, with the name a select gave
  // the item then (null: the query is not its selection). The item's `name` is no test for that: for an
  // unnamed item created in this tab it is the tab's own id, while a select writes the saved one, so a
  // selected todo that was given a label kept its id's view, and one deleted left its dead id in the box
  // and the address. After the change the query becomes the name a select gives the item NOW (never `name`:
  // with its label removed, the tab's id was back in the address), in the same history entry, on two
  // conditions: that name has changed, and the query is STILL the one captured, as it was written (its id
  // spelling, its case and its trailing space are whatever was accepted at the capture, so an untouched
  // query always passes). A run executes the item's own code between the capture and the follow
  // (appendJSOutput, synchronously): a navigation that code makes, a select of another item with its own
  // history entry, is the query by then, and it stays. Followed on the capture alone, the query went back
  // to the renamed item and the replacement was asked of the entry that navigation had just written
  const selectionOf = (item): { query: string; name: string } | null =>
    selectsAlready(editorText, item) ? { query: editorText, name: selectName(item) } : null
  function followSelection(item, selection: { query: string; name: string } | null) {
    if (!selection || editorText !== selection.query || selectName(item) == selection.name) return
    replaceStateOnEditorChange = true // do not create new entry
    editorText = selectName(item)
  }

  function onItemUpdate(index: number) {
    onEditorDone('/_update ' + items[index].label)
  }

  function onCommandClick(cmd: string, _e: MouseEvent) {
    if (fixed) return
    const dispatch = (text: string) =>
      onEditorDone(text, null, false, false, true, null, null, false, false, false /* mindbox */)
    const bound = oneTapCommand(cmd, items, { preview: user?.uid === PUBLISHER_UID && !anonymous })
    if (bound) {
      dispatch(bound)
      return
    }
    const run = carryInput(() => dispatch(cmd))
    void (async () => {
      const confirmed = await _modal({
        content: confirmCommandContent(cmd),
        confirm: 'Run',
        cancel: 'Cancel',
        background: 'cancel',
      })
      if (confirmed === true) run()
    })()
  }

  function onItemPush(index: number) {
    if (!_item('#pusher')) {
      _modal(`can not push ${items[index].name}, #pusher must be installed first`)
      return
    }
    // the manual push, for both of its controls (the push button of the item's editor and the
    // push circle by its number), dispatched as a command with the MindBox left out of it: as
    // the box's own command it replaced the box's text with `/push <name>` at once and cleared and
    // blurred the box when the pusher was done, so a draft in the box was lost, and with it what
    // was typed while the push was still at work (the review of 2026-11-19; the button had done
    // so all along, and a circle can be clicked while composing)
    onEditorDone('/push ' + items[index].name, null, false, false, true, null, null, false, false, false /* mindbox */)
  }

  function onItemPreview(index: number) {
    previewItem(items[index])
  }

  function editItem(index: number) {
    items[index].editing = true
    items[index].editingPromoted = false
    items[index].remoteConflict = false
    items[index].pendingRemoteBase = null
    items[index].composing = false
    // as onItemEditing when a click opens the editor: the editor's text starts as the item's, and
    // unsaved() reads it as the open editor's typed text (an undefined one binds as '' and would
    // read as an edit of the whole item with nothing typed)
    items[index].editorText = items[index].text
    editingItems.push(index)
    pushController.onBlockerStateChange()
  }

  // the selection of an item's open editor: its ends by raw characters (the ZWSPs aside) and its
  // direction, or null where the item has no textarea
  function openEditorRange(item) {
    const liveIndex = indexFromId.get(item.id)
    const textarea = liveIndex === undefined ? null : textArea(liveIndex)
    if (!textarea) return null
    return {
      start: rawOffset(textarea.value, textarea.selectionStart),
      end: rawOffset(textarea.value, textarea.selectionEnd),
      dir: textarea.selectionDirection,
    }
  }

  // writes raw `text` into an item's open editor with ZWSP augmentation, keeping the textarea's
  // selection on the same raw character offsets (or mapped via `mapRawOffset`) and direction
  // without stealing focus. the selection kept is the textarea's own as it stands, or `range`
  // where the caller gives one (openEditorRange, read before several writes of one action): that
  // one is put back also where the textarea holds the text already
  function writeOpenEditorText(
    item,
    text: string,
    mapRawOffset?: (offset: number) => number,
    range?: ReturnType<typeof openEditorRange>
  ) {
    const nextValue = insertZWSP(removeZWSP(text ?? ''))
    item.editorText = nextValue
    const liveIndex = indexFromId.get(item.id)
    const textarea = liveIndex === undefined ? null : textArea(liveIndex)
    if (!textarea || (!range && textarea.value === nextValue)) return
    const { start: rawStart, end: rawEnd, dir } = range ?? openEditorRange(item)
    const wasFocused = document.activeElement === textarea
    const newStart = zwspOffset(nextValue, mapRawOffset ? mapRawOffset(rawStart) : rawStart)
    const newEnd = zwspOffset(nextValue, mapRawOffset ? mapRawOffset(rawEnd) : rawEnd)
    if (textarea.value !== nextValue) textarea.value = nextValue
    textarea.setSelectionRange(newStart, newEnd, dir)
    if (!wasFocused && document.activeElement === textarea) textarea.blur()
  }

  // keeps unsaved typing in an open editor when a remote `modified` document changes the item from
  // the last shared server text (`baseText`, i.e. `item.savedText` before the snapshot is applied)
  // to the incoming `item.text` (called live from the items listener, and on compositionend/flush
  // when a remote change arrived mid-IME composition):
  // - incoming equal to `baseText` (e.g. touch/attr update): leaves the editor untouched;
  // - clean editor (draft equal to `baseText`): takes the incoming text as before;
  // - non-overlapping changes: merges both and maps caret/selection through ZWSP + merge offsets;
  // - overlapping changes: keeps the owner's whole draft verbatim and raises `item.remoteConflict`
  //   (sticky until editing ends or Cmd+S saves over it)
  function applyRemoteToOpenEditor(item, baseText: string, force = false) {
    if (!force && !item.editing) return
    if (!force && item.composing) {
      item.pendingRemoteBase ??= baseText
      return
    }
    const liveIndex = indexFromId.get(item.id)
    const textarea = liveIndex === undefined ? null : textArea(liveIndex)
    const prevValue = textarea ? textarea.value : item.editorText
    const decision = decideRemoteEditorUpdate(
      removeZWSP(baseText ?? ''),
      prevValue == null ? null : removeZWSP(prevValue),
      removeZWSP(item.text ?? '')
    )
    if (decision.kind === 'keep') return
    if (decision.kind === 'conflict') {
      item.remoteConflict = true
      return
    }
    if (decision.kind === 'take') {
      const nextValue = insertZWSP(removeZWSP(decision.text))
      item.editorText = nextValue
      if (textarea && textarea.value !== nextValue) textarea.value = nextValue
      return
    }
    writeOpenEditorText(item, decision.text, decision.mapOffset)
  }

  // applies a remote change held back during an active IME composition immediately before the
  // editor's text is read (onItemSave, runItem, or the end of editing in onItemEditing), keeping
  // `item.composing` as the editor reports it
  function flushPendingRemoteToOpenEditor(item) {
    if (item.pendingRemoteBase == null) return
    const baseText = item.pendingRemoteBase
    item.pendingRemoteBase = null
    applyRemoteToOpenEditor(item, baseText, true /* force */)
  }

  function onItemCompositionChange(id: string, composing: boolean, value?: string) {
    const index = indexFromId.get(id)
    if (index === undefined) return
    const item = items[index]
    item.composing = composing
    if (composing) pushController.onBlockerStateChange()
    if (!composing && item.pendingRemoteBase != null) {
      if (value !== undefined && item.editing) item.editorText = insertZWSP(value)
      if (item.editing) {
        flushPendingRemoteToOpenEditor(item)
        items = items
      } else {
        item.pendingRemoteBase = null
      }
    }
  }

  function restoreItemEditor(id) {
    const dispatchTime = Date.now()
    update_dom().then(() => {
      // cancel on scroll since dispatch, as the layout's caller does for the call itself, here and again
      // before the scroll below (two waits of two frames each): the caret scroll otherwise landed after an
      // explicit scroll made in those frames and pulled the page back to the editor (the global scroll to
      // the top right after an editor opened; arrow_edges reviews 0-1, 2026-10-03)
      if (lastScrollTime > dispatchTime || modal.visible() || deleteConfirmPending) return
      const textarea = textArea(indexFromId.get(id))
      if (!textarea) return
      textarea.focus()

      // calculate caret position
      // NOTE: following logic was originally used to detect caret on first/last line, see https://github.com/olcan/mind.page/blob/94653c1863d116662a85bc0abd8ea1cec042d2c4/src/components/Editor.svelte#L294
      const backdrop = textarea.closest('.editor')?.querySelector('.backdrop')
      if (!backdrop) return // unable to locate backdrop div for caret position
      const clone = backdrop.cloneNode(true) as HTMLDivElement
      clone.style.visibility = 'hidden'
      backdrop.parentElement.insertBefore(clone, backdrop)
      ;(clone.firstChild as HTMLElement).innerHTML =
        _.escape(textarea.value.substring(0, textarea.selectionStart)) +
        `<span>${_.escape(textarea.value.substring(textarea.selectionStart) || ' ')}</span>`
      const span = clone.querySelector('span')
      let elem = span as HTMLElement
      let caretTop = span.offsetTop
      while (!elem.offsetParent.isSameNode(document.body)) {
        elem = elem.offsetParent as HTMLElement
        caretTop += elem.offsetTop
      }
      caretTop *= appliedZoom // the walk's offsets are local pixels (scrollTopOf)
      clone.remove()

      // if caret is too far up or down, bring it to ~upper-middle of page
      // allow going above header for more reliable scrolling on mobile (esp. on ios)
      // waiting for dom update significantly improves consistency on ios, likely due to toggling of items below, e.g. due to editing mode change (which can also be revisited if there are other similar issues)
      update_dom().then(() => {
        if (lastScrollTime > dispatchTime) return // the same cancel for this second wait (review 1 of arrow_edges)
        if (caretTop < scroller.scrollTop || caretTop > scroller.scrollTop + visualViewport.height - 200)
          scrollTo(Math.max(0, caretTop - visualViewport.height / 4))
      })
    })
  }

  let lastEditItem
  function resumeLastEdit() {
    if (!lastEditItem) return
    let index = indexFromId.get(lastEditItem)
    if (index === undefined) return
    if (index >= hideIndex) {
      _modal(`last edited item ${items[index].name} is currently hidden; try going back or revealing more items`)
      return
    }
    if (items[index].editing) return
    editItem(index)
    lastEditorChangeTime = 0 // force immediate update
    onEditorChange(editorText) // since edit state changed
    restoreItemEditor(lastEditItem)
  }

  function textArea(index: number): HTMLTextAreaElement {
    if (index < 0) return document.getElementById('textarea-mindbox') as HTMLTextAreaElement
    // a missing index (past the end after a deletion) has no textarea and never throws; a stale
    // numeric index can still name another live item, so callers that outlive an item resolve
    // its id first (the layout's edit-scroll callback, restoreItemEditor)
    const item = items[index]
    return item ? (document.getElementById('textarea-' + item.id) as HTMLTextAreaElement) : null
  }

  function onPrevItem(inc = -1) {
    if (sessionHistoryIndex > 0 || focusedItem + inc < -1) {
      if (sessionHistoryIndex + 1 < sessionHistory.length) {
        sessionHistoryIndex++
        // console.debug("sessionHistoryIndex", sessionHistoryIndex);
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange(sessionHistory[sessionHistoryIndex])
        tick().then(() => {
          textArea(-1).selectionStart = textArea(-1).selectionEnd = editorText.length
        })
      }
      return
    }
    const index = focusedItem
    if (index + inc == -1) textArea(-1).focus()
    else {
      if (!items[index + inc].editing) {
        if (items[index + inc].pinned) {
          onPrevItem(inc - 1)
          return
        } // skip if pinned
        editItem(index + inc)
      }
      tick().then(() => textArea(index + inc).focus())
    }
  }

  function onNextItem(inc = 1) {
    if (sessionHistoryIndex > 0) {
      sessionHistoryIndex--
      // console.debug("sessionHistoryIndex", sessionHistoryIndex);
      lastEditorChangeTime = 0 // disable debounce even if editor focused
      onEditorChange(sessionHistory[sessionHistoryIndex])
      tick().then(() => {
        const endOfFirstLine = editorText.match(/^[^\n]*/)[0].length
        textArea(-1).selectionStart = textArea(-1).selectionEnd = endOfFirstLine
      })
      return
    }
    if (focusedItem + inc >= Math.min(hideIndex, items.length)) return
    const index = focusedItem
    if (!items[index + inc].editing) {
      if (items[index + inc].pinned || items[index + inc].saving || items[index + inc].running) {
        onNextItem(inc + 1)
        return
      } // skip if pinned, saving, or running
      editItem(index + inc)
    }
    tick().then(() => textArea(index + inc).focus())
  }

  let lastScrollTime = 0
  let lastObservedScrollTop: number | null = null
  let historyUpdatePending = false
  let historyUpdateView: ViewEntry | null = null // the view the pending write was armed in (viewEntry)
  let historyUpdateTimer = null
  // on an active `t` icon the status bar's strip belongs to the column padding above the header (see
  // the styles), and the bar's lower edge cuts the editor's buttons wherever they are, as the screen's
  // edge cuts them elsewhere (the owner, 2026-12-18: "that reshaping should happen as the button
  // slides under the frost"); what is cut takes no taps. the cut is a share of the row's own rendered
  // height: /_zoom scales the items and not the veil, so px of the window are not px of the row.
  // refreshed at every scroll and at every resize (the padding above the header is 85vh high, so a
  // window that grows moves the row with no scroll at all)
  function cutHeaderButtons() {
    const row = headerdiv?.querySelector('.editor .buttons') as HTMLElement
    const veil = document.querySelector('.top-veil') as HTMLElement
    if (!row || !veil) return
    const rect = row.getBoundingClientRect()
    const cut = rect.height > 0 ? Math.max(0, Math.min(1, (veil.offsetHeight - rect.top) / rect.height)) : 0
    row.style.clipPath = cut > 0 ? `inset(${(cut * 100).toFixed(2)}% 0 0 0)` : ''
  }

  // a tap received in that strip is told once per page (the owner, 2026-12-18, of the taps that their
  // phone keeps for itself there: "so i can tell if this is fixed in future"). the tap itself goes
  // on to what lies under the strip. told at the tap's click, its last event: an alert opened at the
  // pointer's press is closed again by that same tap's click. only a real press counts: a click made
  // by code (the route dispatches bare click events itself, and an item may call click()) or by a
  // key has no place of its own, and must not spend the one notice
  function observeTopVeil(node: HTMLElement, active: boolean) {
    if (!active || typeof ResizeObserver == 'undefined') return
    const observer = new ResizeObserver(() => cutHeaderButtons())
    observer.observe(node)
    return { destroy() { observer.disconnect() } }
  }

  let topStripTapTold = false
  function onTopStripClick(e: MouseEvent) {
    if (!translucent || shellEdges || topStripTapTold) return
    if (!e.isTrusted || !(e.detail > 0)) return
    if ((e.target as Element | null)?.closest?.('.sync-sign')) return
    const veil = document.querySelector('.top-veil') as HTMLElement
    if (!veil || !(e.clientY >= 0 && e.clientY < veil.offsetHeight)) return
    topStripTapTold = true
    _modal_alert(`a tap was received in the status bar's strip, ${Math.round(e.clientY)} px from the top`)
  }

  function onScroll() {
    if (!headerdiv) return
    if (translucent) cutHeaderButtons() // (read before the paddings below are written; they keep the buttons' height)
    // adjust header button text based on scroll position if visible
    const band = topBand()
    const headerTop = scrollTopOf(headerdiv)
    const top = headerTop + band
    const scrollTop = scroller.scrollTop
    const y = scrollTop - headerTop
    const dist = scrollTop - top
    sampleAtTop(top, scrollTop)
    lastObservedScrollTop = scrollTop
    if (ios && headerScrolled && trackedHeaderTop !== null && top === trackedHeaderTop)
      restedAtHeader = atTop
    if (dist < 24) {
      document.querySelectorAll('.header .button').forEach((button: HTMLElement) => {
        const top_padding = 15 + Math.max(Math.min(0, y), -8)
        button.style.paddingTop = top_padding + 'px'
        button.style.paddingBottom = 15 - top_padding + 'px'
      })
    }

    // trigger focus only on fresh reader-initiated scrolling (wheel, touchmove, scroll keys),
    // not programmatic or layout-driven scroll adjustments (place-keeping, clamping, anchoring)
    // we ignore scroll events within 1s of window resize (found problematic on android but generally sensible)
    // we also ignore scroll events (for focusing) during initial render (while rendered=false)
    // does not appear to be possible to shift-focus-on-scroll on macos
    const now = Date.now()
    if (shouldFocusOnScroll(scrollFocus, { rendered, focused, now, lastScrollTime, lastResizeTime })) focus()
    lastScrollTime = now
    if (lastReaderScrollTime > 0 && lastScrollTime - lastReaderScrollTime < 250) lastReaderScrollTime = lastScrollTime
    // the position is written into the history ENTRY the scroll happened in (its session index), 250 ms
    // after the first scroll of a burst: a traversal (Back, Forward) or a push in the meantime moves the
    // index, and the write is dropped (a Back within the 250 ms had its destination overwritten with the
    // departed view's position while its restore awaited layout, and stayed there; scroll_top reviews 1-2,
    // 2026-10-03), while a replace of the same entry (Show more) keeps the index and the write; a scroll
    // on another entry while a write is pending re-arms the timer for that entry, so its position is kept
    // a scroll away from an Up's top ends that Up's undo for good, on the entry itself and at once: its mark
    // is cleared by a write of its own (one per Up entry departed), so a return to the top by hand, a later
    // Up or a traversal back to the entry revives nothing (the owner, 2026-10-04; scroll_target2 reviews
    // 0-2, B2: a delayed clearing forgot a departure the page returned from within the write's 250 ms, and
    // a remembered index was reset by a later Up while the entry survived). Not while a traversal's restore
    // is pending: the page still shows the departed view under the destination's index
    const scrolledEntry = sessionStateHistory.get(sessionStateHistoryIndex)
    const popStateReaderMoved = popStateEarlySeq !== null && readerScrollSeq !== popStateEarlySeq
    if ((!popStateScrollPending || popStateReaderMoved) && scrolledEntry?.scrolledToTop && !atTop)
      updateState({ scrolledToTop: false })
    // (no write is ARMED for a launch's temporary first view: the entry it keeps holds its own position until
    // the launch's query or the user's write is recorded there. Checked only when the timer fired, a scroll of
    // the temporary view was stored on the kept entry once a keystroke had ended the keep: review 2 of
    // phantom_steps)
    if (launchKeeps()) return
    if (!historyUpdatePending || !sameView(historyUpdateView)) {
      clearTimeout(historyUpdateTimer)
      historyUpdatePending = true
      const armed = (historyUpdateView = viewEntry())
      historyUpdateTimer = setTimeout(() => {
        historyUpdatePending = false
        // console.debug("updating history.state.scrollPosition", document.body.scrollTop);
        updateState(scrollStamp(scroller.scrollTop), armed) // dropped when the view changed under the timer
      }, 250)
    }
  }

  let lastResizeTime = 0
  function onResize() {
    lastResizeTime = Date.now()
    invalidateTopBand()
    if (translucent) cutHeaderButtons()
  }

  function onStatusClick(e) {
    // ignore click if text is selected
    if (window.getSelection().type == 'Range') {
      e.stopPropagation()
      return
    }
    e.stopPropagation()
    if (showDotted && editingItems.some(index => items[index].dotted)) {
      _modal('can not minimize items while editing')
      return
    }
    showDotted = !showDotted
  }

  let summarydiv
  function onConsoleClick(e) {
    // ignore click if text is selected
    if (window.getSelection().type == 'Range') {
      e.stopPropagation()
      return
    }
    e.stopPropagation()
    consolediv.style.display = 'none'
    summarydiv.style.visibility = 'visible'
  }
  function onConsoleSummaryClick(e) {
    if (consolediv.childNodes.length > 0) {
      e.stopPropagation()
      consolediv.style.display = 'block'
      summarydiv.style.visibility = 'hidden'
    }
  }

  function errorMessage(e) {
    if (!e) return undefined
    // Some client libraries (e.g. Google API JS client) return an embedded 'error' property, which can itself be a non-standard object with various details (e.g. HTTP error code, message, details, etc), so we just stringify the whole object to provide the most information possible.
    if (!e.message && e.error) return stringify(e)
    // NOTE: for UnhandledPromiseRejection, Event object is placed in e.reason
    // NOTE: we log url for "error" Events that do not have message/reason
    //       (see https://www.w3schools.com/jsref/event_onerror.asp)
    if (!e.message && (e.type == 'error' || (e.reason && e.reason.type == 'error'))) {
      if (e.reason) e = e.reason
      let url = e.target && (e.target['url'] || e.target['src']) ? e.target['url'] || e.target['src'] : '(unknown url)'
      return `error loading ${url}`
    }
    return e.reason
      ? `Unhandled Rejection: ${e.reason} (line:${e.reason.line}, col:${e.reason.column})`
      : e.message
        ? e.lineno
          ? `${e.message} (line:${e.lineno}, col:${e.colno})`
          : e.line
            ? `${e.message} (line:${e.line}, col:${e.column})`
            : // if we have a stack trace instead of line/column, we attach it to message unless it already has '; STACK:…'
              e.stack && !e.message.match(/; STACK:/)
              ? // NOTE: slice(1) skips the error message itself, which seems to be included in the stack
                `${e.message}; STACK: ${e.stack.split(/\n\s*/g).slice(1).join(' <- ').replace(/\s+/g, ' ')}`
              : e.message
        : undefined
  }

  let activationPromptActive = false
  async function showActivationRequired() {
    if (signingOut || activationPromptActive) return
    activationPromptActive = true
    const msg = `Welcome ${window['_user']?.name ?? user?.displayName ?? ''}! Your personal account requires activation. Please email support@mind.page from ${user.email} and include account identifier \`${user.uid}\` in the email.\n\n${SIGNOUT_DISCARD_TEXT}`
    const safeLabel = initialized ? 'Later' : 'Retry'
    if (await askDiscardOnSignOut(safeLabel, msg)) return void signOut()
    if (initialized) {
      activationPromptActive = false
      return
    }
    let retried = false
    const retry = () => {
      if (retried || signingOut) return
      retried = true
      activationPromptActive = false
      void showActivationRequired()
    }
    try {
      reloadPage(retry)
    } catch {
      retry()
    }
  }

  const ENCRYPTION_ERROR_TEXT =
    'Unable to access your account. Secret phrase may be incorrect, or your browser may not fully support modern encryption features. Try entering your phrase again or using a different browser. If the problem persists, email support@mind.page with your browser and device information. <i>Do not include your secret phrase, which you should never share with anyone.</i>'
  let encryptionErrorActive = false
  async function encryptionError(e) {
    console.error('encryption/decryption failed', e)
    if (signingOut || encryptionErrorActive) return // already signing out or handling error
    encryptionErrorActive = true
    const message = e?.message?.includes('cancelled')
      ? SIGNOUT_DISCARD_TEXT
      : `${ENCRYPTION_ERROR_TEXT}\n\n${SIGNOUT_DISCARD_TEXT}`
    const promptOrRetry = async () => {
      if (signingOut) return
      if (await askDiscardOnSignOut('Reload', message)) return void signOut()
      clearAllKeyState('encryption error retry')
      let retried = false
      const retry = () => {
        if (retried || signingOut) return
        retried = true
        void promptOrRetry()
      }
      try {
        reloadPage(retry)
      } catch {
        retry()
      }
    }
    await promptOrRetry()
  }

  let watching = new Set<string>()
  async function watchLocalRepo(repo) {
    if (hostname != 'localhost') return // can not watch outside localhost
    await watchRepoOnce(
      watching,
      repo,
      async () => {
        // fetch initial previews from local repo
        console.debug(`fetching previews from local repo ${repo} ...`)
        const start = Date.now()
        for (const item of items) {
          if (!item.attr?.source) continue // item not installed
          if (item.attr.repo != repo) continue // item not from modified local repo
          await fetchPreview(item)
        }
        console.debug(`fetched previews from local repo ${repo} in ${Date.now() - start}ms`)
      },
      () => {
        // start watching
        _watchLocalRepo(repo)
        console.debug(`watching local repo ${repo} ...`)
      }
    )
  }
  async function _watchLocalRepo(repo) {
    try {
      const resp = await fetch(`/watch/${initTime}/${repo}`)
      if (!resp.ok) {
        console.warn(`error watching local repo ${repo}: ${resp.statusText}; will retry in 10s ...`)
        setTimeout(() => _watchLocalRepo(repo), 10000)
        return
      }
      const events = await resp.json()
      const changed_paths = _.uniq(events.filter(e => e.event == 'change').map(e => e.path.replace(/^\//, '')))
      for (const changed_path of changed_paths) {
        console.debug(`detected change in local repo path ${changed_path}`)
        for (const item of items) {
          if (!item.attr?.source) continue // item not installed
          if (item.attr.repo != repo) continue // item not from modified local repo
          const attr = item.attr
          // calculate item paths, including any embeds, removing slash prefixes
          const paths = [attr.path, ...(attr.embeds?.map(e => e.path) ?? [])].map(path => path.replace(/^\//, ''))
          if (paths.includes(changed_path)) await fetchPreview(item)
        }
      }
      setTimeout(() => _watchLocalRepo(repo), 1000)
    } catch (e) {
      // the wrapped fetch throws on HTTP errors with the response and body attached; a 404 means
      // this server does not serve /watch/ (chokidar loads only in dev, never in server.mjs), so
      // stop instead of retrying every 10s and dumping the error page into the console each time
      if (e.resp?.status == 404) {
        console.warn(`local repo ${repo} is not watched: /watch/ is not served by this server`)
        watching.delete(repo)
        return
      }
      const reason = e.resp ? `${e.resp.status} (${e.resp.statusText})` : String(e)
      console.warn(`error watching local repo ${repo}: ${reason}; will retry in 10s...`)
      setTimeout(() => _watchLocalRepo(repo), 10000)
    }
  }

  function resolve_embed_path(path, attr) {
    return resolveEmbedPath(path, attr.path)
  }

  async function fetchPreview(item) {
    const start = Date.now()
    const attr = item.attr
    const { repo, path } = attr
    try {
      // fetch text from from local repo via server
      const resp = await fetch(`/file/${repo}/${path}`)
      if (!resp.ok) throw new Error(`failed to fetch file '${path}': ${resp.statusText}`)
      let text = await resp.text()

      // fetch embeds and substitute preview text without mutating live attr.embeds across awaits
      const preview = await resolvePreviewEmbeds(text, attr, async embedPath => {
        const resp = await fetch(`/file/${repo}/${embedPath}`)
        if (!resp.ok) throw new Error(`failed to fetch file '${embedPath}': ${resp.statusText}`)
        return await resp.text()
      })
      text = preview.text
      attr.embeds = preview.embeds

      // save preview text on item for previewItem()
      const was_previewable = item.previewable
      item.previewText = text
      item.previewable = item.previewText != item.text
      if (item.previewable) {
        // auto-preview if non-blank non-comment lines are unchanged across all code blocks
        // also need label & dependencies (all tags, not just hidden) to be unchanged
        // also need non-block lines to be unchanged
        const requires_manual_preview = line => line.trim() && !line.match(/^ *\/\//)
        if (
          _.isEqual(
            extractBlock(item.vaultScan?.grammarText ?? item.text, '\\S*').split('\n').filter(requires_manual_preview),
            extractBlock(item.previewText, '\\S*').split('\n').filter(requires_manual_preview)
          ) &&
          _.isEqual(parseLabel(item.text), parseLabel(item.previewText)) &&
          _.isEqual(parseTags(item.text).all, parseTags(item.previewText).all) &&
          _.isEqual(removeBlock(item.text, '\\S*'), removeBlock(item.previewText, '\\S*'))
        )
          await previewItem(item)
      }
      // if previewability changed, trigger re-ranking since affected
      if (item.previewable != was_previewable) {
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange(editorText)
      }
      console.debug(`fetched preview for ${item.name} from ${repo}/${path} in ${Date.now() - start}ms`)
    } catch (e) {
      const msg = `failed to fetch preview for ${item.name} from ${repo}/${path}: ${e}`
      console.error(msg)
      _modal(msg)
    }
  }

  async function previewItem(item) {
    if (!item.previewable) throw new Error('item not previewable')
    if (!item.previewText) throw new Error('preview item missing preview text')
    if (item.text == item.previewText) throw new Error('item marked previweable w/o changes')
    if (!item.attr?.source) throw new Error('preview item not an installed item')
    const attr = item.attr
    const { repo, path } = attr
    const text = item.previewText

    // confirm preview if item has non-preview changes
    if (
      item.pushable &&
      item.text != item.previewText &&
      item.local_store?._preview_hash && // may be first preview, or reset due to remote changes
      hash(item.text) != item.local_store._preview_hash &&
      !(await _modal_confirm(`Item ${item.name} has non-preview changes. Overwrite to preview anyway?`))
    ) {
      // throw error (vs return) to stop any pending run, otherwise run will keep attempting preview of previewables
      throw new Error(`cancelled preview for ${item.name} from ${repo}/${path} due to non-preview changes`)
    }

    // disallow renaming preview
    const parsed_label = parseLabel(text)
    if (parsed_label != item.name) {
      const msg = `preview failed: parsed label '${parsed_label}' does not match current name ${item.name} for preview from ${repo}/${path}`
      await _modal(msg)
      throw new Error(msg) // stop any pending run; see comment above
    }

    // install missing "dependencies" based on updated text
    // all tags (not just hidden tags) are considered dependencies
    // dependency paths MUST match the (resolved) hidden tags
    const label = parseLabel(text)
    if (label) {
      const deps = resolveTags(
        label,
        parseTags(text).all.filter(t => t != label && !isSpecialTag(t))
      )
      const installDep = async dep => {
        if (_exists(dep)) {
          if (!_exists(dep, false /*allow_multiple*/))
            console.warn(`invalid (ambiguous) preview dependency ${dep} for ${label}`)
          return
        }
        console.debug(`installing preview dependency ${dep} for ${label} ...`)
        const dep_path = dep.slice(1) // path assumed same as tag
        const command = `/_install ${dep_path} ${repo} ${attr.branch} ${attr.owner} <- ${label}`
        const dep_item = await onEditorDone(command)
        if (!dep_item) {
          throw new Error(`failed to install preview dependency ${dep} for ${label}`)
        } else if (dep_item.name.toLowerCase() != dep.toLowerCase()) {
          // name/path consistency should be enforced by _install for dependency
          throw new Error(`invalid name ${dep_item.name} for installed dependency ${dep} of ${label}`)
        }
        console.debug(`installed preview dependency ${dep} for ${label}`)
      }
      for (const dep of deps) await installDep(dep)
      // resolve the autodep parent only AFTER ordinary dependencies settle (they can make a
      // shorter autodep ancestor local); resolution goes against github (not the local /file
      // route) because dependency installs go through github — see /_install command below
      const Octokit = window['Octokit']
      const token = (!isSharedOrigin(hostname) && localStorage.getItem('mindpage_github_token')) || null
      const github = token ? new Octokit({ auth: token }) : new Octokit()
      const parent = await installTimeAutodepParent(
        github,
        { owner: attr.owner, repo, branch: attr.branch, path: attr.path },
        label,
        text
      )
      if (parent && !_exists(parent)) await installDep(parent)
    }

    item.pushable = true // mark pushable until pushed
    item.previewable = false // update before write
    const prev_name = item.name
    _item(item.id).write(text, '' /*, { keep_time: true }*/)
    if (item.name != prev_name) console.warn(`preview renamed ${item.name} (was ${prev_name}) from ${repo}/${path}`)
    item.previewable = item.text != item.previewText // should remain false
    // store preview text hash to be able to detect non-preview changes across reloads
    _item(item.id).local_store._preview_hash = hash(item.previewText)
    console.debug(`previewed ${item.name} from ${repo}/${path}`)
  }

  import { onMount, onDestroy, setContext } from 'svelte'
  import { writable } from 'svelte/store'
  import {
    canonicalizeHost,
    getHostDir,
    extractBlock,
    urlRegExp,
    blockRegExp,
    tagRegex,
    parseTags,
    parseLabel,
    replaceTags,
    renderTag,
    isBalanced,
    invalidateElemCache,
    checkElemCache,
    skipEscaped,
    byteArrayToString,
    byteStringToArray,
    concatByteArrays,
    stringify,
    byte_stringify,
    encode,
    encode_utf8,
    encode_utf8_array,
    encode_byte_array,
    encode_base64,
    decode,
    decode_utf8,
    decode_utf8_array,
    decode_byte_array,
    decode_base64,
    hash,
    hash_32_djb2,
    hash_32_fnv1a,
    hash_32_murmur3,
    hash_52_fnv1a,
    hash_64_fnv1a,
    hash_128_murmur3_x64,
    hash_128_murmur3_x86,
    hash_160_sha1,
    commandRegex,
  } from '../util.js'
  import {
    hashSecretPhrase as hashSecretPhraseForUid,
    encryptWithSecret,
    encryptBytesWithSecret,
    decryptWithSecret,
    decryptBytesWithSecret,
    classifyTextCipher,
    classifyBytesCipher,
    decryptV1Text,
    decryptV1Bytes,
    encryptV1Text,
    encryptV1Bytes,
    importV1Key,
    CipherError,
  } from '../crypto'
  import {
    ACCOUNT_HOST,
    PROXY_OPT_IN_HEADER,
    PROXY_SECRET_STORAGE_KEY,
    SHARED_HOST,
    durableNotificationRelay,
    isSharedOrigin,
    sharedOriginRedirect,
  } from '../host.js'
  import { applyRestoringWitness, createFixedHoldDeferrals, reconcileDeferred, supersedingApplier } from '../reconcile'
  import { autodepParent } from '../install_deps'
  import { Lineage, compareIntegerChildren, integerSuffix, levelsMatch } from '../lineage'
  import { isMarkWalkable, labelTextOf } from '../child_tags'
  import {
    ALIVE_MARGIN,
    addOwedStoreCleanup,
    formatGcEmptyAlert,
    formatGcPreview,
    formatGcSummary,
    gcCandidates,
    gcEvaluateDuplicatesLocal,
    gcExtraDeleteDecision,
    gcIntersect,
    gcIntersectDuplicates,
    gcResolveDuplicateWindows,
    owedCleanupVerdict,
    owedStoreCleanupsForUser,
    readOwedStoreCleanups,
    removeOwedStoreCleanups,
    sameDuplicateTargetIdentity,
    updateOwedStoreCleanups,
    type GcDuplicateLocalPlan,
    type GcDuplicateTarget,
    type GcExtraDoc,
    type GcInstancesRead,
    type GcKeptDuplicate,
    type GcTarget,
    type OwedCleanupOutcome,
    type OwedStoreCleanup,
  } from '../hidden_gc'
  import { renamableTag, renameConflicts, renamedTag, renameTag } from '../tag_rename'
  import { numberClick, selectName, selectsAlready } from '../number_click'
  import { stepKeptTimes } from '../kept_times'
  import { isEmulatorLocation } from '../e2e_lanes.js'
  import { matchAuthRefusalTarget, maybePassThroughAuthRefusal, parseFetchTarget, resolveFetchMethod, shouldPassThroughFetchError } from '../fetch_policy'
  import { createWakeTrace, type WakeTrace, type WakeTraceFetchHandle } from '../wake_trace'
  import { WAKE_TRIAL_MESSAGES, createWakeTrial, isWakeTrialLoadEligible, parseWakeTrialCommand, type WakeTrialFetchHandle } from '../wake_trial'
  import { buildSignInTrialUrl, createNativeAuthId, isAllowedNativeSignInUrl, isPromiseLike, nativeSignInFailureMessage, parseNativeSignInReply, readNativeAuthHandler, resolveSignInConfig, resolveStartupAuthState, safeAuthErrorCode, type NativeAuthErrorWord, type NativeAuthHandler, type SignInConfig, type SignInParamValue } from '../signin_trial'
  import { createDeleteHoldController, holdOwnerDelete } from '../delete_hold'
  import { freeChildSuffix, freeName, labeledText, nameLabel, nameRefusal } from '../item_name'
  import {
    isRecentDownKey,
    isRecentPageDownKey,
    isRecentPageUpKey,
    isRecentUpKey,
    isRecentWalkEndKey,
    jumpRecentWalkOldest,
    jumpRecentWalkStart,
    stepRecentWalk,
    stepRecentWalkBack,
    type RecentWalk,
  } from '../recent_descendant'
  import { SessionEntries, adjustedScrollPosition, decodedFragment, launchAnchor, launchIdentity, ownEntry, startupPlace, stopReturn, updatedEntry, INPUT_EVENTS, inputActive, channelMessageActive, launchQuery, writeMode } from '../history_entries'
  import {
    NOTIFICATION_CLICK_TYPE,
    attachNotificationRelayHandshake,
    clearNotificationRelay,
    clearNotificationRelayAccount,
    createExternalAuthReloader,
    markNotificationAccountLeft,
    notificationRelayAccountIs,
    reconcileNotificationRelayAccount,
    type RelayWindowLike,
  } from '../notification_click'
  import { inertSearchText, containsOpaqueMarker, editInertText, isVaultRouted, scanInert, childTagRegions, resolveRelativeTag } from '../inert'
  import { inertChildTags } from '../inert_markdown'
  import {
    FOCUS_INPUT_EVENTS,
    PASSIVE_RELOAD_FOCUS_KEY,
    consumePendingFocus,
    createPendingFocus,
    createScrollFocusState,
    encodePassiveReload,
    focusInputEventActive,
    isPendingFocusStale,
    noteFocusLoss,
    noteReaderScrollInput,
    parsePassiveReload,
    shouldClaimFocus,
    shouldFocusOnInit,
    shouldFocusOnScroll,
    shouldWithholdTargetScroll,
    type PassiveReloadRecord,
    type PendingFocus,
  } from '../scroll_focus'
  import {
    DEFAULT_INSTALL_OWNER,
    DEFAULT_INSTALL_REPO,
    confirmCommandContent,
    literalText,
    oneTapCommand,
  } from '../command_links'
  import { forgetSearch, renameSearch } from '../inert_blocks'
  import { parseSearch, termText } from '../search_terms'
  // TYPE-ONLY: the firestore facade itself is the global destructured at the top of this file, so
  // nothing here reaches the bundle. it exists to type the ONE seam where an SDK value enters a
  // discriminated contract (the allocation call below)
  import type { DocumentChange } from 'firebase/firestore'
  import { createHiddenIngress } from '../hidden_ingress'
  import { createRecordAllocator } from '../hidden_listener_records'
  import { nextRenderChunk } from '../render_pace'
  import { createHiddenCorpus, commitOrStop, type CorpusRun } from '../hidden_corpus'
  import { adoptFreshFixedSecret, adoptValidatedSecret, resolveFixedOwnerSecret } from '../secret'
  import { pushableAfterRemoteModify, serverConfirmed, snapshotDecision } from '../snapshot'
  import { attrSaveStep, settleCorpus, WELCOME_CONFIRMATION_TIMEOUT_MS } from '../welcome'
  import { raisesLiveSignal, receiveSnapshot, type Receipt } from '../live_signal'
  import { createSyncSign, type SyncSignState } from '../sync_sign'
  import { createSaveTaskCounter, createSyncGreenDiag, isPersonalOwner } from '../sync_green_diag'
  import {
    bindShiftDom,
    createShiftHost,
    createShiftRecorder,
    observeShiftWidgets,
    readShiftDomFrame,
    SHIFT_REC_END_MS,
  } from '../shift_rec'
  import {
    createPageReturn,
    RESTORED_RELOAD_KEY,
    ResumeSchedule,
    resumeAction,
    RESUME_PROBE_TIMEOUT_MS,
    RESUME_ONLINE_GRACE_MS,
    PROBE_RELOAD_KEY,
    WAKE_NUDGE_RESTART,
    appendWakeHistory, mergeWakeMeasure,
    SERVER_CHECK_TAB_LOCK_PREFIX,
    createServerCheck,
    createOwnWriteTracker, createWakeNudgeRunner, recordStartMs,
    serverCheckPeersFromLocks,
    wakeNudgeAction,
    wakeNudgeAloneFromLocks,
    wakeNudgePhoneApp,
    wakeNudgeTabLockCounts,
    type ProbeOutcome,
    type ServerCheckPeersState,
    type TabLockSnapshot,
    type WakeHistoryEntry, type WakeUnsent,
  } from '../page_lifecycle'
  import {
    BODY_SCROLLER_STATE, PUBLISHER_UID, SCROLLER_CHOOSER_ID, SIGNIN_PENDING_KEY, clampTopBand, createBodyRestarter, getScrollerBodyReason,
    getScrollerTrialState, hasScrollerBodyOverride, hasScrollerPref, hasScrollerUrlVeto, isScrollerRemembered,
    measureTopBandDiff, normalizeScopePath, removeScrollerInviteIfMatch, removeScrollerPref,
    scrollerBodyDiagnosticLine, shouldRestartBodyForConfirmedUser, staleScrollerItems, writeScrollerInvite,
  } from '../scroller_trial'
  import { insertZWSP, rawOffset, removeZWSP, zwspOffset } from '../zwsp'
  import { decideRemoteEditorUpdate } from '../editor_merge'
  import {
    buildHiddenIndex,
    canonicalHolders,
    classifyInvalidHidden,
    quarantineNonCanonical,
    compareIds,
    repairNameIndex,
    registerHidden,
    applyRemoteAdded,
    applyRemoteModified,
    removeHidden,
    isQuarantined,
    type HiddenWrapper,
  } from '../hidden'
  import { classifyHiddenDocument } from '../hidden_confirm'
  import { createStorePublisher } from '../hidden_publish'
  import { scanHiddenDocuments, type ScanDeps, type ScanRow as HiddenScanRow } from '../hidden_scan'
  import {
    createStopWaiters,
    readHiddenMembership,
    receiveChanges,
    scheduleDelivery,
    type Delivery,
  } from '../hidden_delivery'
  import { createKdfWorker } from '../kdf_client'
  import { createKdfSession, type KdfAcquireOutcome } from '../kdf_session'
  import { encryptV1WithSession } from '../kdf_writer'
  import { createV0Provenance } from '../v0_provenance'
  import Webcam from '../components/Webcam.svelte'
  import { prefetchThenInstall, runInitializationAttempt, settleAuthorityLease } from '../startup'
  import { createHiddenPersistence } from '../hidden_persistence'
  import { authStateAction, permissionDeniedAction, promptRequiredInput, runFixedRetryPrompt, runNewPhrasePrompt } from '../session'
  import { layoutItems, regroupMovesReader } from '../layout'
  import { createConsoleRecord } from '../console_record'
  import { createFaultNotes, createQueueErrorNameReader, faultToken, formatFaultNotes, isQueueFailureToken, sdkFaultTokens } from '../fault_note'
  import { BUSY_STEPS, createBusyRecord, createDialogTimer } from '../busy_record'
  import { resolveEmbedPath, resolvePreviewEmbeds, watchRepoOnce } from '../preview_embeds'

  let consoleLog = []
  const consoleLogMaxSize = 10000
  const statusLogExpiration = 15000

  // returns true iff item defines specified function _without_ any dependencies
  // needed to avoid invoking callback functions (e.g. _on_item_change) on dependents that only mention the function name in comments or strings, forcing confusing checks (e.g. of _this.id or _this.name) in implementations
  function itemDefinesFunction(item, name, options = {}) {
    if (item.debug) return false // debug item should be excluded from all definition checks (and hook invocations)
    if (!item.text.includes(name)) return false // quick check
    if (window[name]) throw new Error(`unexpected global window.${name} likely leaked out of intended scope`)
    try {
      return _item(item.id).eval(`(typeof ${name} == 'function')`, {
        include_deps: false,
        trigger: 'itemDefinesFunction',
        ...options,
      })
    } catch (e) {
      return false
    }
  }

  function installStyleItem(item) {
    let style = document.querySelector('.style_' + item.id)
    // uninstall if item is deleted (cleared out) or is no longer a style item
    if (!item.style) {
      style?.remove()
      console.debug(`uninstalled styles from item ${item.name}`)
      return
    }
    const css = extractBlock(item.vaultScan?.grammarText ?? item.text, 'css_style')
    if (style?.innerHTML == css) return // already installed and unchanged
    if (!css) {
      console.warn(`style item ${item.name} missing css_style block`)
      style?.remove()
      return
    }
    if (!style) {
      style = document.createElement('style')
      style.className = 'style_' + item.id
      document.head.appendChild(style)
    }
    style.innerHTML = css
    console.debug(`installed css_style block from style item ${item.name}`)
  }

  let itemInitTime = 0
  function initItems() {
    if (itemInitTime) return // already initialized items
    itemInitTime = Date.now()
    items.forEach(item => {
      if (item.style) installStyleItem(item) // initial install of style item
      if (!item.init) return // not init item
      // if item has js_init block, use that, otherwise use js block (without dependencies to avoid complications due to init order etc)
      const init_block_type = extractBlock(item.vaultScan?.grammarText ?? item.text, 'js_init') ? 'js_init' : 'js'
      if (!itemDefinesFunction(item, '_init', { type: init_block_type })) return
      try {
        _item(item.id).eval('_init()', {
          type: init_block_type,
          include_deps: false,
          trigger: 'init',
        })
      } catch (e) {} // already logged, just continue init
    })
  }

  let initTime = 0 // set where initialize is invoked
  let instanceId // set after signin (depends on user id)
  let instance = !isClient
    ? null
    : {
        user: null, // set after signin (along w/ instanceId)
        init_time: 0, // set after init (together w/ initTime)
        update_time: 0, // set at each update
        focus_time: 0, // set whenever focus_time is set
        // the SYNC FACTS for the #status item (2026-09-30, see onVisibilityChange): the last items
        // snapshot satisfying the current-view predicate, the last visibility changes, the last
        // resume probe and the recovery reload that produced this page, if any
        sync_time: 0, // set at every items snapshot satisfying the current-view predicate (see the listener: no clock of server replies)
        hidden_time: 0, // set when the page turns hidden
        visible_time: 0, // set when the page turns visible again
        probe: null, // the last resume probe: {time, hidden_ms, ms, outcome}
        reloaded: null, // the recovery reload that produced this page: {reason: 'restore' | 'probe', time, ...}
        wakes: [] as WakeHistoryEntry[], // latest wake attempts (oldest first, at most WAKE_HISTORY_MAX)
        ...({} as { console?: string; start_ms?: number }), // encrypted console snapshot & first server-answer ms
        user_agent: navigator.userAgent,
        // the device's name for the instances listing (#status), set with /device per browser
        // profile (localStorage is per origin and profile, so every tab of the app shares it)
        device_name: localStorage.getItem('mindpage_device_name') || null,
        client_ip, // public ip
        server_ip, // server local ip
        server_name: server_name, // server local (host) name
        server_domain: location.host, // server public domain (a.k.a. host) name
        screen_size: { width: screen.width, height: screen.height },
        screen_avail: {
          left: screen['availLeft'],
          top: screen['availTop'],
          width: screen['availWidth'],
          height: screen['availHeight'],
        },
        screen_colors: { color_depth: screen.colorDepth, pixel_depth: screen.pixelDepth },
        hardware_concurrency: navigator.hardwareConcurrency,
        gpu: (() => {
          const gl = document.createElement('canvas').getContext('experimental-webgl') as any
          const gl_renderer_param = gl?.getExtension('WEBGL_debug_renderer_info').UNMASKED_RENDERER_WEBGL
          return gl_renderer_param ? gl.getParameter(gl_renderer_param) : 'unknown'
        })(),
      }
  let instances = [] // list of live instances, most recently focused first
  let primary = false // is this instance "primary", i.e. most recently focused live instance?
  let instancesStopped = false // sticky once the instances listener terminates on error
  let processed = false
  let initialized = false
  let maxRenderedAtInit = 100
  let specialTagFunctions = []
  let adminItems = new Set(['QbtH06q6y6GY4ONPzq8N' /* welcome item */])
  // the hidden index EXISTS from the start, empty until the first initialization builds it (and
  // rebuilds replace the maps): a server change arriving between the first snapshot and the build
  // (another client's hidden-store write, the bridge's status heartbeat above all) runs the
  // receipt path, whose admission reads the index (`tracksDocument`); on an undefined map it threw
  // inside the firestore callback, its reserved lease never settled, and the page never confirmed
  // its corpus for its lifetime (the owner's iPhone, 2026-09-30: the pusher, the updater, the
  // sharer and the todoer's writers waited forever, the stale app until a relaunch that saw no
  // early change). An empty map says "not tracked", which alone would lose a cached hidden
  // document's visible modification; initialization therefore also publishes its raw hidden ids
  // as pending corpus membership (see the initialize branch of the items listener)
  let hiddenItems = new Map()
  // the two maps as one index for the extracted transitions (see src/hidden.ts)
  // NOTE: this rebuilds the adapter object on every call, so the index must own NO state of its
  // own — anything attached lazily to the returned object is discarded immediately. session
  // quarantine lives here for exactly that reason (it silently did nothing when it was attached
  // to the temporary), and is reset with the maps in initialize
  // ONE definition of the session marker's attributes. every set and clear must use the same
  // path, or a clear silently misses: the old setter had no Path, so a page under a pwa scope
  // (/2/, /2f/, ...) wrote a cookie at THAT path, and a root clear could not remove it.
  // the value is a flag, never a credential (see where it is set) — but old scoped cookies from
  // earlier builds still hold full firebase ID tokens, so they are swept once here
  const SESSION_COOKIE_MAX_AGE = 7 * 24 * 60 * 60
  function setSessionMarker() {
    document.cookie = `__session=1;max-age=${SESSION_COOKIE_MAX_AGE};path=/;samesite=lax`
  }
  // every scope prefix the server serves (see `paths` in src/server/app.mjs): the numbered pwa
  // scopes AND the display-only ones. a cookie written without Path defaults to the directory of
  // the page that set it, so an old build left one at whichever of these the user happened to be
  // on — and a clear at the wrong path silently misses it
  const SESSION_COOKIE_SCOPES = [
    ...Array.from({ length: 10 }, (_, i) => ['', 'f', 's', 'm', 'b'].map(s => `/${i}${s}`)).flat(),
    '/f',
    '/s',
    '/m',
    '/b',
  ]
  function clearSessionMarker() {
    document.cookie = '__session=;max-age=0;path=/;samesite=lax'
    // both path spellings: browsers treat /2 and /2/ as different cookie paths, and old builds
    // could have produced either depending on the page's directory
    for (const scope of SESSION_COOKIE_SCOPES) {
      document.cookie = `__session=;max-age=0;path=${scope};samesite=lax`
      document.cookie = `__session=;max-age=0;path=${scope}/;samesite=lax`
    }
    document.cookie = '__session=;max-age=0' // and one with no path at all, as they were written
  }

  let hiddenQuarantined = new Set<string>()
  const hiddenIndex = () => ({ byId: hiddenItems, byName: hiddenItemsByName, quarantined: hiddenQuarantined })
  // THE HIDDEN INGRESS COORDINATOR owns delivery lifecycle, the global write gate and
  // receipt-ordered authority (src/hidden_ingress.ts, implementing the normative design in the
  // vault repo's notes/design/mind_page_hidden_ingress_coordinator.md). It replaces four pieces
  // of state this listener used to keep itself: the authority flag and its epoch (now a durable
  // receipt basis compared against an invalidation frontier), the received/applied generation
  // pair (now open/terminal deliveries, which the gate reads directly), and the dirty-id map
  // (now retained blocked deliveries, healed by a strictly higher same-cell success)
  const hiddenIngress = createHiddenIngress()
  // the listener's completion records and the global blind lane (see hidden_listener_records.ts)
  // the corpus seam: one settle-only tail, one active-producer boundary, one pending-hidden-id
  // membership window (see src/hidden_corpus.ts)
  const hiddenCorpus = createHiddenCorpus()
  // the ONE visible-to-hidden removal, reachable from the persistence deps. the function itself is
  // scoped inside the realtime listener (it needs the item indices and the reducer), so this is
  // the same cross-scope handle idiom used elsewhere in this file. inert before the listener
  // installs, which is correct: there is no visible representation to remove yet
  let removeVisibleForHiddenId: (id: string) => undefined = () => undefined
  // THE STARTUP PREFETCH RESULT, retained. `undefined` means not attempted or failed (identical
  // policy: the index simply stays unauthoritative and hidden creates re-confirm per save); an
  // array — INCLUDING an empty one — means an eligible fixed-owner scan settled successfully
  // before the listener installed, which is what makes a cached first snapshot wait for the
  // server. one value, not a second boolean flag beside it
  let prefetchedHiddenDocs: Record<string, any>[] | undefined
  // THE INITIALIZATION ATTEMPT, retained. terminal on every branch — success, early return,
  // rejection — unlike `initialization`, which resolves only from the rendering pass
  let initializeAttempt: Promise<boolean> | undefined
  const recordAllocator = createRecordAllocator({
    onBlindError: (id, e) => console.error('could not apply remote change:', id, e),
  })
  // the firestore/decryption half of the ONE shared hidden scan (src/hidden_scan.ts). both corpus
  // producers — a create/fixed-update confirmation and the post-prompt candidate scan — read the
  // account's hidden documents exactly this way; the ordering, grouping and fail-closed rules live
  // in the module
  // the owner hidden-set query behind readHiddenMembership and the scan's point answers: ONE
  // server-confirmed read of `user == uid && hidden == true`. shaped this way because a direct get
  // of a DELETED id is denied by the rules and a documentId()-constrained query reproduces the
  // denial (pinned in tests/e2e/rules.spec.ts) — absence from this set IS the answer
  const queryHiddenSet = async (uid = user.uid) =>
    (
      await getDocsFromServer(
        query(collection(getFirestore(firebase), 'items'), where('user', '==', uid), where('hidden', '==', true))
      )
    ).docs
  const decryptHiddenDoc = (data: any, id: string) => decryptItem(Object.assign(data, { id }))

  function hiddenScanDeps(
    run: { publishMembership: (ids: Iterable<string>) => void; cancelled: () => boolean; cancellation: Promise<never> },
    // decrypts ONE raw document. the session `secret` is not always the right key: the post-prompt
    // scan runs BEFORE the validated phrase is published (a save that saw it early could duplicate
    // a record this scan has not registered yet), so it supplies a candidate-keyed decryptor
    decrypt: (data: any, id: string) => Promise<any> = (data, id) => decryptItem(Object.assign(data, { id })),
    // the principal the scan is BOUND to: /_gc passes its captured principal so a sign-out or
    // account switch mid-turn cannot make an acquisition combine another principal's state
    uid: string = user?.uid
  ): ScanDeps {
    const classify = async (id: string, data: any) => {
      const item = await decrypt(data, id)
      const c = classifyHiddenDocument(id, !!item.hidden, item.text)
      return c.kind == 'hidden' ? { ...c, time: item.time } : c
    }
    return {
      openPrefix: () => recordAllocator.openPrefix(),
      queryHidden: async () =>
        (
          await getDocsFromServer(
            query(
              collection(getFirestore(firebase), 'items'),
              where('user', '==', uid),
              where('hidden', '==', true)
            )
          )
        ).docs.map(d => ({ id: d.id, data: d.data() })),
      publishMembership: ids => void run.publishMembership(ids),
      assertLive: () => {
        if (run.cancelled()) throw new Error('hidden corpus stopped')
      },
      cancellation: run.cancellation,
      classify,
      pointRead: async id => {
        const m = await readHiddenMembership(id, { queryHiddenSet: () => queryHiddenSet(uid), stopped: () => ingressStopped, decrypt })
        return m.kind == 'hidden'
          ? { kind: 'hidden' as const, wrapper: m.wrapper, time: m.item?.time }
          : { kind: 'not-hidden' as const }
      },
    }
  }
  // ACTIVE callback contexts: each snapshot callback's lease with the handles it opened, removed
  // when the callback terminalizes. not a subscription registry — stop needs exactly this to fail
  // and block what is still in flight
  const activeIngressContexts = new Set<{ lease: { fail: () => void }; batch: { abort: () => void } }>()
  // STICKY, page-lifetime: firestore does not replay an ignored callback's docChanges, so a
  // dropped callback (sync disabled) or a terminal listener error means this page can never
  // again claim to track the server. reload is the only recovery
  let ingressStopped = false
  // PER-READ stop waiters (see createStopWaiters): a delivery holding a network read cannot be
  // terminalized by batch.abort(), so the wait is raced with stop — and each race detaches on
  // settle, so a healthy page retains nothing. one shared pending promise here leaked a reaction
  // per successful read (round 76), the exact pattern the corpus removed in round 69
  const ingressStopWaiters = createStopWaiters()
  let unsubscribeItems: null | (() => void) = null
  // called after onSnapshot returns: if the stop already happened while it was being installed,
  // the closure is invoked immediately rather than retained for a stop that will never come
  function armItemsUnsubscribe(unsubscribe: () => void) {
    if (ingressStopped) unsubscribe()
    else unsubscribeItems = unsubscribe
  }
  // `active` carries the fatal error of a corpus operation that is stopping ITSELF — a synchronous
  // commit catch that stops and rethrows. it is WRAPPED because JavaScript can legally throw
  // undefined, and the corpus must branch on whether a cause was supplied at all: passing
  // `active?.cause` unconditionally would misread an ordinary external stop (a listener error,
  // sync-disabled shutdown) as an active `undefined` cause, and the operation would lose its real
  // error the way round 69 described
  function stopIngress(reason: string, active?: { cause: unknown }) {
    if (ingressStopped) return // first false-to-true transition only
    ingressStopped = true
    window['_server_current'] = false // no further application will land (see src/live_signal.ts)
    wakeTrial?.onStop()
    syncSign.onStop()
    serverCheck?.stop()
    pushController.onIngressStop()
    console.warn(`hidden ingress STOPPED for this page: ${reason} (reload to recover)`)
    ingressStopWaiters.stop(new Error(`hidden ingress stopped: ${reason}`)) // releases held delivery waiters
    // 0. the corpus first: a held server read or phrase prompt must release its caller, boundary
    //    and tail before anything downstream waits on them
    try {
      // FORWARDED WHOLE: the wrapper is what distinguishes an active `throw undefined` from an
      // ordinary external stop, so there is nothing to branch on here
      hiddenCorpus.stop(active)
    } catch (e) {
      console.error('corpus stop failed:', e) // cleanup below still runs
    }
    // 1. a FRESH outside-callback ordinal, so authority stays unusable even if a sealed older
    //    lease later reaches its ordered turn — a terminal listener error arrives outside any
    //    callback, so there is no lease to fail for it
    hiddenIngress.invalidateAuthority()
    // 2. the ONE writer stop transition, whose first effect is cancelling every name-owned
    //    observer — BEFORE any handle can publish a terminal outcome, since block() synchronously
    //    resolves matching waiters and cancellation cannot retract a resolved promise
    try {
      hiddenPersistence.stop()
    } catch (e) {
      console.error('writer stop failed:', e) // cleanup below still runs
    }
    // 3-4. fail every active lease and block its nonrunning handles (a running application owns
    //      its own outcome under the CAS contract)
    for (const ctx of activeIngressContexts) {
      try {
        ctx.lease.fail()
        ctx.batch.abort() // terminalizes every record that has not finished, including one
        // whose preparation is hung; a running admitted Apply owns its own outcome
      } catch (e) {
        console.error('ingress context cleanup failed:', e)
      }
    }
    // 5. unsubscribe the items listener EXACTLY once — a live listener would keep doing
    //    reserve/fail churn, cache and network work for a page only reload can recover
    try {
      unsubscribeItems?.()
    } catch (e) {
      console.error('items listener unsubscribe failed:', e)
    }
    unsubscribeItems = null
  }

  // sticky: any event that can change hidden VALIDITY marks cleanup owed, and it stays owed
  // until a run actually happens. a non-authoritative hidden revision can introduce a duplicate
  // and be followed only by a metadata-only acknowledgement, and removing a VISIBLE item orphans
  // its global store without any hidden transition at all — neither would ever be recomputed if
  // cleanup only followed a grant or the current revision's own hidden count
  let hiddenCleanupPending = false
  const requestHiddenCleanup = () => {
    hiddenCleanupPending = true
    if (hiddenAuthorityUsable()) reportInvalidHiddenCandidates()
  }

  // DERIVED, never granted at a moment: a sealed candidate's receipt basis must exceed the
  // invalidation frontier AND the delivery gate must be writable — nothing open, ready or
  // running (data already on this client but queued behind a name chain or a phrase prompt
  // would otherwise be invisible to a create's confirmation, duplicating it) and no unhealed
  // block (a skipped hidden record leaves the index unable to claim completeness)
  const hiddenAuthorityUsable = () => hiddenIngress.authorityUsable()


  // the corpus is SERVER-CONFIRMED once a current server revision of the account has been applied
  // (see reserveHiddenAuthority): item code that compares texts with an external source (the
  // pusher's mirror verification) may trust them from here. idempotent; the flag never clears.
  // NOT published after the ingress stopped (sync disabled, a terminal listener error): a stop
  // fails the outstanding work and releases the ordered tail, so a confirmation waiting behind
  // an unapplied delivery would otherwise publish over the old text — `ingressStopped` is set
  // synchronously before any affected lease is released, so this checks the final state at the
  // boundary; an already-published flag stays
  function markServerConfirmed() {
    if (ingressStopped || window['_server_confirmed']) return
    window['_server_confirmed'] = true
    syncSign.onConfirmed()
    init_log('server-confirmed corpus')
    resolveServerConfirmed()
    pushController.onPageReady()
  }
  let resolveServerConfirmed: () => void = () => {}
  let latestReceipt: Receipt = { n: 0, current: false } // the latest items snapshot's receipt (src/live_signal.ts)
  const serverConfirmation = new Promise<void>(resolve => (resolveServerConfirmed = resolve))
  // the corpus SETTLES once for the page (see settleCorpus in src/welcome.ts): the server
  // confirmation, or no confirmation to wait for now — offline, or the timeout on a slow link.
  // item welcome hooks run only after it; a fallback lets them run on the cached corpus (the
  // flag stays false, so gated hooks keep waiting) but releases nothing else — whole-item
  // attribute saves wait for the confirmation itself (_update_attr_async). the timer starts at
  // the welcome step, after the rebuild, since a cached confirmation waits for the rebuild
  async function settleCorpusForWelcome() {
    const how = await settleCorpus({
      confirmation: serverConfirmation,
      online: navigator.onLine,
      timeoutMs: WELCOME_CONFIRMATION_TIMEOUT_MS,
      delay: ms => new Promise(resolve => setTimeout(resolve, ms)),
    })
    init_log(`corpus settled: ${how}`)
    if (how == 'timeout') console.warn(`welcome hooks on an unconfirmed corpus after ${WELCOME_CONFIRMATION_TIMEOUT_MS}ms`)
  }

  // reserves this callback's AUTHORITY LEASE at receipt, in listener order, and returns the
  // settle/revoke pair the application already expects. the coordinator owns the ordering: a
  // sealed candidate advances the durable basis only after every EARLIER lease settles, so a
  // later metadata revision cannot overtake an earlier queued hidden transition and authorize
  // into a state that transition is about to change. `policy` comes from the one snapshot seam
  // (src/snapshot.ts): `revoke` invalidates synchronously at receipt — authority must not stay
  // usable while a cached queue drains — `candidate` may advance the basis, `preserve` neither
  function reserveHiddenAuthority({
    policy,
    confirmsServer = false,
  }: {
    policy: 'candidate' | 'revoke' | 'preserve'
    confirmsServer?: boolean
  }) {
    const lease = hiddenIngress.reserveAuthority(policy == 'candidate')
    const receipt = latestReceipt // this callback's receipt (the reservation runs in its turn)
    if (policy == 'revoke') {
      // EDGE-TRIGGERED level: a cached revision that strips USABLE authority is a live loss and
      // warns; one arriving while authority is already unusable (startup's fail-closed posture,
      // or an offline burst after the first strip) is expected and logs at debug — the level
      // carries the signal, the message and the revocation are identical (owner-directed
      // 2026-08-29: a warning on every ordinary cache-backed owner reload is noise that hides
      // the real one)
      const level = hiddenAuthorityUsable() ? 'warn' : 'debug'
      console[level]('hidden-index authority revoked: cached revision')
      lease.revoke() // synchronously, in the receipt turn, before any await
    }
    let settled = false
    // the lease's own revoke is handed to the application: a failure path records ITS revocation
    // through this lease (idempotent, and never invalidating a newer lease's basis)
    const revoke = (reason = '') => {
      console.warn(`hidden-index authority revoked${reason ? `: ${reason}` : ''}`)
      lease.revoke()
    }
    // settlement still runs behind initialization and in receipt order; `done` resolves only
    // after this lease's ordered effect is consumed, which is when a deferred cleanup may run.
    // the store cascades that unusable authority deferred run again first (see
    // cascadeStoreDelete): their names stay out of the report while they do
    void lease.done.then(() => {
      if (!hiddenAuthorityUsable()) return
      retryStoreCascades()
      runOwedStoreCleanups().catch(console.error)
      if (hiddenCleanupPending) reportInvalidHiddenCandidates()
    })
    const settle = async ({ failed }: { failed: boolean }) => {
      if (settled) return
      settled = true
      // A FAILED LEASE NEVER WAITS, and a successful one settles behind the RETAINED attempt
      // rather than the success-only `initialization` promise (see src/startup.ts, table-tested):
      // awaiting first and inspecting `failed` after is what left settle({ failed: true }) pending
      // forever, queueing every later lease behind it for the page's lifetime
      const outcome = await settleAuthorityLease({
        failed,
        attempt: () => initializeAttempt,
        initialized: () => initialized,
      })
      if (outcome == 'seal') lease.seal()
      else lease.fail()
      // SERVER CONFIRMATION rides the same ordered turn: a sealed current server revision confirms
      // the corpus only after every earlier lease settled (earlier deliveries applied, the first
      // rebuild completed) and this one's own application landed — never at receipt, and never
      // from a failed attempt
      if (outcome == 'seal' && confirmsServer) void lease.done.then(markServerConfirmed)
      // THE LIVE SIGNAL rides the same turn: a sealed server receipt raises it once its ordered
      // effect is consumed, unless a newer receipt or a stop came first (src/live_signal.ts)
      if (outcome == 'seal' && receipt.current)
        void lease.done.then(() => {
          if (!raisesLiveSignal({ applied: receipt, latest: latestReceipt, stopped: ingressStopped })) return
          window['_server_current'] = true
          syncSign.onApplied(receipt, confirmsServer)
          pushController.onTapStateChange()
          pushController.onCurrentSnapshot()
          if (confirmsServer) hiddenPersistence.retryUnavailable()
        })
      if (wakeTrace && receipt.current)
        void lease.done.then(() => {
          noteWake(t => t.onServerApplied(receipt.n, outcome == 'seal' && !ingressStopped))
        })
    }
    return { settle, revoke, lease }
  }

  // an OUTSIDE-callback revocation (a firestore error, sync disabled, a shutdown): it takes a
  // fresh receipt ordinal, so it stales every earlier basis
  function revokeHiddenAuthority(reason = '') {
    if (reason) console.warn(`hidden-index authority revoked: ${reason}`)
    hiddenIngress.invalidateAuthority()
  }


  // ONE serialized corpus turn per GC candidate acquisition (reviews 130-131 §2.1-2.2): shared by
  // /_gc (preview + execution) and next-load owed store cleanups. the coordinated scanner supplies
  // the bounded prefix, membership, point-read precedence, fail-closed indeterminate rows and
  // admitted evidence — and the CANDIDATES are derived inside the turn, before the serialization
  // boundary is released, with the scan queries bound to the captured principal
  async function acquireGcCandidates(
    principal: string,
    live: () => boolean = () => !readonly && !anonymous && user?.uid === principal,
    { includeDuplicates = false }: { includeDuplicates?: boolean } = {}
  ): Promise<{ candidates: GcTarget[]; duplicatePlan: GcDuplicateLocalPlan | null; scannedIds: Set<string> }> {
    return hiddenCorpus.run(async run => {
      if (!live()) throw new Error('principal changed or signed out')
      if (!hiddenAuthorityUsable()) throw new Error('hidden-index authority is not usable')
      const result = await scanHiddenDocuments(hiddenScanDeps(run, undefined, principal))
      if (result.admittedIds.length)
        throw new Error(`admitted deliveries own ${result.admittedIds.length} scanned id(s)`)
      if (!live()) throw new Error('principal changed or signed out')
      if (!hiddenAuthorityUsable()) throw new Error('hidden-index authority was lost during the scan')
      let duplicatePlan: GcDuplicateLocalPlan | null = null
      if (includeDuplicates) {
        const holders = canonicalHolders(hiddenIndex())
        duplicatePlan = gcEvaluateDuplicatesLocal(result.apply, name => holders.get(name))
      }
      return {
        candidates: gcCandidates(
          result.apply.map(row => ({ id: row.id, name: row.name })),
          id => _exists(tempIdFromSavedId.get(id) ?? id)
        ),
        duplicatePlan,
        scannedIds: new Set(result.apply.map(row => row.id)),
      }
    })
  }

  // deletes ONE hidden record iff its exact (id, name, owner-uid) hidden-store IDENTITY is
  // still established: rereads and decrypts INSIDE the transaction; a target that no longer exists
  // returns 'gone' (since 2026-12-03 the rules answer a signed-in, unblocked user's read of a
  // missing items document); a changed name, a hidden->visible transition, unclassifiable
  // plaintext, or a document no longer owned by the captured principal returns 'revalidated'
  // (identity no longer established — a same-id same-name content replacement remains the exact
  // target and is deleted). with `requireOwnerAbsent` (the automatic path alone:
  // runOwedStoreCleanups) the transaction also reads the owner's document, by the same rule, and
  // returns 'owner-present' without deleting where it exists on the server.
  // the principal check is the command's identity fence across transaction retries; the rules stay
  // the authorization layer. used by /_gc, by deleteItem's store cascade (cascadeStoreDelete below;
  // design §5) and by runOwedStoreCleanups
  async function gcDeleteExact(
    db,
    target: { id: string; name: string },
    principal: string,
    { requireOwnerAbsent = false }: { requireOwnerAbsent?: boolean } = {}
  ): Promise<'deleted' | 'gone' | 'revalidated' | 'owner-present'> {
    return runTransaction(db, async tx => {
      const ref = doc(db, 'items', target.id)
      const snap = await tx.get(ref)
      if (!snap.exists()) return 'gone'
      if (snap.data().user !== principal) return 'revalidated'
      const item = await decryptItem(Object.assign(snap.data(), { id: target.id }))
      const c = classifyHiddenDocument(target.id, !!item.hidden, item.text)
      if (c.kind != 'hidden' || c.wrapper.name != target.name) return 'revalidated'
      if (requireOwnerAbsent) {
        const ownerId = target.name.match(/^global_store_(.+)$/)?.[1]
        if (!ownerId) return 'revalidated'
        const ownerSnap = await tx.get(doc(db, 'items', ownerId))
        if (ownerSnap.exists()) return 'owner-present'
      }
      tx.delete(ref)
      return 'deleted'
    })
  }

  // deletes ONE identical extra duplicate hidden record in ONE transaction that reads both the
  // target and its kept record before any write, classifies them, and delegates every policy
  // clause (including parsed-value equality and safe integers) to pure gcExtraDeleteDecision
  // (design §9). GUARANTEE: only the equality of the two parsed server values at the commit, with
  // a smaller record of that name present
  async function gcDeleteExtra(
    db,
    target: GcDuplicateTarget,
    principal: string
  ): Promise<'deleted' | 'gone' | 'revalidated'> {
    return runTransaction(db, async tx => {
      const targetRef = doc(db, 'items', target.id)
      const keptRef = doc(db, 'items', target.keptId)
      const targetSnap = await tx.get(targetRef)
      const keptSnap = await tx.get(keptRef)
      const readDoc = async (snap, id: string): Promise<GcExtraDoc> => {
        if (!snap.exists()) return { exists: false }
        const data = snap.data()
        if (data.user !== principal) return { exists: true, user: data.user }
        const item = await decryptItem(Object.assign(data, { id }))
        return {
          exists: true,
          user: data.user,
          time: data.time,
          classification: classifyHiddenDocument(id, !!item.hidden, item.text),
        }
      }
      const targetDoc = await readDoc(targetSnap, target.id)
      const keptDoc = await readDoc(keptSnap, target.keptId)
      const decision = gcExtraDeleteDecision(targetDoc, keptDoc, target, principal)
      if (decision != 'delete') return decision
      tx.delete(targetRef)
      return 'deleted'
    })
  }


  // deleteItem's STORE CASCADE (design §5 of notes/design/mind_page_hidden_gc.md in the vault
  // repo): the deleted item's global_store_<savedId> record is deleted with it, through /_gc's
  // exact-identity transaction. called only once the OWNER delete has resolved (and from the
  // top again when it was deferred, below), and everything from its entry to the transaction's
  // launch is ONE synchronous turn: the principal captured before the wait is still the
  // signed-in owner, this tab owes the name no save (its write would land on, or re-create, what
  // this deletes; checked before authority, since that save's own echo can be what holds the
  // gate), authority is usable, and the target is the name's settled live holder, never a
  // create or an adoption in flight.
  // BEST-EFFORT: every branch that does not delete leaves the record, which the reporter then
  // reports and /_gc collects, and a record this tab does not hold under the name is not looked
  // for. a save to the same record from another tab or the bridge in the same moment is deleted
  // with it: race (c) of the /_gc comment, accepted by the owner for this cascade (2026-11-16),
  // so there is no content fingerprint.
  // BEYOND THAT CONTRACT (2026-11-17, for the owner's goal of not needing /_gc: design §5):
  // - UNUSABLE AUTHORITY DEFERS the cascade instead of ending it. in a delete of many items the
  //   later ones find authority unusable while the index takes in the earlier stores' removals
  //   (14 of 26 stores were left that way when it ended them). the cascade is queued WITH THE ID
  //   OF THE SETTLED HOLDER IT SAW and runs again at the next authority grant (see
  //   reserveHiddenAuthority), every check made afresh, and it deletes only that very record: a
  //   record that holds the name in its place by then is left and reported (race (b) of the
  //   /_gc comment is not accepted here), as is a holder not settled, at any try. what the wait
  //   does widen is race (c): a later PAYLOAD of that same record, saved by another writer
  //   meanwhile, is deleted with it, and the wait has NO TIME BOUND: CASCADE_RETRIES limits the
  //   tries made at a grant, not the time until one, and a grant may never come in this tab. a
  //   changed principal and an owed save end the cascade at any try. since a later try can be
  //   long after the acknowledgment, the owner item must also still be absent from this tab, by
  //   the id this tab knows it under: that does NOT see an item this tab created and tooling
  //   then recreated under its saved id (tempIdFromSavedId still maps that id to the temporary
  //   one, which is gone), so the store of such an item is still deleted
  // - the store's name is IN FLIGHT (cascadingStores) from deleteItem to this cascade's last
  //   word, and the reporter leaves it out: a store that goes with its item is never announced
  //   as an orphan, and one that stays is reported at that last word (settleStoreCascade), and
  //   then again at each later report like any invalid record. the record a cascade deleted
  //   stays out until the tab has taken its removal in: the commit is known here before the
  //   listener delivers it
  // says nothing on success; a deferral and a skip give their reason at debug, a failed
  // transaction warns (a refused OWNER delete never gets here: deleteItem logs its error only)
  const cascadingStores = new Map<string, string | null>() // name -> null, then the deleted record's id
  let deferredCascades: {
    db: any
    savedId: string
    principal: string
    tries: number
    target: string
    note?: OwedStoreCleanup | null
  }[] = []
  const CASCADE_RETRIES = 3
  async function cascadeStoreDelete(
    db,
    savedId: string,
    principal: string,
    tries = 0,
    target?: string,
    note?: OwedStoreCleanup | null
  ) {
    const name = 'global_store_' + savedId
    const holder = canonicalHolders(hiddenIndex()).get(name)
    if (!holder) return settleStoreCascade(name, false, note) // no record held under the name (most items have none)
    const left = (why: string) => {
      console.debug(`hidden store ${name} left for /_gc: ${why}`)
      settleStoreCascade(name, true, note)
    }
    if (readonly || anonymous || !principal || user?.uid !== principal)
      return left('requires the signed-in owner that deleted the item')
    // its item is back, under the id this tab knows it by (a later try, and tooling; what this
    // does not see is said above): the store is no orphan
    if (_exists(tempIdFromSavedId.get(savedId) ?? savedId)) return settleStoreCascade(name, false, note)
    if (hiddenPersistence.owes(name)) return left('this tab owes it a save')
    // a deferred run keeps to the record its first try saw (target), and only a settled one is deferred
    if (target && holder.id != target) return left(`another record holds the name (${holder.id}, not ${target})`)
    if (holder.pending_create || holder.adopt_id) return left('its record is not settled')
    if (!hiddenAuthorityUsable()) {
      const unusable = 'hidden-index authority is not usable'
      if (tries >= CASCADE_RETRIES) return left(`${unusable}, still after ${tries} retries`)
      deferredCascades.push({ db, savedId, principal, tries: tries + 1, target: holder.id, note })
      return console.debug(`hidden store ${name} deferred to the next authority grant: ${unusable}`)
    }
    try {
      const outcome = await gcDeleteExact(db, { id: holder.id, name }, principal)
      if (outcome == 'deleted') {
        if (note) updateOwedStoreCleanups(() => localStorage, entries => removeOwedStoreCleanups(entries, [note]))
        cascadingStores.set(name, holder.id)
      } else if (outcome == 'gone') settleStoreCascade(name, false, note)
      else left(`the record ${holder.id} changed identity`)
    } catch (e) {
      console.warn(`hidden store ${name} (${holder.id}) left for /_gc: delete failed:`, e)
      settleStoreCascade(name, true, note)
    }
  }
  // a cascade's last word: retire its device note, let its name be reported again, and report a store that stayed
  function settleStoreCascade(name: string, left: boolean, note?: OwedStoreCleanup | null) {
    if (note) updateOwedStoreCleanups(() => localStorage, entries => removeOwedStoreCleanups(entries, [note]))
    cascadingStores.delete(name)
    if (left) requestHiddenCleanup()
  }
  // the deferred cascades run again: at an authority grant, BEFORE that grant's report
  function retryStoreCascades() {
    const deferred = deferredCascades
    deferredCascades = []
    for (const { db, savedId, principal, tries, target, note } of deferred)
      cascadeStoreDelete(db, savedId, principal, tries, target, note).catch(console.error)
  }

  // THE CLEANUPS A WINDOW STILL OWED WHEN IT WENT (section 8 of notes/design/mind_page_hidden_gc.md in
  // the vault repo; the owner, 2026-12-05: "i also still occasionally get hidden item warnings which go
  // away with /_gc"). deleteItem notes on the device, BEFORE it issues the owner delete, a settled
  // store record that this tab does not owe a save to; the cascade retires that note at every last
  // word (deleted, left, or refused owner delete), so a note stays only while a cascade is deferred or
  // its window went away. the next load reads its user's notes once (initialize), keeps the startup
  // warning of those exact (id, name) pairs pending (and leaves those exact pairs out of the live
  // reporter while their verdict is pending; on an offline cached load that never grants authority,
  // the startup warning stays pending for the session), and at its first usable authority awaits
  // waitForPendingWrites outside the serialized turn (a locally deleted item has already left the
  // query result, so hasPendingWrites can be false before the old window's delete reaches the server),
  // then runs /_gc's own acquisition ONCE, intersected with the notes. immediately before launching any
  // transaction it re-reads the signed-in user's notes once from the device and acts only on entries
  // whose exact (user, name, id) still stand in both copies (a note another window withdrew starts no
  // transaction, writes nothing to the note, and releases its held-back warning). each remaining target
  // is deleted through gcDeleteExact with requireOwnerAbsent. one verdict per entry
  // (owedCleanupVerdict): deleted or gone retires the note and clears hiddenItemsInvalid quietly; a
  // surviving non-candidate (duplicate), withdrawn, or revalidated record releases its held-back
  // startup warning (retiring the note except when already withdrawn); owner-present retires the note
  // quietly; scan or transaction failure keeps the note for the next load and warns that cleanup is
  // unconfirmed. nothing here touches a record that has no note of this user's
  const STARTUP_HIDDEN_WARNINGS = {
    duplicate: 'found invalid hidden item under duplicate name',
    anonymous: 'found invalid hidden item on anonymous account',
    orphaned: 'found invalid hidden global_store_* item associated with missing/deleted item',
    malformed: 'found malformed hidden item (unparseable; quarantined, not deleted)',
  }
  let owedStoreCleanups: OwedStoreCleanup[] = [] // awaiting their verdict in this load (initialize -> settled)
  let owedStoreCleanupsStarted = false // run once per load, at the first usable authority grant
  async function runOwedStoreCleanups() {
    if (owedStoreCleanupsStarted || !owedStoreCleanups.length || readonly || anonymous || fixed || !user?.uid) return
    owedStoreCleanupsStarted = true
    const owed = owedStoreCleanups
    const principal = user.uid
    const live = () => !readonly && !anonymous && !fixed && user?.uid === principal
    const db = getFirestore(firebase)
    const settled: OwedStoreCleanup[] = [] // their notes leave the device
    const clearInvalidIds = new Set<string>()
    let reportLive = false
    const applyVerdict = (entry: OwedStoreCleanup, outcome: OwedCleanupOutcome, why: string, error?: unknown) => {
      const verdict = owedCleanupVerdict(outcome)
      if (verdict.clearInvalid) {
        clearInvalidIds.add(entry.id)
        if (hiddenItems.has(entry.id)) cascadingStores.set(entry.name, entry.id)
      }
      if (verdict.retireNote && (verdict.clearInvalid || !cascadingStores.has(entry.name))) settled.push(entry)
      if (verdict.warn == 'unconfirmed') {
        console.warn(`owed cleanup of hidden store ${entry.name} (${entry.id}) is unconfirmed (${why}):`, error)
        return
      }
      console.debug(`owed cleanup of hidden store ${entry.name} (${entry.id}): ${why}`)
      if (verdict.warn != 'orphan') return
      if (hiddenItems.has(entry.id)) {
        reportLive = true
        return
      }
      const owner = entry.name.replace(/^global_store_/, '')
      if (_exists(tempIdFromSavedId.get(owner) ?? owner)) return
      const invalid = (hiddenItemsInvalid ?? []).find(
        e => e.reason == 'orphaned' && e.wrapper.id === entry.id && e.wrapper.name === entry.name
      )
      if (invalid) console.warn(STARTUP_HIDDEN_WARNINGS.orphaned, invalid.wrapper.name, invalid.wrapper.id)
    }
    try {
      let candidates: GcTarget[]
      let scannedIds: Set<string>
      try {
        await waitForPendingWrites(db)
        ;({ candidates, scannedIds } = await acquireGcCandidates(principal, live))
      } catch (e) {
        for (const entry of owed) applyVerdict(entry, { kind: 'scan-failed' }, 'no conclusive corpus', e)
        return
      }
      const targets = gcIntersect(owed, candidates)
      // re-read the signed-in user's notes ONCE immediately before launching any transaction:
      // another window whose cascade settled and left the store for /_gc may have withdrawn the
      // note while this load waited at waitForPendingWrites or in its scan
      const fresh = targets.length
        ? owedStoreCleanupsForUser(readOwedStoreCleanups(() => localStorage), principal)
        : []
      await Promise.all(
        owed.map(async entry => {
          if (!targets.some(t => t.id === entry.id && t.name === entry.name)) {
            const presentOnServer = scannedIds.has(entry.id)
            return applyVerdict(
              entry,
              { kind: 'not-candidate', presentOnServer },
              presentOnServer ? 'no candidate, left to /_gc' : 'already gone'
            )
          }
          if (!fresh.some(f => f.id === entry.id && f.name === entry.name && f.user === entry.user))
            return applyVerdict(entry, { kind: 'withdrawn' }, 'withdrawn before delete')
          try {
            const result = await gcDeleteExact(db, entry, principal, { requireOwnerAbsent: true })
            applyVerdict(entry, { kind: 'tx', result }, result == 'revalidated' ? 'revalidated, left to /_gc' : result)
          } catch (e) {
            applyVerdict(entry, { kind: 'tx-failed' }, 'delete failed', e)
          }
        })
      )
      if (clearInvalidIds.size)
        hiddenItemsInvalid = (hiddenItemsInvalid ?? []).filter(e => !clearInvalidIds.has(e.wrapper.id))
      if (settled.length)
        updateOwedStoreCleanups(
          () => localStorage,
          entries => removeOwedStoreCleanups(entries, settled)
        )
    } finally {
      owedStoreCleanups = []
      if (reportLive) requestHiddenCleanup()
    }
  }

  // recomputes and REPORTS invalid hidden records from CURRENT state — runs INSIDE the
  // serialized snapshot chain on a false -> true authority grant, so classification cannot race
  // remote applications. startup candidates are not deleted from their (stale) provisional
  // classification: startup ORPHANS were never indexed (see buildHiddenIndex), so one whose
  // owner has since arrived is REGISTERED (valid again, and the owner's in-memory global_store
  // is synced), one re-keyed into the index by a remote change defers to current-state rules,
  // and only one still ownerless is reported; duplicates and post-init arrivals are recomputed
  // from the live index by classifyInvalidHidden (a record renamed to a unique name, or a store
  // whose owner arrived, is simply no longer classified). malformed stays quarantined.
  // REPORTS invalid hidden records; it no longer deletes any. automatic client-side deletion is
  // what made this path dangerous: a classification is a statement about the state at one
  // moment, while the delete it queues lands later — after another client may have renamed or
  // updated that very document into a valid record. every attempt to make that safe (a frontier,
  // then generations, then per-write preconditions) added machinery without closing it, so the
  // destructive half is simply gone. duplicates stay quarantined OUT of the promotable index
  // (see quarantineNonCanonical) so they cannot resurrect old state, and physical compaction —
  // if it is ever wanted — belongs in an explicit maintenance path, not in a render-time client
  function reportInvalidHiddenCandidates() {
    hiddenCleanupPending = false
    // point every name that HAS a live record at that record first, so a stale alias cannot make
    // the real current record look redundant
    repairNameIndex(hiddenIndex())
    const ownerExists = id => _exists(tempIdFromSavedId.get(id) ?? id) // owner may be under a temp id
    const retained = []
    for (const entry of hiddenItemsInvalid ?? []) {
      const { wrapper, reason } = entry
      if (reason == 'malformed') {
        retained.push(entry) // unreadable: reported, never touched
        continue
      }
      if (reason != 'orphaned') continue
      if (hiddenItems.has(wrapper.id)) continue // re-keyed by a remote change: live rules decide
      const owner = wrapper.name.replace(/^global_store_/, '')
      if (ownerExists(owner)) {
        console.warn('registering startup-orphaned hidden item whose owner arrived', wrapper.name, wrapper.id)
        // the CONTROLLER's merge, like every registration path: a bare mergeUnseen bypasses the
        // baseline rebase and keeps the projection's identity, which defeats the selection CAS
        // (round 36). the manual owner sync below covers only the NON-adopted outcomes — for
        // 'adopted' mergeAdoptedStore has already published the projection, and syncing again from
        // byName was the round-35 double sync
        const outcome = registerHidden(hiddenIndex(), wrapper, mergeAdoptedStore)
        // a changed publication re-renders the owner AND its dependents (see storePublisher)
        if (outcome != 'adopted') storePublisher.registerOwner(wrapper.name)
        continue
      }
      retained.push(entry) // still ownerless: reported and left alone
    }
    hiddenItemsInvalid = retained
    const invalid = classifyInvalidHidden(hiddenIndex(), ownerExists)
    // duplicates are removed from the PROMOTABLE index (not from the server): a retained
    // duplicate whose canonical record is later removed would otherwise be promoted and
    // resurrect old state, which is the only reason deleting them ever seemed necessary
    quarantineNonCanonical(hiddenIndex(), invalid)
    // a store whose cascade is in flight in this tab is left out of the report: it goes with its
    // item, or the cascade's last word requests this report again (see cascadingStores). so is
    // the exact record a cascade deleted, until its removal has come in and it is forgotten here,
    // and any exact (id, name) pair awaiting its owed-cleanup verdict in this load (a different id
    // under the same name is still reported as today)
    for (const [name, id] of cascadingStores) if (id && !hiddenItems.has(id)) cascadingStores.delete(name)
    const reported = invalid.filter(({ wrapper, reason }) => {
      if (reason != 'orphaned') return true
      if (owedStoreCleanups.some(e => e.id === wrapper.id && e.name === wrapper.name)) return false
      const cascade = cascadingStores.get(wrapper.name)
      return cascade !== null && cascade !== wrapper.id
    })
    if (reported.length)
      console.warn(
        `${reported.length} invalid hidden record(s) reported and quarantined (not deleted):`,
        reported.map(({ wrapper, reason }) => `${reason} ${wrapper.name} (${wrapper.id})`).join('; ')
      )
  }

  let hiddenItemsByName = new Map() // see hiddenItems: present and empty before the first build
  let hiddenItemsInvalid
  let resolve_init // set below
  function init_log(...args) {
    console.debug(`[${Math.round(performance.now())}ms] ${args.join(' ')}`)
  }

  // function to initialize new item state to serve as central listing
  function initItemState(item, index, state = {}) {
    // state used in onEditorChange
    if (!item.attr) item.attr = null // default to null for older items missing attr
    // NOTE: editable is transient UX state unless saved in item.attr; pushable is ALWAYS transient
    // (never saved, see set pushable)
    item.editable = (item.attr?.editable ?? true) || fixed // fixed items are always editable (but not deletable)
    item.pushable = false // transient: the pusher marks after the corpus is server-confirmed
    item.shared = _.cloneDeep(item.attr?.shared) ?? null
    item.previewable = false // should be true iff previewText && previewText != text
    item.previewText = null
    item.expanded = null // macro expansion state initialized in expandMacros or during render toHTML in Item.svelte
    item.editing = false // otherwise undefined till rendered/bound to svelte object
    item.editingPromoted = false
    item.matching = false
    item.listing = false
    item.target = false
    item.target_context = false
    item.target_nesting = -Infinity
    item.target_prefix_nesting = -Infinity
    item.tagMatches = 0
    item.firstTagMatch = false
    item.labelMatch = false
    item.prefixMatch = false
    item.pinnedMatch = false
    item.pinnedMatchTerm = ''
    item.uniqueLabel = ''
    // item.uniqueLabelPrefixes = [];
    item.contextLabel = ''
    item.matchingTerms = []
    item.matchingTermsSecondary = []
    item.childLabels = []
    item.childrenString = ''
    item.childHighlightSelected = ''
    item.childHighlightSecondary = ''
    item.missingTags = []
    item.danglingTags = []
    item.hasError = false
    item.failedTests = false
    // state from updateItemLayout
    item.index = index
    item.aboveFold = false
    // item.prominence = 0;
    item.leader = false
    item.mover = false
    item.timeString = ''
    item.timeOutOfOrder = false
    item.meta = itemMeta[item.id] ?? null
    item.height = 0
    item.rendered = false
    item.resolve_height = null // invoked from onItemResized on first resize during render
    item.resolve_render = null // invoked from onItemResized when rendering is complete
    item.column = 0
    item.lastColumn = 0
    item.nextColumn = -1
    item.nextItemInColumn = -1
    item.outerHeight = 0
    item.pos = -1 // layout position in column
    item.lastPos = -1
    item.lastVisible = false
    // dependents (filled below)
    item.dependents = []
    item.dependentsString = ''
    // other state
    item.lastEvalTime = 0 // used for _item.get_log
    item.lastRunTime = 0 // used for _item.get_log
    item.version = 0
    item.running = 0 // tracked as number to allow nesting
    item.acting = '' // words of an agent about to act on this item, or '' (in-tab, never saved)
    return _.merge(item, state)
  }

  // returns whether the rebuild ran to completion. it is a VALUE, not the success-only
  // `initialization` promise: that one resolves from the rendering pass, so the encryption/signout
  // early return below left it pending forever — and every caller that awaited it, including every
  // authority lease's settle(), queued behind it for the page's lifetime
  async function initialize(): Promise<boolean> {
    // NO fresh outside-callback revocation here. the INITIALIZING CALLBACK'S OWN LEASE owns this
    // lifecycle: it reserved an ordinal at receipt and seals only after this rebuild succeeds, so
    // a fresh ordinal would additionally stale every later callback that should be able to grant
    // once the rebuild lands. authority is still only ever granted by a current
    // (server, no-pending-writes) revision of the full-account query: a cache-initialized account
    // may be partial, and fixed pages never hold durable authority — their creates re-confirm per
    // save (see saveHiddenItem)
    // initialization rebuilds the index from scratch; the coordinator's retained blocks belong
    // to deliveries, which initialization does not open (see the design's first-snapshot
    // boundary) — nothing to clear here


    // NOTE: no attempt is made to restrict what owner code can do on the isolated origin. that
    // is not a boundary anything inside an origin can provide — a same-origin realm recreates the
    // whole firebase facade — and it does not need to be one: that origin holds no session, no
    // secret and no session cookie

    // a test seam: the startup-race row stalls the build here so a server change can arrive
    // between the first snapshot and the index (tests/e2e/lifecycle.spec.ts)
    const stall = Number(window['_initialize_stall_ms']) || 0
    if (stall) await new Promise(resolve => setTimeout(resolve, stall))
    // decrypt any encrypted items
    try {
      items = await Promise.all(items.map(decryptItem))
    } catch (e) {
      await encryptionError(e)
      return false
    }
    if (signingOut) return false

    // remove "admin" items (e.g. welcome item) on readonly account
    if (readonly) _.remove(items, item => adminItems.has(item.id))

    // filter "hidden" items used for encrypted synced storage
    // also move into hiddenItems map for easy access later
    // warn about hidden items on anonymous account
    const existing_ids = new Set<string>() // ids for global_store cleanup
    items.forEach(item => {
      if (!item.hidden) existing_ids.add(item.id)
    })
    deletedSavedIds = new Set<string>()
    hiddenItems = new Map()
    hiddenItemsByName = new Map()
    storePublisher.clear()
    hiddenQuarantined = new Set<string>()
    hiddenItemsInvalid = []
    // the cleanups that an earlier page on this device still owed (see runOwedStoreCleanups): read
    // once, here, so that the startup warning of exactly those records waits for their verdict
    owedStoreCleanups =
      readonly || anonymous || fixed || !user?.uid ? [] : owedStoreCleanupsForUser(readOwedStoreCleanups(() => localStorage), user.uid)
    owedStoreCleanupsStarted = false
    // index transitions are extracted and table-tested (see buildHiddenIndex in src/hidden.ts):
    // ascending-id order resolves duplicate names to the minimum id, and orphan classification
    // is skipped on fixed pages, which load only the shared subset of the account's items
    for (const entry of buildHiddenIndex(
      hiddenIndex(),
      items.filter(item => item.hidden),
      { anonymous, checkOrphans: !fixed, existingIds: existing_ids }
    )) {
      const owed = entry.reason == 'orphaned' && owedStoreCleanups.some(e => e.id === entry.wrapper.id && e.name === entry.wrapper.name)
      if (!owed) console.warn(STARTUP_HIDDEN_WARNINGS[entry.reason], entry.wrapper.name, entry.wrapper.id)
      hiddenItemsInvalid.push(entry) // { wrapper, reason } — deletion is gated on authority below
    }
    items = items.filter(item => !item.hidden)

    // extract special tag functions
    // NOTE: this evaluates owner-authored js DIRECTLY (not through Item.eval), so it is one of
    // NOTE: this evaluates owner-authored js directly, not through Item.eval
    for (const item of items) {
      if (!item.text.includes('_special_tag_aliases')) continue // quick check
      // this runs BEFORE the initial itemTextChanged pass, so item.vaultScan is not yet
      // set -- scan INLINE (review 148 §1.1: a raw fallback here would let a malformed
      // candidate's nested js block execute during a reload)
      const js = extractBlock(scanInert(item.text).grammarText, 'js')
      if (!js) continue
      try {
        // note we need to use a function wrapper to avoid polluting global scope
        const f = eval.call(window, '(()=>{' + js + '; return _special_tag_aliases })()')
        if (typeof f !== 'function') throw new Error('invalid non-function _special_tag_aliases in item' + item.id)
        specialTagFunctions.push(f)
      } catch (e) {
        console.error(e)
      }
    }

    withBusy(BUSY_STEPS.init, () => {
    indexFromId = new Map<string, number>() // needed for initial itemTextChanged
    items.forEach((item, index) => indexFromId.set(item.id, (item.index = index)))
    items.forEach((item, index) => {
      itemTextChanged(index, item.text, false /*update_deps*/) // deps handled below after index assignment
      initItemState(item, index, {
        admin: adminItems.has(item.id),
        savedId: item.id,
        savedTime: item.time,
        savedAttr: _.cloneDeep(item.attr),
        savedText: item.text,
      })
    })
    // the session takes its place in the browser's history NOW that the notebook is known, from the state
    // the browser is on now (startupPlace, src/history_entries.ts). A launch on the notebook's own kept
    // entry continues it (its index and run; its state is the session's copy); on any other state it starts
    // a new run, its first write replacing that state. A traversal while the page was starting has already
    // moved the browser (onPopState could only note it): then NOTHING is written here, whatever the position
    // reached holds, since the write would replace it or drop the entries ahead of it under the index of the
    // entry left (review 1 of scroll_history: browser entries [0, 1, 2], Back to 1, then this write:
    // [0, 1, 3]; review 3: an older run's query at the same index and address taken for the entry left,
    // and a cleared position renumbered and followed by its address's query, the entry left gone), and the
    // position is applied once the page is initialized (below)
    historyOwner = [admin ? 'admin' : '', user?.uid ?? '', fixed ? `${sharer}/${shared_key}` : ''].join('|')
    const place = startupPlace(historyOwner, launchEntry, history.state, popStateDeferred)
    sessionStateHistoryIndex = place.index
    sessionRun = place.run ?? Date.now() // its run continued, or a new one
    positionUnknown = false
    popStateDeferred = place.deferred
    if (place.held) sessionStateHistory.set(place.index, _.cloneDeep(place.held))
    // where a stop goes back to (onPopState): the kept entry the session continues, which the browser is on;
    // after a traversal while the page was starting, the entry the page was created on when its whole state
    // was an entry of THIS notebook's (launchAnchor: the session holds none yet, so when the position reached
    // is one the app cannot take, the browser returns to that entry, which is then restored as any entry
    // reached). The owner alone admitted a cleared position, a fragment's and a damaged entry of the
    // notebook's: a trip back to a position the app already knew it could not restore (review 6)
    retireReturn()
    sessionEntryKey = place.held ? historyKey() : place.deferred && launchAnchor(launchEntry, historyOwner) ? launchKey : null
    finalizeStateOnEditorChange = true // make initial empty state final
    launchStateOnEditorChange = true // the launch's own view (see record in onEditorChange)
    // the address's query, applied after the welcome: pending when the address is not empty, and over an entry
    // of the notebook's that entry is kept as it is until then, the first view not written (see launchQueryPending)
    ;({ pending: launchQueryPending, kept: launchQueryKept } = launchQuery(place, url_fragment))
    launchQueryReplaced = false
    regroupTimeRowsPending = regroupTimeRowsForced = true // the initialized corpus gets its time rows, whatever ranked the empty query before it
    onEditorChange('') // initial sorting
    // the label tree of every item (the tag parents, ancestries, adoptions and closures at once)
    // changes are handled in itemTextChanged (w/ update_deps==true)
    deriveLineage()
    items.forEach((item, index) => {
      // initialize missingTags (and danglingTags) based on labels & tags (initialized above)
      // changes are handled in itemTextChanged (w/ update_deps==true)
      updateMissingTags(item)
      // the carrier flag (the tag applies to the carrier's descendants; the derivation above
      // read it through the raw tags)
      item.autodepRoot = item.tagsRaw.includes('#_autodep')
      // initialize deps, deephash, missing tags/labels
      // changes are handled in itemTextChanged (w/ update_deps==true)
      item.deps = item.derivedDeps
      item.deephash = hash(
        item.deps
          .map(id => items[indexFromId.get(id)].hash)
          .concat(item.hash)
          .join()
      )
      item.deepasync = item.async || item.deps.some(id => items[indexFromId.get(id)].async)
      item.deps.forEach(id => items[indexFromId.get(id)].dependents.push(item.id))
    })
    items.forEach(item => {
      item.depsString = itemDepsString(item)
      item.styleDepsString = itemStyleDepsString(item)
      item.dependentsString = itemDependentsString(item)
    })
    })

    if (scrollerRemembered) {
      const stale = staleScrollerItems(items)
      if (stale.length > 0) { staleScrollerLabels = stale; console.warn(`Remembered Page mode: outdated items (${stale.join(', ')}). Update them, or use /_scroller to reset to Body, then reload.`) }
    }
    initItems() // invoke _init on items

    processed = true
    // init_log(`processed ${items.length} items`);

    // NOTE: last step in initialization is rendering, which is handled asynchronously by svelte and considered completed when onItemResized is invoked for each item (zero heights are logged as warning); we support initialization in chunks, but it seems background rendering can make rendered items unresponsive (even if done in small chunks with large intervals), so best option may be to have a hard truncation point to limit initialization time -- the downside of uninitialized items is that their heights are not known until they are rendered

    // in fixed mode, determine fixed ordering and hideIndex == maxRenderedAtInit before rendering
    if (fixed) {
      items = _.sortBy(items, item => item.attr?.shared?.indices?.[shared_key] ?? Infinity)
      maxRenderedAtInit =
        hideIndexMinimal =
        hideIndexFixed =
        hideIndex =
          _.sumBy(items, item => (item.shared?.indices?.[shared_key] >= 0 ? 1 : 0))
    }
    const unpinnedIndex = _.findLastIndex(items, item => item.pinned) + 1
    await renderRange(
      0,
      unpinnedIndex || 10 /*initial chunk*/,
      10 /*chunk*/,
      Math.min(maxRenderedAtInit, items.length) /*cutoff*/,
      100 /*delay*/
    ).then(() => {
      init_log(`initialized ${items.length} items`)
      initialized = true
      pushController.onPageReady()
      // a traversal that arrived while the page was starting is applied now, as the popstate of the entry
      // the browser is on (its view, or its fragment when it holds no state), unless that is the entry the
      // session is on as it holds it (a restored tab can send a popstate for the entry it starts on). The
      // launch's fragment was the departed entry's and is dropped, and the layouts of the entry's query
      // yield to the entry's own position, as they do to an explicit scroll (while the page still renders
      // its visible items every layout scrolls to the item a query names)
      if (popStateDeferred) {
        popStateDeferred = false
        const state = history.state
        if (!(state && _.isEqual(state, sessionStateHistory.get(sessionStateHistoryIndex)))) {
          url_fragment = null
          onPopState({ state })
        }
      }
      resolve_init()
    })
    return initialized
  }

  let rendered = false
  let renderStart = 0
  let renderEnd = 0
  // the items the measuring column mounts, BY IDENTITY: a chunk is sliced by position, but a
  // re-ranking during the pass (the restored state's query, an expansion) moves items, and a
  // window by index then never mounts an awaited item that moved past it (nor does the page,
  // when it also moved beyond hideIndex): the pass waited forever and `rendered` never came
  // (2026-10-01, a reload with eleven items ranked ahead of the chunk; the chain log named it)
  let renderIds = new Set<string>()
  let keepOnPageDuringDelay = false

  // TIME-BUDGETED initial rendering (init_perf, 2026-09-07): the hidden-column measuring pass
  // renders as many items per turn as the previous turn's wall time suggests fit the budget
  // (nextRenderChunk, table-tested) and yields between turns to input and painting. fixed
  // 10-item chunks were 0.3-0.8 s tasks on a desktop and several seconds on a phone — the page
  // showed early and then froze until the initial render finished
  const RENDER_BUDGET_MS = 60
  const RENDER_CHUNK_MAX = 10 // the fixed cap: a cheap turn can grow back to it after expensive ones
  function renderRange(start, end, chunk, cutoff, delay) {
    const started = performance.now()
    renderStart = start
    renderEnd = Math.min(cutoff, end)
    const chunkItems = items.slice(renderStart, renderEnd)
    renderIds = new Set(chunkItems.map(item => item.id))
    return Promise.all(
      chunkItems.map(
        item =>
          new Promise(resolve => {
            if (item.height > 0) resolve(item.height)
            else item.resolve_height = resolve // resolve later from onItemResized
          })
      )
    ).then(() => {
      if (!keepOnPageDuringDelay) {
        renderStart = renderEnd
        renderIds = new Set()
      }
      if (renderEnd < cutoff) {
        // init_log(`rendered items ${renderStart}-${renderEnd}`)
        if (start == 0 || Math.floor(start / 100) < Math.floor(renderEnd / 100))
          init_log(`rendered ${renderEnd}/${items.length} items (limit ${cutoff})`)
        const next = nextRenderChunk(renderEnd - start, performance.now() - started, RENDER_BUDGET_MS, RENDER_CHUNK_MAX)
        tick().then(() => yieldToInput(() => renderRange(renderEnd, renderEnd + next, next, cutoff, delay), delay))
      } else {
        init_log(`rendered ${cutoff}/${items.length} items (limit ${cutoff})`)
        rendered = true
        // trigger a layout, even if onItemResized was never invoked
        // ensures scroll-to-header as needed to remove loading overlay
        updateItemLayout()
      }
    })
  }

  // yields between render turns: an idle callback where available (its timeout keeps progress
  // under sustained activity), else a zero timeout — either lets queued input run first
  function yieldToInput(fn: () => void, timeout: number) {
    if (typeof window['requestIdleCallback'] == 'function') window['requestIdleCallback'](() => fn(), { timeout })
    else setTimeout(fn, 0)
  }
  async function renderItem(item) {
    if (!(item instanceof _Item)) throw new Error('invalid item, must be of type _Item')
    if (!rendered) throw new Error('can not render specific item before initial rendering is complete')
    renderStart = item.index
    renderEnd = item.index + 1
    renderIds = new Set([item.id])
    return tick().then(
      () =>
        new Promise(resolve => {
          const _item = __item(item.id)
          // set up resolve_render callback to be resolved from onItemResized
          // ensure any other pending render promises are also resolved
          const prev_resolve = _item.resolve_render
          _item.resolve_render = elem => {
            prev_resolve?.(elem)
            resolve(elem)
          }
          // if item container is available, we can invoke onItemResized immediately
          // note this will compute latest height and look for pending elements to see if render can be resolved
          const container = item.elem?.querySelector('.container')
          if (container) onItemResized(item.id, container, 'renderItem')
        })
    )
  }

  let updateInstance_task
  const consoleRecord = createConsoleRecord()
  function updateInstance() {
    if (anonymous) return // can not track anonymous instances (at least not by user, and can not write to firestore)
    const task = async () => {
      if (updateInstance_task != task) return // task cancelled or replaced
      if (!instanceId) return setTimeout(task, 1000) // instance id not set yet, try again in 1s
      if (instanceId != instance.user + '-' + instance.init_time) console.error('inconsistent instance id/info')
      if (instance.focus_time != focus_time) console.error('inconsistent instance info (focus_time)')
      // the device name is the profile's shared preference (/device in any tab of this origin):
      // re-read at every publication, so a sibling tab's change reaches this record too
      instance.device_name = localStorage.getItem('mindpage_device_name') || null
      instance.reloaded = reloaded // the recovery reload that produced this page, if any (see the stamps at load)
      const readKey = () => {
        if (anonymous || readonly || !user?.uid || instance.user != user.uid || (fixed && sharer && sharer != user.uid)) return null
        const v1 = kdfWriteEnabled()
        const slot = v1 ? kdfSession.current() : typeof secret == 'string' && secret && !v0Provenance.isProvisional(secret) ? secret : null
        return slot ? { uid: user.uid, v1, gen: kdfSession.generation(), slot } : null
      }
      const read = await consoleRecord.prepare(readKey, encrypt)
      if (updateInstance_task != task) return
      const cipher = read?.()
      if (cipher) instance.console = cipher
      else delete instance.console
      instance.update_time = Date.now()
      // console.debug('updated instance')
      // unwrapped: this page's own heartbeat record (single writer, harmless if replayed)
      const sentAt = instance.update_time
      const write = rawSetDoc(doc(getFirestore(firebase), 'instances', instanceId), instance)
      ownWrites.track(write, sentAt)
      noteWake(t => t.onInstanceWrite(write))
      write.catch(console.error).finally(() => {
        setTimeout(task, 1000 * 60) // update again in ~60 (+setDoc time)
      })
    }
    updateInstance_task = task // cancels & replaces any previous task
    setTimeout(task) // initial dispatch
  }

  const hasPendingUnloadWork = () =>
    (processed && items.some(item => unsaved(item) || hasLocalIntent(item))) ||
    deleteHolds.hasAny() ||
    reloadHolds.size > 0 ||
    hiddenPersistence.owesAny()
  const replaceOrReloadSignInUrl = (nextUrl: string, onFail?: () => void) => (nextUrl === location.href ? reloadPage(onFail) : location.replace(nextUrl))

  function navigateSignInUrl(mode: SignInParamValue | null) {
    if (nativeNeedsReload) return false
    if (hasPendingUnloadWork()) {
      _modal_alert('Save edits and wait for pending saves, deletes, commands, or pushes before switching sign-in mode.')
      return false
    }
    // Release the auth transition guard and clear stored markers, keeping signInRecovery active while user is absent.
    signingIn = false
    if (!user) signInRecovery = true
    try { window.sessionStorage.removeItem(SIGNIN_PENDING_KEY) } catch {}
    clearSessionMarker()
    replaceOrReloadSignInUrl(buildSignInTrialUrl(location.href, mode), () => { signInRecovery = true })
    return true
  }
  const setNativeSignIn = (next: { id: string; phase: 'waiting' | 'submitted'; handler: NativeAuthHandler } | null) => {
    nativeSignIn = next
    nativeSignInPhase = next?.phase ?? null
  }
  function clearPendingSignInMarkers() {
    try { if (window.sessionStorage.getItem(SIGNIN_PENDING_KEY) === '1') window.sessionStorage.removeItem(SIGNIN_PENDING_KEY) } catch {}
    if (/(?:^|;\s*)__session=signin_pending(?:;|$)/.test(document.cookie)) clearSessionMarker()
  }
  function cancelWaitingNativeSignIn(): boolean {
    if (!nativeSignIn || nativeSignIn.phase !== 'waiting') return false
    const attempt = nativeSignIn
    setNativeSignIn(null) // invalidate locally first; waiting never mutated shared state
    signingIn = false
    try {
      const ret = attempt.handler.postMessage({ op: 'cancel', id: attempt.id })
      if (isPromiseLike(ret)) void Promise.resolve(ret).then(() => {}, () => {})
    } catch {}
    return true
  }
  const onNativeSignInPageHide = () => {
    if (!useNativeShellUi) return
    nativePageHidden = true
    cancelWaitingNativeSignIn()
  }
  function cancelNativeSignInToDemo() {
    if (isNativeGuarded()) return false
    cancelWaitingNativeSignIn()
    if (user) { signingIn = false; return true }
    if (hasPendingUnloadWork()) {
      _modal_alert('Save edits and wait for pending saves, deletes, commands, or pushes before cancelling sign-in.')
      return false
    }
    signingIn = false
    signInRecovery = true
    try { reloadPage(() => { signInRecovery = true }) } catch { signInRecovery = true }
    return true
  }
  const backToPopupSignIn = () => navigateSignInUrl('popup')
  const cancelSignInToDemo = () => (useNativeShellUi ? cancelNativeSignInToDemo() : navigateSignInUrl(null))

  function showSignInFailureModal(
    code: string | null,
    { offerPopupEscape, popupBlocked = false, reloadOnRetry = false, background, message }: { offerPopupEscape: boolean; popupBlocked?: boolean; reloadOnRetry?: boolean; background?: string; message?: string }
  ) {
    const allowPopupEscape = offerPopupEscape && !useNativeShellUi
    const base = message ?? (popupBlocked
      ? 'MindPage could not open a popup required to sign you in to your Google account. Please change your browser settings to allow popups and try again.'
      : allowPopupEscape
        ? 'Google sign-in didn’t finish. You can try again or use popup sign-in.'
        : 'MindPage could not sign you in to your Google account.')
    const show = () => void _modal(!popupBlocked && code ? `${base} (${code})` : base, {
      confirm: reloadOnRetry ? 'Reload' : 'Try Again',
      ...(allowPopupEscape ? { extra: 'Back to popup sign-in', onExtra: () => backToPopupSignIn() } : {}),
      cancel: 'Cancel',
      ...(background ? { background } : {}),
      onConfirm: () => (reloadOnRetry ? reloadPage(() => { signInRecovery = true }) : signIn()),
      onCancel: () => cancelSignInToDemo(),
    }).then(() => { if (useNativeShellUi && recoveryPromptDeferred && recoveryPrompt && !isNativeGuarded() && !signingIn && !reloading && !nativeSignIn) openRecoveryPrompt() })
    if (!useNativeShellUi || modal) show()
    else void modalReady.then(() => { if (!user && !signingIn && !reloading && !isNativeGuarded()) show() })
  }

  let signingIn = false
  async function runNativeSignIn(handler: NativeAuthHandler) {
    // Phase 1 (waiting): cancellable; zero shared account, key, relay, storage, or cookie mutations.
    nativeAttemptStarted = true
    const attempt = { id: createNativeAuthId(), phase: 'waiting' as 'waiting' | 'submitted', handler }
    setNativeSignIn(attempt)
    signingIn = true
    setTimeout(() => (document.activeElement as HTMLElement)?.blur?.())
    const isCurrentWaiting = () =>
      nativeSignIn === attempt && attempt.phase === 'waiting' && !signingOut && !signedOut && !reloading && !nativePageHidden && !nativeNeedsReload && document.defaultView === window
    const failWaiting = (reason: NativeAuthErrorWord | 'malformed' | 'auth', code: string | null = null, message?: string) => {
      if (nativeSignIn !== attempt || attempt.phase !== 'waiting') return
      setNativeSignIn(null)
      signingIn = false
      showSignInFailureModal(code, { offerPopupEscape: false, message: message ?? nativeSignInFailureMessage(reason), background: 'cancel' })
    }
    let rawPromise: unknown
    try { rawPromise = handler.postMessage({ op: 'signIn', id: attempt.id }) } catch { rawPromise = null }
    if (!isPromiseLike(rawPromise)) {
      if (isCurrentWaiting()) { console.error('native sign-in failed: non-promise'); failWaiting('failed') }
      return
    }
    let rawReply: unknown
    try { rawReply = await rawPromise } catch {
      if (isCurrentWaiting()) { console.error('native sign-in failed: rejected'); failWaiting('failed') }
      return
    }
    // Pre-submission rechecks (still Phase 1): drop token unused with zero shared changes if any check fails.
    if (!isCurrentWaiting()) return
    const auth = getAuth(firebase)
    if (auth.currentUser) {
      setNativeSignIn(null)
      signingIn = false
      if (authStateReceived && reloadAfterExternalAuth) void reloadAfterExternalAuth(auth.currentUser.uid)
      else enterNativeReload()
      return
    }
    const parsed = parseNativeSignInReply(rawReply)
    if ('error' in parsed) {
      console.error('native sign-in failed:', parsed.error)
      return failWaiting(parsed.error)
    }
    const liveHandler = readNativeAuthHandler(window, fixed)
    if (!liveHandler || liveHandler !== attempt.handler || typeof signInWithCredential !== 'function') {
      console.error('native sign-in failed: capability lost')
      return failWaiting('denied')
    }
    if (hasPendingUnloadWork()) {
      return failWaiting('failed', null, 'Save edits and wait for pending saves, deletes, commands, or pushes before signing in.')
    }
    let cred: unknown
    try { cred = GoogleAuthProvider.credential(parsed.idToken) } catch {
      if (isCurrentWaiting()) { console.error('native sign-in failed: invalid credential'); failWaiting('failed') }
      return
    }
    if (!isCurrentWaiting()) return

    // Phase 2 (submitted): not cancellable; shared resets/markers happen only here, then reconcile Auth.
    attempt.phase = nativeSignInPhase = 'submitted'
    if (reconcileNotificationRelayAccount(localStorage, null)) void clearRelay(() => notificationRelayAccountIs(localStorage, null))
    resetUser()
    clearAllKeyState('sign-in start')
    signInRecovery = true
    let authErr: unknown = null
    let wrotePending = false
    try {
      window.sessionStorage.setItem(SIGNIN_PENDING_KEY, '1') // prevents anonymous user on reload
      document.cookie = '__session=signin_pending;max-age=600;path=/;samesite=lax'
      wrotePending = true
      auth.useDeviceLanguage()
      await signInWithCredential(auth, cred)
    } catch (e) {
      authErr = e
    }
    if (nativeSignIn === attempt) setNativeSignIn(null)
    if (auth.currentUser) return enterNativeReload()
    const code = safeAuthErrorCode(authErr)
    console.error('native sign-in failed:', code ?? 'unknown')
    signingIn = false
    if (wrotePending) clearPendingSignInMarkers()
    if (nativeDeferredRestoreStamp) return enterNativeReload(true)
    showSignInFailureModal(code, { offerPopupEscape: false, message: nativeSignInFailureMessage('auth'), background: 'cancel' })
  }

  async function signIn() {
    // signing in from someone else's shared page happens in a NEW TAB on the account domain (see SHARED_HOST)
    if (fixed && sharer && sharer != user?.uid) {
      window.open(`https://${ACCOUNT_HOST}/`, '_blank', 'noopener,noreferrer')
      return
    }
    if (useNativeShellUi && (signingIn || signingOut || signedOut || reloading || nativeSignIn || nativeNeedsReload)) {
      console.warn('attempted to sign in while transition already in progress; ignoring')
      return
    }
    if (getAuth(firebase).currentUser) {
      console.warn('attempted to sign in while already signed in; ignoring')
      return
    }
    if (hasPendingUnloadWork()) {
      _modal_alert('Save edits and wait for pending saves, deletes, commands, or pushes before signing in.')
      return
    }
    const nativeHandler = isClient ? readNativeAuthHandler(window, fixed) : null
    if (nativePageHidden && (nativeHandler || nativeAttemptStarted)) {
      console.warn('attempted native sign-in while page hidden; ignoring')
      return
    }
    if (!nativeHandler && nativeAttemptStarted) {
      return void showSignInFailureModal(null, { offerPopupEscape: false, message: nativeSignInFailureMessage('unavailable'), background: 'cancel' })
    }
    if (nativeHandler) return await runNativeSignIn(nativeHandler)
    signingIn = signInRecovery = true
    setTimeout(() => (document.activeElement as HTMLElement)?.blur?.())
    if (reconcileNotificationRelayAccount(localStorage, null)) void clearRelay(() => notificationRelayAccountIs(localStorage, null))
    resetUser()
    clearAllKeyState('sign-in start')
    const useRedirect = signInConfig.trial === 'redirect'
    try {
      window.sessionStorage.setItem(SIGNIN_PENDING_KEY, useRedirect ? 'redirect' : '1') // prevents anonymous user on reload
      document.cookie = '__session=signin_pending;max-age=600;path=/;samesite=lax'
      const provider = new GoogleAuthProvider()
      const auth = getAuth(firebase)
      auth.useDeviceLanguage()
      if (useRedirect) return await signInWithRedirect(auth, provider)
      await signInWithPopup(auth, provider)
      reloadPage(() => { signingIn = false; signInRecovery = true })
    } catch (e) {
      const code = safeAuthErrorCode(e)
      console.error('sign-in failed:', code ?? 'unknown')
      signingIn = false
      try { window.sessionStorage.removeItem(SIGNIN_PENDING_KEY) } catch {}
      clearSessionMarker()
      showSignInFailureModal(code, {
        offerPopupEscape: !!signInConfig.trial,
        popupBlocked: !useRedirect && code === 'auth/popup-blocked',
        reloadOnRetry: code === 'auth/unauthorized-domain' || code === 'auth/network-request-failed',
        background: 'cancel',
      })
    }
  }


  function isAdmin() {
    return user?.uid == PUBLISHER_UID && (location.host == 'mindbox.io' || url_params.user == 'anonymous')
  }

  function useAnonymousAccount() {
    user = {
      photoURL: '/incognito.png',
      displayName: 'Anonymous',
      uid: 'anonymous',
    }
    secret = null // should never be needed under anonymous account
    anonymous = true
    // anonymous account should not have a server cookie (even if admin)
    clearSessionMarker()
  }

  // replace window.{alert,confirm,prompt} to time native dialogs and warn that they may stop working on iOS devices
  // known bug since 2016, see e.g. https://stackoverflow.com/questions/38083702/alert-confirm-and-prompt-not-working-after-using-history-api-on-safari-ios
  if (isClient) {
    const replace_dialog = method => {
      const _dialog = window[method] as any
      window[method] = function (...args) {
        if (ios)
          console.warn(`window.${method} can stop working on iOS devices; consider using _modal_${method} instead`)
        return dialogTimer.time(() => _dialog(...args))
      } as any
    }
    ;['alert', 'confirm', 'prompt'].forEach(replace_dialog)
  }

  let initialization
  if (isClient)
    initialization = new Promise(resolve => {
      resolve_init = resolve // invoked from initialize()

      // set up replay log until .console is set up in onMount
      replay_log = []
      log_levels.forEach(verb => {
        console['_' + verb] = console[verb]
        console[verb] = (...args) => {
          replay_log?.push({ verb, args, stack: evalStack.slice(), uid: user?.uid ?? null })
          return console['_' + verb](...args)
        }
      })

      // install _warn_diagnostic once replay_log and console._warn exist, then drain parser stub once
      // (marker/prefix forgeable; user unresolved, console timestamps drain, no delivery promised)
      const prevWarnDiagnostic = Object.getOwnPropertyDescriptor(window, '_warn_diagnostic')?.value
      Object.defineProperty(window, '_warn_diagnostic', {
        value: (line: unknown) => { if (typeof line == 'string' && line) warnDiagnostic(line) },
        writable: false,
        configurable: false,
        enumerable: false,
      })
      try {
        if (nativeShellAtLoad && document.documentElement?.hasAttribute('data-mindpage-edges') && typeof prevWarnDiagnostic == 'function' && typeof prevWarnDiagnostic.take == 'function') {
          const batch = prevWarnDiagnostic.take()
          if (Array.isArray(batch))
            for (let i = 0, n = Math.min(batch.length, 4); i < n; i++) {
              const line = batch[i]
              if (typeof line == 'string' && line.length <= 200 && /^wkstop1 +[\x21-\x7e][\x20-\x7e]*$/.test(line)) warnDiagnostic(line)
            }
        }
      } catch {}

      if (server_warning) console.warn(server_warning)
      if (priorFaults) console.warn(priorFaults)
      if (server_error) {
        console.error(server_error)
        alert(server_error) // modal not available (undefined) at this point
        return // stop loading on server errors
      }

      // if sharer is known (on shared page, via shared=... param), fetch name immediately
      if (sharer)
        fetch('/user/' + sharer)
          .then(r => (r.ok ? r.text() : '')) // empty if missing or on error (logged on server)
          .then(name => {
            sharer_name = name
            sharer_short_name = sharer_name?.match(/\S+/)?.pop() // undefined if no name (no subtitle)
          })

      // capture and consume the tab's pending sign-in marker independently of localStorage cache
      let pendingMarker: string | null = null
      try {
        pendingMarker = window.sessionStorage.getItem(SIGNIN_PENDING_KEY)
        if (pendingMarker !== null) window.sessionStorage.removeItem(SIGNIN_PENDING_KEY)
      } catch {}
      let startupCachedRaw: string | null = null
      try { startupCachedRaw = localStorage.getItem('mindpage_user') } catch {}
      const startupAuth = resolveStartupAuthState(startupCachedRaw, pendingMarker)
      signInRecovery = startupAuth.pendingSignIn
      if (startupAuth.pendingSignIn) {
        init_log('resuming signin ...')
        user = secret = null // user is to be determined at onAuthStateChanged
      } else if (!user && startupAuth.cachedUser) {
        user = startupAuth.cachedUser
        // the cached identity is UNCONFIRMED until firebase auth answers: key material restored
        // against it must be re-checked then (see the auth-confirm mismatch clearing below)
        secret = localStorage.getItem('mindpage_secret') // may be null if user was acting as anonymous
        init_log(`restored user ${user.email}`)
      } else {
        useAnonymousAccount()
      }
      admin = isAdmin()
      if (admin) useAnonymousAccount() // become anonymous for item checks below
      anonymous = user?.uid == 'anonymous'
      readonly = (anonymous && !admin) || (fixed && sharer != user?.uid)

      console.debug(`[${window['_client_start_time']}ms] loaded client`)

      // start listening for auth changes & initialize firebase on first callback
      // NOTE: we expect a callback in all cases (e.g. even when user is signed out or anonymous)
      //       we use any additional callbacks to trigger an automatic reload ...
      let welcome = null
      let welcomePending = false
      const showAnonymousWelcome = () =>
        modal.show({
          content:
            '**Welcome to MindPage!** This is an _anonymous demo account_. Your edits will be discarded when you close or reload this page, and are _never sent or stored anywhere_.' +
            (signInTrialLabel ? `\n\n_${signInTrialLabel}._` : ''),
          confirm: 'Stay Anonymous',
          ...(signInTrialLabel || useNativeShellUi ? { extra: 'Sign In', onExtra: () => signIn() } : { cancel: 'Sign In', onCancel: () => signIn() }),
          background: 'confirm',
        })
      authStateReceived = false
      confirmedUid = null
      let externalWorkAtRisk = false
      const hasDepartureWork = () => !!editorText.trim() || hasPendingUnloadWork()
      reloadAfterExternalAuth = null
      onAuthStateChanged(
        getAuth(firebase),
        authUser => {
          init_log('user:', authUser?.email || 'anonymous')

          // While waiting on the native shell bridge (before Phase 2 submission),
          // an auth change is external: invalidate locally first and send cancel before early return.
          if (nativeSignIn?.phase === 'waiting' && (authStateReceived || !!authUser)) {
            cancelWaitingNativeSignIn()
          }

          // the branch decision is extracted and table-tested (see authStateAction in
          // src/session.ts); this callback owns every effect
          const action = authStateAction({
            signingIn: signingIn || nativeNeedsReload,
            signingOut: signingOut || (useNativeShellUi && signedOut),
            authStateReceived,
            hasUser: !!authUser,
            anonymous: startupAuth.expectsAnonymous,
          })
          if (action == 'ignore_transition') return // a sign-in/out flow in this tab ends in a reload
          if (action == 'reload') {
            // auth state modified after this page initialized, e.g. sign-in/out on another tab.
            // key state is FENCED before the reload (review 85 §2.5): a pending prompt or
            // derivation must not publish into the dying page — while the persisted stores are
            // left to the flow that changed the auth state (sign-out and sign-in clear them
            // themselves; a same-account token sign-in legitimately keeps them). Permanently marks
            // the document left (withdrawing relay marks) before navigation when the new account
            // differs from the one this document was confirmed for, updates the shared record
            // first, asks for a relay clear only if the previous shared record disagreed with the
            // newly confirmed uid, and releases any cleanup guard before requesting navigation so
            // a canceled reload leaves later auth transitions active.
            scrollerRemembered = false
            console.warn('auth state modified, reloading ...')
            wakeTrial?.cancel()
            pushController.invalidateWork()
            externalWorkAtRisk = externalWorkAtRisk || hasDepartureWork()
            void reloadAfterExternalAuth?.(authUser?.uid ?? null)
            return
          }
          authStateReceived = true
          // reconcile the origin-shared notification account record against the confirmed Firebase
          // uid (never the acting `anonymous` user in admin mode) before any redirect or reset
          confirmedUid = authUser?.uid ?? null
          if (confirmedUid !== PUBLISHER_UID) {
            wakeTrial?.clear()
            shiftHost?.active?.onAccountChange()
          }
          pushController.onFirstAuthResolved(confirmedUid)
          reloadAfterExternalAuth = createExternalAuthReloader({
            storage: localStorage,
            win: window as unknown as RelayWindowLike,
            documentUid: confirmedUid,
            invalidateKeys: () => invalidateKeyState('external auth transition'),
            onAccountLeft: () => {
              clearDeleteHolds()
              wakeTrial?.clear()
              if (confirmedUid === PUBLISHER_UID) pushController.onAccountDeparture()
              const leavePublisher = !ownCaretLeft && confirmedUid === PUBLISHER_UID
              ownCaretLeft = true
              setOwnCaret('off')
              if (leavePublisher) removeOwnCaret()
              lastChangeController.leaveAccount()
              shiftHost?.active?.onAccountChange()
              syncSign.onAccountChange()
              if (confirmedUid) stopIngress('account left')
            },
            clearRelay,
            reload: () => {
              const atRisk = externalWorkAtRisk || hasDepartureWork()
              externalWorkAtRisk = false
              if (confirmedUid && (window as unknown as RelayWindowLike)._notification_account_left && (atRisk || recoveryPrompt))
                return void promptExpiredSessionRecovery()
              reloadPage(undefined, true)
            },
          })
          const clearedRelay = reconcileNotificationRelayAccount(localStorage, confirmedUid)
            ? clearRelay(() => notificationRelayAccountIs(localStorage, confirmedUid))
            : null

          // SHARED-PAGE ORIGIN RULES. these run as soon as the auth state is known and before
          // anything else acts on the page — initialize() is NOT reached on every shared page,
          // so it is the wrong place for them.
          // 1. someone else's shared page belongs on the isolated origin: a shared page runs its
          //    OWNER's code, and no in-origin measure can contain that (any same-origin realm
          //    recreates the firebase facade), while auth persistence, the session cookie and
          //    localStorage (secret included) are per-ORIGIN. moving the page removes the risk
          //    instead of asking the visitor to weigh it
          const shared_redirect = sharedOriginRedirect({
            // location.hostname, NOT the canonicalized `hostname`: canonicalizeHost maps
            // localhost.dev to 'localhost', so passing it would hide the fact that we are ALREADY
            // on the local isolated origin and redirect us to it again, forever
            host: location.hostname,
            shared: url_params?.shared,
            uid: authUser?.uid,
            protocol: location.protocol, // preserved for the LOCAL isolated origin
            port: location.port,
            path: location.pathname,
            search: location.search,
            hash: location.hash,
          })
          if (shared_redirect) {
            if (clearedRelay) return void clearedRelay.finally(() => location.replace(shared_redirect))
            return void location.replace(shared_redirect)
          }
          // 2. a session on THIS origin while viewing someone else's shared page should not
          //    exist (the isolated origin offers no sign-in and is not an authorized auth
          //    domain). if it does — there, or on localhost where there is no second origin —
          //    ask before signing out (offering Open My Notebook as the safe escape) rather
          //    than opening the foreign page with a session here
          if (fixed && sharer && authUser?.uid && authUser.uid != sharer) {
            console.warn(`a shared page owned by ${sharer} must not open with a session here; asking before sign-out`)
            void (async () => {
              if (await askDiscardOnSignOut('Open My Notebook')) signOut()
              else location.assign('/')
            })()
            return
          }

          const restartInBody = () => {
            scrollerRemembered = false
            console.warn('confirmed account is not the scroller owner: restarting in Body mode')
            const run = createBodyRestarter(
              onFail => reloadPage(onFail, true),
              retry => _modal('MindPage must reload in Body mode for this account.', { confirm: 'Reload', background: 'confirm', onConfirm: retry })
            )
            if (clearedRelay) void clearedRelay.finally(run)
            else run()
          }
          if (action == 'signin_failed') {
            // Clear key material, stale cached user (if unchanged since startup), tab marker and
            // SSR cookie BEFORE awaiting diagnostics; keep signInRecovery active while user is null.
            admin = signedin = anonymous = false
            readonly = signInRecovery = true
            clearAllKeyState('sign-in failed')
            let currentCachedRaw: string | null = null
            try { currentCachedRaw = localStorage.getItem('mindpage_user') } catch {}
            resetUser(startupAuth.cachedUser !== null && currentCachedRaw === startupCachedRaw)
            const showFailed = (code: string | null) =>
              showSignInFailureModal(code, { offerPopupEscape: !useNativeShellUi && (startupAuth.pendingRedirect || !!signInConfig.trial) })
            if (!useNativeShellUi && startupAuth.pendingRedirect) {
              void getRedirectResult(getAuth(firebase)).then(
                () => showFailed(null),
                e => {
                  const code = safeAuthErrorCode(e)
                  console.error('sign-in return failed:', code ?? 'unknown')
                  showFailed(code)
                }
              )
            } else showFailed(null)
            return
          }
          if (action == 'apply_user') {
            // PRINCIPAL-MISMATCH CLEARING (design guarantee 2): a cached uid A followed by a
            // confirmed firebase uid B must not retain A's key material — resetUser deliberately
            // preserves the in-memory secret, so the check lives here, at the ONE place the
            // confirmed principal replaces the cached one
            const cachedUid = (typeof startupAuth.cachedUser?.uid === 'string' && startupAuth.cachedUser.uid) || user?.uid
            if (cachedUid && authUser?.uid && cachedUid != authUser.uid) {
              console.warn('cached identity does not match the signed-in account: clearing key material')
              clearAllKeyState('principal mismatch')
            }
            resetUser() // clean up first
            user = authUser
            const userInfoString = JSON.stringify(user) // uses custom user.toJSON (but does not assume it)
            localStorage.setItem('mindpage_user', userInfoString)
            if (shouldRestartBodyForConfirmedUser(pageScrollMode, authUser?.uid)) return void restartInBody()
            anonymous = false // just in case (should already be false)
            // NOTE: we now allow readonly signin for 'fixed' mode
            signedin = true
            instance.user = user.uid
            // set sharer to self if not already set via shared=... param
            if (!sharer) {
              sharer = user.uid
              sharer_name = user.mindpageDisplayName || user.displayName
              sharer_short_name = sharer_name?.match(/\S+/)?.pop() // undefined if no name (no subtitle)
            }
            readonly = (anonymous && !admin) || (fixed && sharer != user?.uid)

            // update user info (email, name, etc) in users collection
            const userInfo = Object.assign(JSON.parse(userInfoString), { lastUpdateAt: Date.now() })
            const profileUid = user.uid
            // MERGE, not replace: a bare set() replaces the whole document, which would erase the
            // kdf salt/version metadata stage 2 stores here — losing the salt makes every v1
            // ciphertext permanently undecryptable (review 79/83; rules-pinned in rules.spec.ts)
            const writeUserInfo = () =>
              setDoc(doc(getFirestore(firebase), 'users', profileUid), userInfo, { merge: true }).catch(console.error)

            // NOTE: olcans@gmail.com signed in as "admin" will ACT as anonymous account
            //       (this is the only case where user != getAuth(firebase).currentUser)
            admin = isAdmin()
            if (admin) {
              useAnonymousAccount()
            } else {
              // tell the server this load is signed in, so it skips the anonymous server render
              // (see pageContent). that is ALL the server does with it — it never verifies or
              // uses the value — so the cookie carries a flag, not a credential. it used to hold
              // the full firebase ID token for 7 days in a javascript-readable cookie, refreshed
              // daily, purely to be tested for non-emptiness. `__session` is the only cookie
              // firebase hosting forwards (see https://stackoverflow.com/a/44935288), so the
              // name stays even though the value no longer means anything
              setSessionMarker()
            }
            if (canUseOwnCaret()) {
              const saved = readOwnCaret()
              if (saved) setOwnCaret(saved)
            }
            if (scrollerBodyReason) {
              const line = !admin && !anonymous && !fixed && user?.uid === PUBLISHER_UID ? scrollerBodyDiagnosticLine(scrollerBodyReason) : null
              scrollerBodyReason = null
              if (line) warnDiagnostic(line)
            }

            // READER-PHASE ACQUISITION TRIGGER (review 85 §2.1): the one-time per-device upgrade
            // must not wait for a v1 ciphertext that stage 2 never writes — start the session
            // acquisition as soon as the confirmed principal and effective mode are known. NOT
            // awaited (v0/offline initialization must not block on it); ineligible modes return
            // not-ready synchronously inside; readiness is observable via __kdfReady for the
            // rollout checklist
            if (!admin && kdfEnabled())
              kdfSession.acquire().then(
                outcome => {
                  try {
                    mapKdfOutcome(outcome) // review 88 §2.5: a cancelled required prompt signs out
                  } catch (e) {
                    // cancellation/supersession need nothing more (the mapper signed out or the
                    // state moved on) — but a TERMINAL key-state error must be REPORTED, not
                    // swallowed (review 91 §3): the owner is looking at a device whose keys
                    // disagree, and silence would read as a healthy not-ready
                    const message = e instanceof Error ? e.message : String(e)
                    if (message.startsWith('encryption key state')) {
                      console.error('kdf reader acquisition:', message)
                      _modal_alert(message)
                    }
                    return
                  }
                  if (outcome.kind != 'ready') console.warn('kdf reader acquisition:', outcome.reason)
                },
                e => console.error('kdf reader acquisition failed:', e)
              )

            // sequence the user-info merge behind KDF profile resolution/provisioning so this tab's
            // own `setDoc(users/{uid})` does not race `provisionKdfProfile` on the same document;
            // offline loads resolve `profilePending` to null and still queue `writeUserInfo`
            const pendingProfile = !admin && kdfEnabled() ? kdfSession.profilePending() : null
            if (pendingProfile) {
              const profileGeneration = kdfSession.generation()
              const flushUserInfo = () => {
                if (user?.uid === profileUid && kdfSession.generation() === profileGeneration) void writeUserInfo()
              }
              void pendingProfile.then(flushUserInfo, flushUserInfo)
            } else {
              void writeUserInfo()
            }
          }

          // note we initialize firebase even in anonymous mode, because (1) we can fallback to initial snapshot if items are not preloaded, and (2) we allow one-way sync of anonymous items from admin account
          if (shouldRestartBodyForConfirmedUser(pageScrollMode, confirmedUid)) return void restartInBody()
          if (action == 'anonymous' && readonly && !fixed && !location.hash) {
            if (modal) welcome = showAnonymousWelcome()
            else welcomePending = true
          }
          signInRecovery = false
          if (action == 'apply_user' && !admin && confirmedUid === PUBLISHER_UID) {
            wakeTrial?.setEnabled(true)
            void pushController.pull()
            void pushController.pullTap()
          }
          initFirebaseRealtime()
        },
        e => {
          // a terminal auth-listener error leaves initialization unresolved (no auth state will
          // ever arrive): surface it with an escape instead of hanging behind the overlay
          console.error(e)
          _modal(`MindPage could not determine your sign-in state.`, {
            confirm: 'Reload',
            background: 'confirm',
            onConfirm: () => reloadPage(),
          })
        }
      )

      // periodic macro expansion task ...
      const macroExpansionIdleTime = 250 // minimum idle time between scans/expansions
      const macroExpansionQuantum = 25 // time for macros in single quantum (before going idle)
      const slowMacroWarningThreshold = 250 // warn about macros taking longer than this
      let firstPassExpansionDone = false
      function expandMacros() {
        if (
          !initialized || // not initialized yet
          Date.now() - focus_time < 1000 || // interacted too recently
          Date.now() - lastScrollTime < 250 // scrolled too recently (even w/o triggering focus)
        )
          return setTimeout(expandMacros, macroExpansionIdleTime)
        const start = Date.now()
        let expansions = 0
        let errors = 0
        let index = 0
        for (const item of items) {
          index = item.index
          if (item.expanded?.error) continue // had errors in last expansion, need manual re-eval (render or read)

          // init or reset macro expansion state via item.read w/ eval_macros:true
          // note the reset conditions here (deephash, version, etc) should match those in toHTML in Item.svelte
          if (!item.expanded || item.expanded.deephash != item.deephash || item.expanded.version != item.version) {
            if (Date.now() - start > macroExpansionQuantum) break // out of time for another expansion
            try {
              const macro_start = Date.now()
              _item(item.id).read('', { eval_macros: true }) // sets item.expanded directly
              const macro_time = Date.now() - macro_start
              if (macro_time > slowMacroWarningThreshold)
                console.warn(`slow macros (${macro_time}ms) in item ${item.name}`)
            } catch (e) {} // errors already logged
            expansions++
          }
        }
        // if (expansions) {
        //   ;(firstPassExpansionDone ? console.debug : init_log)(
        //     `expanded macros in ${index + 1}/${items.length} items ` + `(+${expansions} in ${Date.now() - start}ms)`
        //   )
        // }
        const done = index == items.length - 1
        if (done && !firstPassExpansionDone) {
          firstPassExpansionDone = true
          init_log(`expanded macros in ${items.length} items`)
        }
        // indicate progress on .counts div in header, written where it changed (this pass comes
        // again four times a second for as long as the page is open, and after its first round
        // it wrote the same two styles each time)
        const countsdiv = document.querySelector('.header .counts') as (HTMLDivElement & { _progress?: string }) | null
        const progress = done ? 'done' : Math.round(((index + 1) / items.length) * 100) + '%'
        if (countsdiv && countsdiv._progress !== progress) {
          countsdiv._progress = progress
          countsdiv.style.background = done ? '#000' : `linear-gradient(90deg, #333 ${progress}, #111 ${progress})`
          countsdiv.style.opacity = done ? '1' : '.75'
        }
        setTimeout(expandMacros, macroExpansionIdleTime)
      }

      // visual viewport resize/scroll handlers ...
      let lastWindowHeight = 0
      let lastFocusElem = null // element that had focus on last recorded width/height
      function checkLayout() {
        // set loader spinner size dynamically (since spinners otherwise require fixed pixel sizing)
        // spinnerSize = Math.max(60, Math.min(innerWidth, innerHeight) * 0.2)

        // on android, if window height grows enough, assume keyboard is closed and blur active element
        // (otherwise e.g. tapping of tags with editor focused will scroll back up)
        if (android && outerHeight > lastWindowHeight + 200) (document.activeElement as HTMLElement).blur()

        if (Date.now() - lastScrollTime < 250) return // during scroll
        if (Date.now() - lastResizeTime < 250) return // during resize

        const isSameNode = (e1, e2) => e1 == e2 || (e1 && e2 && e1.isSameNode(e2))

        // update vertical padding, but only if we are consistently _unfocused_ (to avoid shifting during/after focus)
        // we also skip if page is being zoomed (scale != 1) to keep zooming as smooth as possible
        if (
          (!document.activeElement || isSameNode(document.activeElement, document.body)) &&
          isSameNode(document.activeElement, lastFocusElem) &&
          visualViewport.scale == 1
        )
          updateVerticalPadding()

        const documentWidth = getDocumentWidth()
        const nextZoom = zoom?.text ?? ''
        if (
          documentWidth != lastDocumentWidth ||
          (itemsdiv && (nextZoom != lastAppliedZoom || ((nextZoom || hasStartupZoom) && itemsdiv != lastZoomElem))) ||
          // ignore height change if active element also changed
          // (to avoid responding to temporary virtual keyboards)
          (outerHeight != lastWindowHeight && isSameNode(document.activeElement, lastFocusElem))
        ) {
          updateItemLayout()
          // resize of all elements w/ _resize attribute (and property)
          document.querySelectorAll('[_resize]').forEach(elem => elem['_resize']())
        }

        // NO stamp here: the memo belongs to updateItemLayout (see above). stamping an observed
        // width without laying out at it is exactly what lost the excursion
        lastWindowHeight = outerHeight
        lastFocusElem = document.activeElement

        // update time strings every 10 seconds
        // NOTE: we do NOT update time string visibility/grouping here, and there can be differences (from layout strings) in both directions (time string hidden while distinct from previous item, or time string shown while identical to previous item) but arguably we may not want to show/hide time strings (and shift items) outside of an actual layout, and time strings should be interpreted as rough (but correct) markers along the timeline, with items grouped between them in correct order and with increments within the same order of unit (m,h,d) implied by last shown time string
        if (Date.now() - lastLayoutTime > 10000) {
          lastLayoutTime = Date.now()
          items.forEach((item, index) => {
            if (!item.timeString) return
            item.timeString = itemTimeString(item.time)
          })
          items = items // trigger svelte render
        }

        // on ios, fix textarea/editor height if inconsistent with backdrop height
        // was first observed on iOS 15 when switching back to split windows
        // logic is same as in updateTextDivs() in Editor.svelte
        if (ios) {
          document.querySelectorAll('.editor').forEach((editor: HTMLElement) => {
            const textarea = editor.querySelector('textarea')
            const backdrop = editor.querySelector('.backdrop')
            if (editor.style.height != backdrop.scrollHeight + 'px')
              // inconsistent
              textarea.style.height = editor.style.height = backdrop.scrollHeight + 'px'
          })
        }
      }

      scrollEventTarget.addEventListener('scroll', onScroll)
      visualViewport.addEventListener('resize', onResize)
      if (translucent) cutHeaderButtons() // a page already at rest gets no scroll event

      let firstSnapshot = true
      function initFirebaseRealtime() {
        if (!user) return // need user.uid

        // listen for instances if user is not anonymous
        if (!anonymous) {
          if (!serverCheck && onSnapshotsInSync) {
            const db = getFirestore(firebase)
            serverCheck = createServerCheck({
              canAsk: () => !anonymous && !!instanceId && !ingressStopped && !window['_disable_sync'],
              peers: () => queryPeerLocks(),
              now: () => Date.now(),
              // unwrapped: a server check must not inflate serverOpsInFlight or hold wakeNudge restarts;
              // doc(collection(db, 'items')) allocates a fresh random id per call without writing
              ask: () => rawGetDocFromServer(doc(collection(db, 'items'))),
              onSnapshotsInSync: cb => (syncInSyncUnsub = onSnapshotsInSync(db, () => { try { cb() } finally { syncSign.onSnapshotsInSync() } })),
            })
          }
          onSnapshot(
            query(
              collection(getFirestore(firebase), 'instances'),
              where('user', '==', user.uid), // instances for user only
              where('update_time', '>', Date.now() - 2 * 60 * 1000), // live only (as of init)
              orderBy('update_time', 'desc') // required by index
            ),
            snapshot => {
              if (instancesStopped) return
              // note we always use the full snapshot, including local changes not yet synced to firebase
              instances = Array.from(snapshot.docs, (doc: any) => doc.data())
              instances = instances.filter(i => i.update_time > Date.now() - 2 * 60 * 1000) // filter dead since init
              instances = instances.sort((a, b) => b.focus_time - a.focus_time) // sort by decreasing focus time
              primary = instances[0]?.init_time == initTime
              // console.debug(
              //   'updated instances',
              //   instances.map(i => i.server_domain)
              // )
            },
            error => {
              console.error(error)
              instancesStopped = true
              primary = false
              if (isFirestoreShutdown(error)) onFirestoreShutdown() // e.g. cache cleared in another tab
              else if (error?.code != 'permission-denied') onListenerError()
            }
          )
        }

        // determine query for shared items
        // note this fixed mode is different from server-side fixed mode, which shortcuts firebase sync above
        let items_query = query(
          collection(getFirestore(firebase), 'items'),
          where('user', '==', user.uid),
          orderBy('time', 'desc')
        )
        if (url_params.shared?.match(/^[\w-]+$/)) {
          const key = url_params.shared
          items_query = query(
            collection(getFirestore(firebase), 'items'),
            where('user', '==', user.uid),
            where('attr.shared.keys', 'array-contains', key)
          )
        } else if (url_params.shared?.match(/^\w+\/[\w-]+$/)) {
          const [owner, key] = url_params.shared.split('/')
          items_query = query(
            collection(getFirestore(firebase), 'items'),
            where('user', '==', owner),
            where('attr.shared.keys', 'array-contains', key)
          )
        } else if (url_params.shared) {
          _modal(`No items found on shared page \`${url_params.shared}\`.`)
          return
        }

        // a pending-write change carries a local mutation the server has not acknowledged yet. it
        // can come from THIS tab — already applied locally, and re-applying it can clobber state
        // that is still in flight — or, under the multi-tab persistence manager (see
        // client-globals.ts), from ANOTHER tab sharing the cache. the latter MUST be applied:
        // the acknowledging snapshot that follows carries no doc changes (metadata only) and
        // would drop the change for good, which is why cross-tab updates only landed sometimes
        function isOwnPendingChange(change, doc, savedItem) {
          if (savedItem.hidden) {
            // a hidden change is NEVER classified as our own echo, so this predicate never skips
            // one: the delivery goes to the hidden path, which decides what to do with it. the
            // previous skip predicate could not see server-confirmed changes at all (it was
            // consulted only for pending writes) and matched by NAME, so it also hid genuinely
            // different documents
            return false
          }
          const matchesWrite = w => w.time == savedItem.time && w.text == savedItem.text && _.isEqual(w.attr, savedItem.attr)
          const index = indexFromId.get(tempIdFromSavedId.get(doc.id) ?? doc.id)
          if (change.type == 'removed') return index === undefined // already removed locally
          if (change.type == 'added') {
            const local = index === undefined ? null : items[index]
            return isOwnPendingAdded({
              fixed,
              hasTempId: tempIdFromSavedId.has(doc.id),
              present: index !== undefined,
              retainedRemoval: !!(fixedRemovalHolds.has(doc.id) || deferredRemoteChanges.has(doc.id)),
              matchesUnacked: !!local?.unackedWrites?.some(matchesWrite),
              matchesSaved:
                !!local &&
                local.savedText == savedItem.text &&
                local.savedTime == savedItem.time &&
                _.isEqual(local.savedAttr, savedItem.attr),
            })
          }
          if (index === undefined) return false // not present here: another tab has it
          const item = items[index]
          // our own unacknowledged writes echo back with exactly the payload written; anything
          // else is another tab's change and must be applied. matching savingText instead would
          // misclassify during write bursts: it is overwritten at enqueue by a NEWER save while
          // an older write is still in flight, and applying that stale echo would roll the item
          // back — and the queued save, reading the rolled-back text, would then persist it
          if (item.unackedWrites?.some(matchesWrite)) return true
          // a settled write leaves its payload as the saved state; an echo matching it is ours
          return (
            item.savedText == savedItem.text &&
            item.savedTime == savedItem.time &&
            _.isEqual(item.savedAttr, savedItem.attr)
          )
        }

        // applies one remote change from a snapshot; called with the decrypted item, sequentially
        // per change (see the serialized snapshot handler below); also invoked by
        // replayDeferredRemoteChange once a local write settles (hence the component-scope ref)
        // applies a live delivery and, ONLY on success, supersedes any deferral for that document
        // (see supersedingApplier in src/reconcile.ts, where the ordering is pinned)
        const applyRemoteChangeAndSupersede = supersedingApplier(
          (change, doc, savedItem, releaseSeq?: number) => applyRemoteChange(change, doc, savedItem, releaseSeq),
          deferredRemoteChanges
        )

        // THE ONE visible-side removal for a visible-to-hidden transition, extracted so the
        // SAME operation runs inside the live delivery's owned application AND inside
        // confirmation's registerTargetRow (see the ingress coordinator design): keeping it at
        // the call site would leave the destructive half of the transition outside the delivery
        // slot that owns the outcome, and duplicating it would create two discriminator
        // contracts. synchronous, returns undefined
        // the visible half of a visible-to-hidden transition. it uses the RAW reducer, NOT the
        // superseding wrapper: a pre-existing deferral must survive until the WHOLE transition
        // commits, and the wrapper deletes it as soon as this half succeeds — so a hidden
        // installation that then threw left the delivery blocked with its deferral already gone.
        // the final hidden application performs the one superseding delete
        function removeVisibleForHidden(doc): undefined {
          if (!indexFromId.has(tempIdFromSavedId.get(doc.id) ?? doc.id)) return
          console.warn(`item ${doc.id} became hidden; removing its visible representation`)
          applyRemoteChange({ type: 'removed' }, doc, { hidden: false, text: '' })
          return undefined
        }
        // confirmation's registerTargetRow reaches the SAME operation by id (it has a wrapper, not
        // a document): one discriminator contract, never two
        removeVisibleForHiddenId = id => removeVisibleForHidden({ id })

        function applyRemoteChange(change, doc, savedItem, releaseSeq?: number) {

          // the marker is cleared AFTER this returns, not here: everything below is fallible, and
          // clearing first meant a throwing reducer left reconciliation reporting "retryable" with
          // nothing to retry from. reconciliation clears its OWN generation through settle; a live
          // delivery supersedes a deferral only once it has actually applied (see the wrapper below)
                  // a hidden record is bookkeeping (an item's own store save, the bridge's status
                  // every 10 to 60 seconds, a command document, the focus record); none of them means
                  // that the user changed something elsewhere; a change of a visible item does
                  if (!savedItem.hidden) sessionTime = Date.now() + 1000 /* margin for small time differences */
                  onFocus() // focused = document.hasFocus()

                  // console.debug("detected remote change:", change.type, doc.id);
                  // A retained fixed-page row rejoining the query arrives as a fresh `added`:
                  // update the existing row in place rather than prepending a duplicate ID.
                  const effectiveType =
                    fixed &&
                    change.type === 'added' &&
                    !savedItem.hidden &&
                    indexFromId.has(tempIdFromSavedId.get(doc.id) ?? doc.id)
                      ? 'modified'
                      : change.type
                  if (effectiveType === 'added') {
                    if (savedItem.hidden) {
                      const wrapper = parseHiddenWrapper(doc.id, savedItem.text)
                      if (!wrapper) return // quarantined
                      // older or equal revision: a redelivery, or the echo of our own write —
                      // never allowed to overwrite what we hold (this single rule replaces the
                      // whole own-write provenance system)
                      const { warning, applied } = applyRemoteAdded(hiddenIndex(), wrapper)
                      if (warning) console.warn(warning)
                      // an IGNORED delivery (a quarantined duplicate) must not drive downstream
                      // effects either — those reach checkFocus and the owner's store
                      if (applied) hiddenItemChangedRemotely(wrapper.name, change.type)
                      releaseFixedRemovalHold(doc.id, releaseSeq)
                      return
                    }
                    // NOTE: remote add is similar to onEditorDone without js, saving, etc
                    let item = initItemState({}, 0, {
                      ...savedItem,
                      id: doc.id,
                      savedId: doc.id,
                      savedTime: savedItem.time,
                      savedAttr: _.cloneDeep(savedItem.attr),
                      savedText: savedItem.text,
                    })
                    // update mutable ux properties from item.attr
                    item.editable = (item.attr?.editable ?? true) || fixed
                    item.pushable = false // transient (see set pushable)
                    item.shared = _.cloneDeep(item.attr?.shared) ?? null
                    items = [item, ...items]
                    // update indices as needed by itemTextChanged
                    items.forEach((item, index) => indexFromId.set(item.id, (item.index = index)))
                    itemTextChanged(
                      0,
                      item.text,
                      true /* update_deps */,
                      false /* run_deps */,
                      false /* keep_time */,
                      true /* remote */
                    )
                    // console.debug('adding item', item.name)
                    lastEditorChangeTime = 0 // disable debounce even if editor focused
                    // hideIndex++; // show one more item (skip this for remote add)
                    onEditorChange(editorText) // integrate new item at index 0
                    if (deletedSavedIds.size > 0) deletedSavedIds.delete(doc.id)
                    requestHiddenCleanup() // an arriving owner can un-orphan a retained store
                    releaseFixedRemovalHold(doc.id, releaseSeq)
                  } else if (effectiveType == 'removed') {
                    if (savedItem.hidden) {
                      // NOTE: a miss is fine: hasPendingWrites can be false for local deletes,
                      // see https://stackoverflow.com/q/54884508
                      const { removed } = removeHidden(hiddenIndex(), doc.id)
                      if (removed) hiddenItemChangedRemotely(removed.name, change.type)
                      releaseFixedRemovalHold(doc.id, releaseSeq)
                      return
                    }
                    // NOTE: remote remove is similar to deleteItem
                    // NOTE: document may be under temporary id if it was added locally
                    noteDeletedSavedId(doc.id)
                    let index = indexFromId.get(tempIdFromSavedId.get(doc.id) ?? doc.id)
                    if (index === undefined) {
                      releaseFixedRemovalHold(doc.id, releaseSeq)
                      return // nothing to remove
                    }
                    let item = items[index]
                    // console.debug('removing item', item.name)
                    item.expanded = null // no expansion for a deleted item (see deleteItem)
                    itemTextChanged(
                      index,
                      '',
                      true /* update_deps */,
                      false /* run_deps */,
                      false /* keep_time */,
                      true /* remote */
                    )
                    // ACCEPTED LIMITATION (round 35): a throw BELOW this splice leaves no current
                    // row, so reconciliation's scheduler has nothing to retry from and the marker
                    // strands — the remaining downstream effects complete only on reload. the
                    // fallible item-code hook (itemTextChanged) deliberately runs ABOVE the splice,
                    // so what follows is index bookkeeping that does not run user code
                    items.splice(index, 1)
                    releaseFixedRemovalHold(doc.id, releaseSeq)
                    if (index < hideIndex) hideIndex-- // back up hide index
                    // update indices as needed by onEditorChange
                    indexFromId = new Map<string, number>()
                    items.forEach((item, index) => indexFromId.set(item.id, (item.index = index)))
                    lastEditorChangeTime = 0 // disable debounce even if editor focused
                    onEditorChange(editorText) // deletion can affect ordering (e.g. due to missingTags)
                    deletedItems.unshift({
                      time: item.savedTime,
                      attr: _.cloneDeep(item.savedAttr),
                      text: item.savedText,
                    }) // for /undelete
                    if (item.savedId) storePublisher.forgetOwner('global_store_' + item.savedId)
                    // this item's global_store (if any) just became an ORPHAN, with no hidden
                    // change to trigger reclassification — mark cleanup owed (see
                    // requestHiddenCleanup); an ADD can likewise un-orphan a retained store
                    if (item.savedId && item.savedId !== doc.id) noteDeletedSavedId(item.savedId)
                    requestHiddenCleanup()
                    if (item.running || item.acting) notifyRunningChange()
                  } else if (effectiveType == 'modified') {
                    if (savedItem.hidden) {
                      const wrapper = parseHiddenWrapper(doc.id, savedItem.text)
                      if (!wrapper) return // quarantined
                      const { warning, applied } = applyRemoteModified(hiddenIndex(), wrapper)
                      if (warning) console.warn(warning)
                      if (applied) hiddenItemChangedRemotely(wrapper.name, change.type) // see above
                      releaseFixedRemovalHold(doc.id, releaseSeq)
                      return
                    }
                    // NOTE: remote modify is similar to item.write without saving
                    // NOTE: document may be under temporary id if it was added locally
                    let index = indexFromId.get(tempIdFromSavedId.get(doc.id) ?? doc.id)
                    if (index === undefined) return // nothing to modify
                    let item = items[index]
                    // decided BEFORE the text is replaced: an attribute-only remote update keeps the
                    // tab's transient mark (its overwrite protection), a remote edit clears it.
                    // for an open editor, the merge base is the last text shared with the server
                    // (`savedText`), not `item.text` (which Run or `_Item.write` can advance locally
                    // without saving, and which a partial apply leaves mutated across a witness retry)
                    const baseText = item.savedText
                    const pushable = pushableAfterRemoteModify(item, savedItem.text)
                    const shiftStamp =
                      savedItem.time !== item.time ? shiftHost?.active?.beforeRemoteStamp(item.id, index) : null
                    item.time = item.savedTime = savedItem.time
                    item.text = item.savedText = savedItem.text
                    // LIVE attr, deliberately (round 36 reversed round 35 here): itemAttrChanged
                    // is genuinely non-throwing per listener now, so an exception that reaches
                    // reconciliation comes from LATER work — and live attr saying "unchanged" then
                    // correctly means the hook phase was already entered. deciding from the
                    // restored witness instead would rerun a SUCCEEDED hook on retry, and user
                    // hooks need not be idempotent
                    const attr_modified = !_.isEqual(item.attr, savedItem.attr)
                    item.attr = savedItem.attr
                    item.savedAttr = _.cloneDeep(savedItem.attr)
                    // update mutable ux properties from item.attr
                    item.editable = (item.attr?.editable ?? true) || fixed
                    item.pushable = pushable // transient, decided above (see set pushable)
                    item.shared = _.cloneDeep(item.attr?.shared) ?? null
                    delete item.pendingShareRemovals
                    if (item.shared) delete item.shareLostToken
                    invalidateFixedWithdrawal(item)
                    releaseFixedRemovalHold(doc.id, releaseSeq)
                    // if attr is modified, invoke _on_attr_change on item or listeners
                    // note it is important to do this after updating dependent properties like item.shared
                    if (attr_modified) itemAttrChanged(item.id, true /* remote */)
                    itemTextChanged(
                      index,
                      item.text,
                      true /* update_deps */,
                      false /* run_deps */,
                      true /* keep_time */,
                      true /* remote */
                    )
                    // if editing, keep/merge unsaved typing instead of replacing the editor
                    if (item.editing) applyRemoteToOpenEditor(item, baseText)

                    lastEditorChangeTime = 0 // disable debounce even if editor focused
                    onEditorChange(editorText) // item time/text has changed
                    if (shiftStamp) shiftHost?.active?.afterRemoteStamp(shiftStamp)
                    // reset preview hash to prevent warning when previews are synced across tabs
                    delete item.local_store?._preview_hash
                  }
        }

        // THE STARTUP PREFETCH, settled BEFORE the listener installs.
        //
        // on a fixed page the shared-items query cannot include the account's hidden items (their
        // names are inside the ciphertext, but 'hidden' is a plain field): without them item state
        // (e.g. global stores) looked empty and every save created a duplicate hidden item,
        // flagged and deleted on the next full account load. fetch them for the signed-in owner
        // when the device holds the secret (without it they are loaded after the phrase is
        // validated instead, see getSecretPhrase).
        //
        // it ran INSIDE initialize() before, which is inside the first snapshot's own callback —
        // so it could not order against that snapshot at all, and its rows were pushed blind. now
        // it settles first, is RETAINED, and the first snapshot supersedes any same-id copy of it.
        //
        // the ORDER and TERMINATION rules are in src/startup.ts (table-tested); the effects are
        // here. an EMPTY successful scan is still a successful scan, and a FAILED one is fail-soft:
        // the index is simply not authoritative, and hidden CREATES re-confirm against the server
        // first (see saveHiddenItem) instead of blocking the page
        const prefetchHiddenThenListen = () =>
          prefetchThenInstall({
            eligible: fixed && !readonly && !anonymous && !!localStorage.getItem('mindpage_secret'),
            // from the server, never the cache: a partial cache could miss an existing hidden
            // document and a later save would then create a duplicate
            fetch: async () =>
              (
                await getDocsFromServer(
                  query(
                    collection(getFirestore(firebase), 'items'),
                    where('user', '==', user.uid),
                    where('hidden', '==', true)
                  )
                )
              ).docs.map(doc => Object.assign(doc.data(), { id: doc.id })),
            onError: e => console.error('could not load hidden items from server (creates will re-confirm):', e),
            retain: docs => (prefetchedHiddenDocs = docs),
            stopped: () => ingressStopped,
            // start listening for remote changes
            // (also initialize if items were not returned by server)
            // the unsubscribe closure is RETAINED so a sticky stop can invoke it exactly once, with
            // the race-safe check below in case stop was reached before onSnapshot returned
            install: () =>
              armItemsUnsubscribe(
            onSnapshot(
          items_query,
          // metadata changes are included so that the fromCache -> server transition fires a
          // snapshot even when the cached data matches the server (see the first-snapshot gate
          // below, which would otherwise wait forever on a complete cache); metadata-only
          // snapshots are ignored after initialization
          { includeMetadataChanges: true },
          snapshot =>
            withBusy(BUSY_STEPS.snapshot, () => {
            // STOPPED, and this callback was already dispatched when unsubscribe ran: firestore
            // cannot retract it. reserve and FAIL a lease so the receipt-ordered chain keeps its
            // slot (a later sealed candidate must not advance past stop's invalidation), then do
            // nothing else — no delivery cell, no decrypt, no application. returning without a
            // lease would be wrong in the other direction: reserveAuthority is what orders the
            // chain, and skipping it entirely leaves the ordinals it already handed out unsettled
            if (ingressStopped) return void reserveHiddenAuthority({ policy: 'revoke' }).lease.fail()
            // the gating decisions are extracted and table-tested (see snapshotDecision in
            // src/snapshot.ts); this listener owns the effects and the firstSnapshot bookkeeping
            const facts = {
              syncDisabled: !!window['_disable_sync'],
              initializationStarted: !!initTime,
              firstSnapshot,
              fromCache: snapshot.metadata.fromCache,
              empty: snapshot.empty,
              changeCount: snapshot.docChanges().length,
              hasPendingWrites: snapshot.metadata.hasPendingWrites,
              anonymous,
              fixed,
              hasStoredSecret: !!localStorage.getItem('mindpage_secret'),
              // TRUE once the fixed-owner scan has completed: a cached first snapshot must then
              // wait for the server, because prefetched same-id copies are superseded by it
              prefetchSucceeded: !!prefetchedHiddenDocs,
            }
            // the live signal drops at every receipt (see its declaration and src/live_signal.ts);
            // the receipt this lease will report its application for is captured below
            latestReceipt = receiveSnapshot(latestReceipt, facts.fromCache)
            window['_server_current'] = false
            syncSign.onReceipt(latestReceipt)
            // the sync facts (see onVisibilityChange): the time of the last snapshot that satisfied
            // the app's current-view predicate (`serverConfirmed`: not from the cache, no pending
            // write overlaid; review 0 R3: a local add's or edit's overlay arrives with fromCache
            // false and is excluded), NOT a clock of server replies: a local deletion alone
            // satisfies the predicate too (review 1), the time is the receipt's, not the
            // application's, and nothing here says the stream stays live afterwards
            if (serverConfirmed(facts) && instance) instance.sync_time = Date.now()
            if (instance) {
              const startMs = recordStartMs(instance.start_ms, facts, performance.now())
              if (startMs !== undefined) instance.start_ms = startMs
            }
            const decision = snapshotDecision(facts)
            const action = decision.action
            // a current server revision: once applied (in lease order, see reserveHiddenAuthority)
            // it confirms the corpus for item code that compares texts with an external source
            const confirmsServer = serverConfirmed(facts)
            // authority (a current, server, no-pending-writes revision of the full-account
            // query) is settled INSIDE the serialized application chain, never on receipt: a
            // receipt-time grant let a save skip confirmation while the revision's own changes
            // (possibly the very document being created) were still waiting in the queue, and
            // let initialization delete provisional invalid candidates before the changes that
            // would reclassify them applied (see reserveHiddenAuthority)
            if (action == 'ignore_sync_disabled') {
              console.warn('ignoring firestore snapshot due to _disable_sync')
              // STICKY: firestore does not replay this callback's docChanges, so clearing the flag
              // later and receiving a metadata-only candidate would establish a newer basis over
              // state that was never applied
              stopIngress('sync disabled')
              return
            }
            if (!firstSnapshot && !facts.fromCache) {
              noteWake(t => t.onServerReceipt(latestReceipt.n, facts.changeCount > 0))
            }
            if (action == 'ignore_metadata_only') {
              // no data changes, but a server confirmation can still grant authority (e.g. the
              // server catching up after a cache initialization): it takes its receipt-ordered
              // slot and settles immediately — it carries no transitions of its own, but cannot
              // overtake an earlier revision that does
              reserveHiddenAuthority({ policy: decision.policy, confirmsServer }).settle({ failed: false })

              return
            }
            // ONE ALWAYS-SETTLING INITIALIZATION ATTEMPT, retained in `initializeAttempt` so a
            // lease can order behind it without touching `initialization` — which resolves only
            // on the success path (resolve_init runs after rendering) and stays pending forever
            // on a rejection or an encryption/signout early return. initialize() now RETURNS
            // whether the rebuild completed, so nothing here awaits a promise that may never
            // settle; sticky stop follows any incomplete attempt, so a metadata-only candidate
            // received during a failing rebuild can never seal over a half-built index
            const attemptInitialize = () =>
              runInitializationAttempt({
                initialize,
                onError: e => console.error('initialization failed:', e),
                stop: stopIngress,
              })
            if (action == 'initialize' || action == 'wait_for_server') {
              // note first snapshot comes from cache (if any) w/ persistent local cache (see client.ts)
              init_log(
                `received first snapshot (${snapshot.docs.length} items, ` +
                  `${snapshot.metadata.fromCache ? 'cache' : 'current'})`
              )
              if (action == 'wait_for_server') {
                init_log('ignoring first snapshot from cache (waiting for server) ...')
                // it still RESERVED an ordinal at receipt, so it must terminalize: failing is
                // correct, since a callback that applied nothing establishes nothing. returning
                // without settling left every later lease queued behind it
                reserveHiddenAuthority({ policy: decision.policy }).settle({ failed: true })
                return // firstSnapshot stays true: the next snapshot is still the first
              }
              if (initTime) {
                // unreachable since the sapper-era preload was removed (initialization only
                // starts here); log loudly if a new producer appears, and skip repopulating
                console.error('first snapshot with initialization already started (unexpected)')
                reserveHiddenAuthority({ policy: decision.policy }).settle({ failed: true })
                stopIngress('first snapshot with initialization already started')
              } else if (action == 'initialize') {
                // THE MERGE, by id: the CURRENT snapshot SUPERSEDES a prefetched same-id copy.
                // the prefetch settled before this listener installed, so its row is strictly
                // older — applying it after would move the index backward
                const fromSnapshot = new Set<string>()
                snapshot.docs.forEach(doc => {
                  fromSnapshot.add(doc.id)
                  items.push(Object.assign(doc.data(), { id: doc.id }))
                })
                for (const doc of prefetchedHiddenDocs ?? [])
                  if (!fromSnapshot.has(doc.id)) items.push(doc)
                // alert on any firebase errors before/during first snapshot
                // note we refuse to initialize with errors to avoid potential corruption
                if (firebase_errors > 0) {
                  _modal(`MindPage could not access Google Cloud (Firestore).`, {
                    confirm: 'Try Again',
                    background: 'confirm',
                    onConfirm: () => reloadPage(),
                  })
                  // this callback consumed the first snapshot and cannot initialize: terminalize
                  // its lease and stop, rather than leaving the page live over no index at all
                  reserveHiddenAuthority({ policy: decision.policy }).settle({ failed: true })
                  stopIngress('firestore errors before initialization')
                } else {
                  initTime = window['_init_time'] = instance.init_time = Date.now() // init started
                  // the FIRST revision takes the first slot on the authority chain: revisions
                  // received while initialization runs reserve theirs behind it, so an old
                  // authoritative first snapshot can never grant after a later revision revoked.
                  // it SEALS only after the attempt succeeds — settling as success up front let a
                  // lease seal over a rebuild that had not finished, or had failed
                  const lease = reserveHiddenAuthority({ policy: decision.policy, confirmsServer })
                  initializeAttempt = attemptInitialize()
                  void initializeAttempt.then(ok => lease.settle({ failed: !ok }))
                  // THE FIRST SNAPSHOT IS A CORPUS PRODUCER (the coordinator design's startup
                  // group): its raw hidden ids are published as pending membership with the
                  // initialization attempt as the boundary, so a same-id live change received
                  // before the index exists is ADMITTED at receipt (the boundary is its admission
                  // arm and an uncertainty source: evidence), waits for the rebuild, and its
                  // membership read then installs the current side over the cached one. Without
                  // it a visible modification of a cached hidden document arriving during
                  // initialization was admitted blind and lost (2026-09-30, review 4 R5); the
                  // startup maps alone (present and empty) only kept the receipt from throwing.
                  // The attempt always settles, so the boundary always releases; a stop rejects
                  // the run with CorpusStopped, which the attempt's own lease and stop already own
                  const attempt = initializeAttempt
                  void hiddenCorpus
                    .run(async run => {
                      run.publishMembership(items.filter(item => item.hidden).map(item => item.id))
                      await attempt
                    })
                    .catch(() => {})
                }
              }
              // set up callback to complete init (or "sync")
              Promise.resolve(initialization).then(() => {
                if (!initialized) {
                  // initialization failed, we should be signing out ...
                  if (!signingOut) _modal('initialization failed (w/o triggering signout)')
                  return
                }
                init_log(`synchronized ${items.length} items`)

                // if account is empty in fixed mode, stop & present modal to try again
                if ((items.length === 0 || hideIndex == 0) && fixed) {
                  _modal(`No items found on shared page \`${url_params.shared}\`.`)
                  return
                }

                // update instance info (user, init time, etc) in instances collection
                instanceId = user.uid + '-' + initTime
                updateInstance()

                // if account is empty, copy the welcome item from the anonymous account, which should also trigger a request for the secret phrase in order to encrypt the new welcome item
                if (items.length == 0) {
                  onEditorDone('/_welcome')
                }

                // if necessary, init secret by triggering a test encryption/decryption
                if (!secret && !fixed) {
                  const hello_item = { user: user.uid, time: Date.now(), text: 'hello' }
                  encryptItem(hello_item)
                    .then(decryptItem)
                    .then(item => {
                      if (JSON.stringify(item) != JSON.stringify(hello_item)) throw new Error('encryption test failed')
                    })
                    .catch(encryptionError)
                }

                // if narrating, fill .webcam-title from #webcam-title item if it exists
                // NOTE: read('html') returns the item's RAW html block — it never passes through
                // toHTML, so the render-time scrub does not cover it. narration state is restored
                if (narrating)
                  document.querySelector('.webcam-title').innerHTML = _item('#webcam-title')?.read('html') ?? ''
              })

              firstSnapshot = false
              return // done with first snapshot
            }

            // the PLAIN form: reconciliation clears only its own generation, through settle.
            // superseding here would clear a NEWER deferral's marker as a side effect
            applyRemoteChangeRef = applyRemoteChange
            // handle changes in non-first snapshot, waiting for init if necessary. ORDER for one
            // document is the coordinator's per-id delivery tail, not this callback: two deliveries
            // for one id routed through different names cannot overtake each other there, which is
            // what the name-chain-only model could not prevent
            // reserve this revision's authority slot NOW (receipt order); its application
            // settles it once every hidden transition of this revision has landed
            const { settle: settleApplied, revoke: revokeThisRevision, lease } = reserveHiddenAuthority({
              policy: decision.policy,
              confirmsServer,
            })

            // ONE COMPLETION RECORD PER CHANGED DOCUMENT, allocated synchronously at receipt, in
            // document order, before any decode. the record/lane mechanism itself lives in
            // src/hidden_listener_records.ts — production uses that exact module, and its
            // ordering and lifetime rules are pinned by deferred-driven schedules there rather
            // than only by the browser gate.
            // ADMISSION and UNCERTAINTY are owned by receiveChanges (src/hidden_delivery.ts):
            // this caller only supplies the production observations (mode, boundary, tracked,
            // visible, outstanding, live-blind) — the arm list and its receipt-capture rules
            // live at that one seam, deliberately not duplicated here
            // TYPED AT THE SEAM. the firebase facade is a global (see the destructuring at the top
            // of this file), so `snapshot` is `any` and everything built from it type-checks
            // against anything — which is how the adapter silently stopped emitting the `kind`
            // discriminant and EVERY record became blind. this one annotation, plus the explicit
            // return type below, restores checking exactly where an SDK `any` enters a
            // discriminated contract. it is a TYPE-ONLY import: nothing is added to the bundle
            // read once HERE, and iterated in lockstep with the allocated records below (the
            // decision above reads its own length separately, before this branch)
            const changes: DocumentChange[] = snapshot.docChanges()
            // ONE RECEIPT STEP (see receiveChanges in src/hidden_delivery.ts): admission decided
            // per change, every record allocated in the same order, and each change BOUND to its
            // own record, captured boundary and needsEvidence bit — the helper owns the
            // correlation, so no caller re-zips parallel arrays by index
            const received = ((): ReturnType<typeof receiveChanges> | null => {
              try {
                return receiveChanges(changes, {
              mode: { fixed, readonly, anonymous },
              pendingBoundary: id => hiddenCorpus.pendingBoundary(id),
              tracksDocument: id => !!hiddenPersistence.nameForDocument(id),
              visibleNow: id => indexFromId.has(tempIdFromSavedId.get(id) ?? id),
              hasLiveBlind: id => recordAllocator.hasLiveBlind(id),
              hasOutstanding: id => hiddenIngress.hasOutstanding(id),
              onVisibleRemoved: fixed && !readonly && !anonymous ? recordFixedRemovalReceipt : undefined,
              open: (id, cipher) => hiddenIngress.open(id, cipher),
              allocate: (requests, revoke) => recordAllocator.allocate(requests, revoke),
              // this callback's OWN state-only revocation, not a fresh outside-callback ordinal:
              // a fresh one would stale a NEWER callback's candidate that should be able to heal
              // this failure
              revoke: revokeThisRevision,
                })
              } catch (e) {
                // A RECEIPT STEP THAT THROWS (an observation read before its state existed, as
                // `tracksDocument` and `visibleNow` did during initialization until 2026-09-30)
                // leaves this revision's changes unapplied, and firestore will not replay them.
                // Its lease, reserved above, must still settle: an unsettled slot holds every later
                // lease's `done` behind it, so no later revision confirms the corpus or advances the
                // basis, for the page's lifetime (the owner's iPhone: a page that continued applying
                // later changes yet never confirmed; the pusher, the updater, the sharer and the todoer's
                // writers waited forever). Fail the slot and take the sticky stop, which says so.
                console.error('remote change receipt failed:', e)
                settleApplied({ failed: true })
                stopIngress('remote change receipt failed')
                return null
              }
            })()
            if (received === null) return
            const { batch, deliveries } = received
            const snapshotSeq = fixed && !readonly && !anonymous ? fixedDeferrals.snapshotSeq() : undefined
            // this callback is ACTIVE until every one of its records terminalizes. AGGREGATE
            // FINALIZATION is the sole remover: a stop aborts the records but must not delete a
            // context whose work is still live
            const context = { lease, batch }
            activeIngressContexts.add(context)
            void batch.landed.then(results => {
              activeIngressContexts.delete(context)
              settleApplied({ failed: batch.failed(results) })
            })

            // PREPARATION: one per (change, record), started immediately. it is no longer a
            // callback-wide task with a sweep — each preparation owns only its OWN finalization,
            // which is what stops one record's finalizer from aborting another's scheduled work.
            // sequential preparation within a callback had the same-callback form of the
            // candidate deadlock: admitted `x` awaiting a candidate that only later blind `h`
            // can release, while `h`'s preparation had not started
            const applied: string[] = [] // labels of applied changes, logged in aggregate below
            let ownSkipped = 0
            let deferred = 0 // changes held back behind unsettled local intent (reconciled later)
            const prepare = async (delivery: Delivery) => {
              const { change, record } = delivery
              await initialization
              if (!initialized) {
                // initialization failed, we should be signing out ...
                if (!signingOut) _modal('initialization failed (w/o triggering signout)')
                return
              }
              if (ingressStopped) return // sticky, rechecked after every real await
              const doc = change.doc
              const couldBeHidden = !!doc.data().hidden // plaintext field, readable without decrypt
                // a change that cannot be decrypted is logged and skipped: it must not break the
                // chain for later snapshots (destructive reconciliation stays init-gated)
                let savedItem = await decryptItem(doc.data()).catch(e => {
                  console.error('could not apply remote change:', doc.id, e)
                  return null
                })
                // AFTER THE DECRYPT AWAIT, before any parse, quarantine or handoff: a stop while
                // decrypt was held may already have aborted this batch and terminalized this
                // record, and a late continuation would then schedule work onto a handle whose
                // outcome is already published
                if (ingressStopped) return
                if (!savedItem) {
                  // removal is id-driven: the plaintext `hidden` field plus the id suffices, so a
                  // corrupt record can still be REMOVED (leaving it stale forever is worse); the
                  // fabricated text keeps text-dependent paths (e.g. logging) safe for visible
                  // removals, which also apply purely by id
                  if (change.type == 'removed') savedItem = { hidden: couldBeHidden, text: '' }
                  else {
                    // finish() blocks an admitted handle, and the record's blocked outcome
                    // performs the ONE lease revocation — a call here would duplicate it and
                    // would sit outside the allocator's hook guard
                    return
                  }
                }
                // ADMITTED: ONE handle-owned operation for the complete transition, whichever
                // direction it turns out to be. routing does NOT depend on whether preparation
                // can find a hidden name — a name read during preparation can be stale or absent
                // (an older visible-to-hidden delivery may not have installed its wrapper yet),
                // and taking the ordinary path on a miss left the delivery running detached from
                // its record and lease
                if (record.kind == 'admitted') {
                  const removed = change.type == 'removed'
                  const wrapper = savedItem.hidden && !removed ? parseHiddenWrapper(doc.id, savedItem.text) : null
                  if (savedItem.hidden && !removed && !wrapper) {
                    // a valid -> MALFORMED server modification: the record is quarantined (never
                    // indexed), but the previously valid wrapper is still in the index and would
                    // be treated as this document's current state. fail closed so nothing grants
                    // authority on a view that includes the stale record
                    return // finish() blocks the handle, whose blocked outcome revokes exactly once
                  }
                  applied.push(`${change.type} ${savedItem.hidden ? 'hidden ' : ''}${doc.id}${change.doc.metadata.hasPendingWrites ? ' pending' : ''}`)
                  // scheduleDelivery binds THIS delivery's application to THIS delivery's record —
                  // the ORDER (captured boundary, liveness, final-state evidence, name selection,
                  // the routed synchronous body) lives in applyAdmittedDelivery
                  // (src/hidden_delivery.ts, schedule-tested); the effects are the injected
                  // reducers below. a rejection blocks the handle
                  scheduleDelivery(
                    delivery,
                    { item: savedItem, wrapper },
                    {
                      stopped: () => ingressStopped,
                      stopWaiters: ingressStopWaiters,
                      readMembership: () =>
                        readHiddenMembership(doc.id, {
                          queryHiddenSet,
                          stopped: () => ingressStopped,
                          decrypt: decryptHiddenDoc,
                        }),
                      nameForDocument: () => hiddenPersistence.nameForDocument(doc.id),
                      hiddenIndexed: () => hiddenIndex().byId.has(doc.id),
                      visiblePresent: () => indexFromId.has(tempIdFromSavedId.get(doc.id) ?? doc.id),
                      applyRemote: (names, body) => hiddenPersistence.applyRemote(names, body),
                      hasLocalIntent: () => {
                        const local = items[indexFromId.get(tempIdFromSavedId.get(doc.id) ?? doc.id) ?? -1]
                        return !!local?.savedId && hasLocalIntent(local)
                      },
                      deferVisibleRemoval: fixed
                        ? () => {
                            const local = items[indexFromId.get(tempIdFromSavedId.get(doc.id) ?? doc.id) ?? -1]
                            const { handled, shouldReconcile } = fixedDeferrals.deferVisibleRemoval(
                              local,
                              !!local?.savedId && hasLocalIntent(local),
                              snapshotSeq
                            )
                            if (shouldReconcile) scheduleReconcile(local)
                            return handled
                          }
                        : undefined,
                      removeVisibleForHidden: snap => removeVisibleForHidden(snap as { id: string }),
                      applyUnified: (applyChange, snap, item) =>
                        void applyRemoteChangeAndSupersede(applyChange, snap as { id: string }, item, snapshotSeq),
                      removeHiddenRecord: () => ({
                        droppedName: removeHidden(hiddenIndex(), doc.id).removed?.name,
                      }),
                      hiddenChanged: (name, changeType) => void hiddenItemChangedRemotely(name, changeType),
                      markCleanupPending: () => void (hiddenCleanupPending = true),
                      // an evidence failure logs its ORIGINAL cause here, then rethrows and is
                      // ALSO caught by onApplyError below — two lines, deliberately: the first
                      // carries the read/classification specifics, the second marks the delivery
                      // blocked like every other application failure
                      onEvidenceError: e =>
                        void console.error('could not establish final state for remote change:', doc.id, e),
                      // NO revocation here: the record's blocked outcome performs exactly one
                      onApplyError: e => void console.error('could not apply remote change:', doc.id, e),
                    }
                  )
                  return
                }

                // BLIND: an ordinary plaintext document the hidden index does not depend on. its
                // body runs on the global lane, in receipt order
                record.run(() => {
                  if (ingressStopped) return // sticky, immediately before the mutation
                  // pending writes are skipped only when they are OUR OWN (see isOwnPendingChange)
                  if (doc.metadata.hasPendingWrites && isOwnPendingChange(change, doc, savedItem)) {
                    ownSkipped++
                    return
                  }
                  // DEFER any remote change — pending or server-confirmed, from this device or
                  // another — while local intent for the document is unsettled: applying it now
                  // rolls the item back under that intent, which then persists the rollback. the
                  // document is reconciled against the server once the intent settles
                  const local = items[indexFromId.get(tempIdFromSavedId.get(doc.id) ?? doc.id) ?? -1]
                  if (local?.savedId && hasLocalIntent(local)) {
                    // NO scheduleReconcile here: local intent is known present, so a zero-delay
                    // attempt could only bail. the two places that CLEAR intent both schedule
                    if (fixed && change.type !== 'removed') invalidateFixedWithdrawal(local)
                    if (fixedDeferrals.deferBlindChange(local.savedId, snapshotSeq)) deferred++
                    return
                  }
                  applied.push(
                    `${change.type} '${savedItem!.text.split('\n', 1)[0].slice(0, 40)}' (${doc.id})` +
                      `${doc.metadata.hasPendingWrites ? ' pending' : ''}`
                  )
                  applyRemoteChangeAndSupersede(change, doc, savedItem, snapshotSeq)
                })
            }

            // START ONE PREPARATION PER RECORD, immediately. each owns ONLY its own finalization:
            // an admitted record with no Apply scheduled blocks its handle, a blind one with no
            // body releases its slot. there is no callback-wide sweep, which is what used to
            // abort another record's scheduled work
            for (const delivery of deliveries) {
              const record = delivery.record
              void prepare(delivery)
                .catch(e => {
                  // an UNOWNED preparation escape: firestore will not replay this change, so the
                  // page can no longer claim to track the server. expected blind body failures
                  // and admitted Apply failures are owned elsewhere and never reach here
                  console.error('remote change preparation failed:', record.id, e)
                  stopIngress('remote change preparation failed')
                })
                .finally(() => record.finish())
            }
            // the summary is logged once every record has terminalized. the counters are mutated
            // by blind bodies running on the lane, so logging it when preparation returned
            // reported numbers that had not happened yet
            void batch.landed.then(() => {
              if (!applied.length) return
              const summary =
                `${applied.length} remote change${applied.length == 1 ? '' : 's'} ` +
                `(${snapshot.metadata.fromCache ? 'cache' : 'server'}${ownSkipped ? `, ${ownSkipped} own skipped` : ''}` +
                `${deferred ? `, ${deferred} deferred` : ''})`
              // during initialization the [Nms] prefix orders this among the init steps; after
              // that the timing is meaningless and each change is worth naming
              if (!initTime) init_log(summary)
              else console.debug(`applied ${summary}:`, applied.slice(0, 10).join('; ') + (applied.length > 10 ? ` … +${applied.length - 10} more` : ''))
            })
            // NOTE there is no cross-snapshot application chain any more. `batch.landed` already
            // means every body and handle of this callback has terminalized, and NOTHING read the
            // chain built from it — while chaining callbacks is exactly what deadlocked an admitted
            // change behind a LATER callback's blind change that the candidate scan was waiting for
            }),
          error => {
            console.error(error)
            // a terminal listener error means the index no longer tracks the server at all — and
            // it arrives OUTSIDE any callback, so there is no lease to fail for it
            stopIngress('items listener error')
            if (isFirestoreShutdown(error)) onFirestoreShutdown() // e.g. cache cleared in another tab
            else if (error?.code == 'permission-denied') {
              if (
                permissionDeniedAction({
                  hasConfirmedUser: !!confirmedUid,
                  hasCurrentUser: !!getAuth(firebase).currentUser,
                  accountLeft: !!(window as unknown as RelayWindowLike)._notification_account_left,
                }) === 'expired_session'
              ) {
                promptExpiredSessionRecovery()
              } else {
                // NOTE: server (admin) can still preload items if user account was deactivated with encrypted items
                //       (this triggers a prompt for secret phrase on reload, but can be prevented by clearing cookie)
                // NOTE: as of 3/1/2022, all users are allowed, except those in blocked_users collection
                //       (so any emails should be investigated as a request to be unblocked)
                void showActivationRequired()
              }
            } else onListenerError()
          }
              )
              ),
          })
        void prefetchHiddenThenListen()
      }

      onMount(() => {
        resolveModalReady?.()
        if (recoveryPromptDeferred && !clearingFirestoreCache && !signingOut && !reloading && !reloading_after_restore && !firestore_shutdown_prompted && !isNativeGuarded())
          openRecoveryPrompt()
        window.addEventListener('keydown', e => {
          if (e.defaultPrevented || !READER_SCROLL_KEYS.has(eventKey(e))) return
          const target = e.target as Element | null
          if (target?.closest?.('textarea, input, [contenteditable]:not([contenteditable="false" i])')) return
          noteReaderScroll()
        })
        Promise.resolve(initialization).then(() => {
          if ((!ios && !android) || shouldFocusOnInit(passiveReloadFocus, getGlobalFocusIndex()))
            focus() // focus on init (passive reloads of an unfocused mobile window leave focus where it was)

          let replay = true, replayUid: string | null = null // true until replay below
          log_levels.forEach(function (verb) {
            console[verb] = function (...args) {
              // NOTE: we indicate full eval stack as prefix (an item deleted by its own code is
              // still on the stack with no name left: deleteItem's report after the removal)
              let prefix = evalStack
                .map(id => items[indexFromId.get(id)]?.name)
                .filter((n, j, nJ) => n != nJ[j - 1]) // remove consecutive duplicates
                .join(' ')
              if (prefix) prefix = '[' + prefix + ']'
              if (!replay) {
                if (prefix) console['_' + verb](prefix, ...args)
                else console['_' + verb](...args)
              }
              if (!consolediv) {
                console['_warn']('consolediv not ready')
                return
              }
              var elem = document.createElement('div')
              if (verb.endsWith('error')) verb = 'error'
              elem.classList.add('console-' + verb)
              let text = ''
              if (args.length == 1 && errorMessage(args[0])) text = errorMessage(args[0])
              else text = args.join(' ') + '\n'
              elem.textContent = (prefix + ' ' + text).trim()
              elem.setAttribute('_time', Date.now().toString())
              elem.setAttribute('_level', log_levels.indexOf(verb).toString())
              consolediv.appendChild(elem)
              consoleLog.push({
                type: verb,
                stack: evalStack.slice(),
                // disallow multi-line log messages to simplify handling, e.g. using TYPE: prefix
                text: text.replace(/\s*\n+\s*/g, ' ').trim(),
                time: Date.now(),
                level: log_levels.indexOf(verb),
              })
              if (verb == 'warn' || verb == 'error') {
                const e = consoleLog[consoleLog.length - 1], top = e.stack[e.stack.length - 1]
                consoleRecord.push(e.time, verb, top ? items[indexFromId.get(top)]?.name || top : null, e.text, replay ? replayUid : user?.uid)
              }
              if (consoleLog.length > consoleLogMaxSize) consoleLog = consoleLog.slice(consoleLogMaxSize / 2)

              const summaryelem = document.createElement('span')
              summaryelem.innerText = '·'
              summaryelem.classList.add('console-' + verb)
              summarydiv.appendChild(summaryelem)
              summarydiv.title =
                `${summarydiv.childElementCount} message` + (summarydiv.childElementCount == 1 ? '' : 's')

              // if console is hidden, make sure summary is visible and clickable
              if (consolediv.style.display == 'none') {
                summarydiv.style.visibility = 'visible'
                summarydiv.style.cursor = 'pointer'
              }

              // auto-remove after 15 seconds ...
              setTimeout(() => {
                elem.remove()
                summaryelem.remove()
                if (!consolediv) return
                if (consolediv.childNodes.length == 0) {
                  consolediv.style.display = 'none'
                  summarydiv.style.visibility = 'visible'
                  summarydiv.style.cursor = 'auto'
                }
              }, statusLogExpiration)
            }
          })
          // replay logs during init (including eval stack)
          const _evalStack = evalStack // restored post-replay
          const queued = replay_log
          replay_log = null
          queued?.forEach(entry => {
            if (entry.diagnostic) {
              consoleRecord.push(entry.time, 'warn', null, entry.line, entry.uid)
              return
            }
            evalStack = entry.stack
            replayUid = entry.uid
            console[entry.verb](...entry.args)
          })
          evalStack = _evalStack
          replay = false
        })

        window.onstorage = () => {
          onStorageFired = true // receiving onstorage events from other instances of app
          // NOTE: we only check localStorage for properties we want to sync dynamically (across tabs on same device)
          const nextZoom = parseZoomValue(localStorage.getItem('mindpage_zoom'))
          if ((zoom?.text ?? '') != (nextZoom?.text ?? '')) {
            zoom = nextZoom
            checkLayout() // check layout for remote zoom change
          }
          // a sibling tab's /device: republish this instance's record at once (else within 60s)
          if (instance.device_name != (localStorage.getItem('mindpage_device_name') || null)) updateInstance()
          checkFocus()
        }
        setTimeout(expandMacros, 250) // expand macros every 250ms (+ macro time)
        setInterval(checkLayout, 250) // check layout every 250ms
        setInterval(checkElemCache, 1000) // check elem cache every second

        // // check service workers
        // if (navigator.serviceWorker) {
        //   navigator.serviceWorker.getRegistrations().then(function (registrations) {
        //     for (let registration of registrations)
        //       console.debug("service worker found for scope: " + registration.scope);
        //   });
        // } else {
        //   console.debug("service workers not available");
        // }

        // display anonymous welcome if Auth already answered anonymous before mount finished
        if (welcomePending) {
          welcomePending = false
          welcome = showAnonymousWelcome()
        }
        // display welcome modal for viewing shared (fixed) items
        // note this is done pre-init so e.g. number of items is unknown at this point
        if (fixed) {
          _modal(
            `**Welcome to MindPage!** This is a _shared page_ with limited functionality. Your edits will be discarded when you close or reload this page, and are _never sent or stored anywhere_.`,
            {
              confirm: 'View Shared Page',
              // cancel: 'Go to My Page',
              // onCancel: () => (location.href = 'https://' + location.host),
              background: 'confirm',
              passthrough: true,
            }
          )
        }

        // once initialization is done, welcome dialog is dismissed, dom is fully updated ...
        initialization
          .then(() => welcome)
          .then(update_dom)
          .then(async () => {
            // on localhost, start watching local repo paths for installed items
            if (hostname == 'localhost') {
              ;(async () => {
                for (const item of items) if (item.attr?.repo) await watchLocalRepo(item.attr?.repo)
              })()
            }

            // handle url fragment if any, unless a traversal has superseded the launch since (onPopState).
            // a test seam: a row holds this step, and the welcome work after it, until it lets them go, so
            // that it can traverse between the page's initialization and the step, and reads the step's
            // completion (tests/e2e/editor.spec.ts). nothing waits in production
            if (window['_launch_fragment_gate']) await window['_launch_fragment_gate']
            launchQueryPending = false
            if (url_fragment) {
              // the launch's own write, as its first view is: over the entry the browser is on, which keeps what
              // is its own (see record in onEditorChange), so a reload with a query in the box adds no entry
              // (until 2026-11-19 the address's query was pushed after the launch's first view). Applied once,
              // unless a click, an edit or a traversal has superseded it, and resolved NOW, against the items as
              // they are. An address that names nothing by now, over an entry the launch kept, gets the view
              // shown written over that entry (the launch's first view, as when the address is empty): left as
              // it was, the entry held a query that the box did not show
              const kept = launchQueryKept
              launchQueryKept = false
              launchStateOnEditorChange = true
              if (!handleFragment(url_fragment) && kept) {
                finalizeStateOnEditorChange = true // the launch's first view, final where the entry has no say
                lastEditorChangeTime = 0 // disable debounce even if editor focused
                onEditorChange(editorText)
              }
              launchStateOnEditorChange = false // (nothing is written where the address names nothing and no entry was kept)
            }
            window['_launch_fragment_done'] = true
            pushController.onTapStateChange()

            // finalize dom, then evaluate _on_welcome on welcome items once the corpus SETTLED (see
            // settleCorpusForWelcome): not while a server confirmation is still due within the wait;
            // after a fallback the hooks run on the cached corpus with `_server_confirmed` false
            update_dom()
              .then(settleCorpusForWelcome)
              .then(() => {
                items.forEach(item => {
                  if (!item.welcome) return
                  if (!itemDefinesFunction(item, '_on_welcome')) return
                  Promise.resolve(
                    _item(item.id).eval('_on_welcome()', {
                      trigger: 'welcome',
                      async: item.deepasync, // run async if item is async or has async deps
                      async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
                    })
                  ).catch(e => {}) // already logged
                })
              })
          })

        init_log('initialized document')
      })

      init_log(`initialized client`)
    })

  function onColumnPaddingMouseDown(e) {
    e.preventDefault() // prevent click & focus shift
    scrollTo(pageTop())
  }

  function onHistoryItemMouseDown(e, delta) {
    e.preventDefault() // prevent click & focus shift
    e.stopPropagation()
    // a click that BEGINS on a position that holds no entry is consumed (a stop's return on its way: the list
    // stays shown, and no distance holds until it lands), whatever ending an overdue return then changes: the
    // kept edit it records there is a new entry under a new numbering, and the link's distance was from the
    // old list (review 7 of scroll_history: history.go(-1) from the new entry, onto the rejected position)
    const off = positionUnknown
    returning() // (one long overdue ends here as refused, and the list goes)
    if (off) return
    // if index is current state, history.go would reload so we just scroll to top
    if (delta == 0) {
      scrollTo(pageTop())
      return
    } else {
      // note disabling for now due to target item getting scrolled out of view undesirably
      // scrollToTopOnPopState = true
      skipScrollForPopState = true
      history.go(delta) // the link's own distance (SessionEntries.links)
    }
  }

  function onKeyDownCapture(e: KeyboardEvent) {
    // only a press of the user's ends the wait: a key made by code is a command of the page's own (the key
    // buttons' strip dispatches its arrows on the body so that they reach onKeyDown) and goes on as it was sent
    if (!e.isTrusted) return
    if (pageReturn.hasPendingHide()) pageReturn.onReturn('key')
    if (!restoreFocusTimer || (document.activeElement && document.activeElement != document.body)) return
    const elem = restoreFocus(true)
    if (!elem) return
    // a key arriving while the delayed window-focus restore is still pending ends the 250 ms wait for
    // a click and puts the caret back in the capture phase (before document-capture listeners like
    // #shortcuts and before bubbling window handlers like onKeyDown and onMount's noteReaderScroll):
    // stop the original body-targeted event for every other listener and dispatch a copy on the
    // restored element so its own handler (Editor.svelte Tab, Escape, spaced-tab Backspace) runs while
    // the original trusted keydown still counts for userInput(); propagate cancellation back to e, and
    // otherwise let e's native default act in the now-focused element (2026-11-28)
    e.stopImmediatePropagation()
    const copy = new KeyboardEvent(e.type, {
      key: e.key,
      code: e.code,
      location: e.location,
      repeat: e.repeat,
      isComposing: e.isComposing,
      ctrlKey: e.ctrlKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      metaKey: e.metaKey,
      keyCode: e.keyCode,
      which: e.which,
      charCode: e.charCode,
      modifierCapsLock: e.getModifierState('CapsLock'),
      modifierNumLock: e.getModifierState('NumLock'),
      modifierScrollLock: e.getModifierState('ScrollLock'),
      modifierAltGraph: e.getModifierState('AltGraph'),
      bubbles: true,
      cancelable: true,
      composed: true,
      view: e.view,
    })
    if (!elem.dispatchEvent(copy)) e.preventDefault()
  }

  function onKeyDown(e: KeyboardEvent) {
    if (!e.metaKey && ((!ios && !android) || focusInputActive())) focus() // focus on keydown, except when cmd-modified, e.g. for cmd-tilde
    const key = eventKey(e) // physical code, except a character on a remapped keycode
    if (!key) return // can be empty for pencil input on ios
    // console.debug("window.onKeyDown:", e, key)

    const modified = e.metaKey || e.ctrlKey || e.altKey || e.shiftKey

    // console.debug(e, initialized, modal.visible());
    if (!initialized) return
    if (modal.visible()) return // ignore keys when modal is visible

    // ignore keys (except forward to _on_key) in fixed mode
    if (fixed) {
      if (window['_on_key']) window['_on_key'](key, e)
      return
    }

    // the global scroll to the top and back: Up or Down with two or more of Ctrl, Alt and Cmd, from every
    // context (the window, the MindBox, an item editor, which let the key through). Up scrolls a scrolled
    // page to the top with its history entry (scrollToTopWithHistory); Down undoes an Up the page is still
    // at the top of (scrollBackWithHistory), otherwise scrolls to
    // the item the query names, as a tag click does (scrollToTargetWithHistory; the owner, 2026-10-04),
    // and otherwise does nothing; neither changes anything else, not even the focus (the owner, 2026-10-03)
    if ((key == 'ArrowUp' || key == 'ArrowDown') && [e.ctrlKey, e.altKey, e.metaKey].filter(Boolean).length >= 2) {
      e.preventDefault()
      if (key == 'ArrowUp') scrollToTopWithHistory()
      else if (!scrollBackWithHistory()) scrollToTargetWithHistory()
      return
    }

    // end intro mode (while narrating) on non-modified keydown
    // if (intro && !modified) document.querySelector('.webcam-background.intro')?.dispatchEvent(new MouseEvent('click'))

    // disable arrow keys to prevent ambiguous behavior
    if (key.startsWith('Arrow') && !(e.altKey || e.metaKey)) e.preventDefault()

    // disable space bar page-scroll behavior
    if (key == 'Space') e.preventDefault()

    // left Shift+ArrowDown/ArrowUp toggle items
    if ((key == 'ArrowDown' || key == 'ArrowUp') && e.shiftKey) {
      const toggle =
        key == 'ArrowDown' ? document.querySelector(`.toggle.show`) : _.last(document.querySelectorAll(`.toggle.hide`))
      if (toggle) {
        // if toggle is too far down, bring it to ~upper-middle of page, snapping to header
        const toggleTop = scrollTopOf(toggle)
        if (toggleTop > scroller.scrollTop + visualViewport.height - 200) {
          noteReaderScroll()
          scrollTo(Math.max(pageTop(), toggleTop - visualViewport.height / 4))
        }
        toggle.dispatchEvent(new Event('click'))
      }
      return
    }

    // let unmodified DigitX select/target corresponding item if named, touch it otherwise
    // let Digit0 scroll target to ~center, or scroll to top if no target
    if (key.match(/Digit\d+/) && !modified) {
      const index = parseInt(key.match(/\d+/)?.shift()) - 1
      if (index == -1) {
        const target = document.querySelector(`.super-container.target`) as HTMLElement
        const top = pageTop()
        const y = target ? Math.max(top, scrollTopOf(target) - visualViewport.height / 4) : top
        if (Math.abs(y - scroller.scrollTop) > 2) noteReaderScroll()
        scrollTo(y)
        return
      }
      const item = items[index]
      if (item?.uniqueLabel) {
        const target = document.querySelector(`#super-container-${item.id} .container`)
        if (target) {
          target.querySelector('mark.label')?.dispatchEvent(new MouseEvent('mousedown'))
          // target.dispatchEvent(new Event("mousedown"));
          // target.dispatchEvent(new Event("click"));
        } else {
          _modal(`item numbered ${index + 1} (${item.name}) is not visible`)
        }
      } else if (item) {
        _item(item.id).touch()
      }
      return
    }

    // let unmodified Enter to edit target OR resume last edit
    const target = document.querySelector('.container.target')
    if (key == 'Enter' && !modified) {
      e.preventDefault() // prevent entry into item editor
      // edit click requires mousedown first (see onClick in Item.svelte)
      if (target && target.getAttribute('data-item-id') != lastEditItem) {
        target.dispatchEvent(new Event('mousedown'))
        target.dispatchEvent(new Event('click'))
      } else if (lastEditItem && indexFromId.get(lastEditItem) < hideIndex) {
        resumeLastEdit()
      } else {
        // try editing first unpinned item OR toggling it visible
        const targetId = items.find(item => !item.pinned)?.id
        if (targetId) {
          const target = document.querySelector(`#super-container-${targetId} .container`)
          if (target) {
            target.dispatchEvent(new Event('mousedown'))
            target.dispatchEvent(new Event('click'))
          } else {
            document.querySelector(`.toggle.show`)?.dispatchEvent(new Event('click'))
          }
        }
      }
      return
    }
    // let unmodified or alt-modified Backquote run target item
    if (key == 'Backquote' && (!modified || e.altKey) && target) {
      target.querySelector('.run')?.dispatchEvent(_.set(new Event('click'), 'altKey', e.altKey))
      return
    }
    // let Shift+Backquote toggle logs on target item
    if (key == 'Backquote' && e.shiftKey && target) {
      target.querySelector('.log-summary')?.dispatchEvent(new Event('click'))
      return
    }
    // let unmodified ArrowLeft/Right select prev/next visible non-label tag in last context item
    if ((key == 'ArrowLeft' || key == 'ArrowRight') && !modified) {
      // pick "most recently interacted context that contains selected tag"; this is usually the parent context immediately above target but does not have to be, and this approach keeps the prev/next navigation context stable while still allowing additional context to appear below/above and also allowing switching navigation context by interacting with those other context items if desired
      let lastContext = Array.from(document.querySelectorAll('.container.target_context'))
        .filter(e => Array.from(e.querySelectorAll('mark.selected:not(.deps-and-dependents *)')).some(isMarkWalkable))
        .sort((a, b) => item(b.getAttribute('data-item-id')).time - item(a.getAttribute('data-item-id')).time)[0]

      // if no context/target but query is a tag, then take it as target and its parent as context
      // note this allows keyboard navigation to children w/ non-unique labels
      if (!lastContext && editorText.trim().match(/^#[^#\s]+$/)) {
        const targetLabel = editorText.trim().toLowerCase()
        const parentLabel = parentLabelOf(targetLabel) // the tag parent of a renamed node, else the textual parent
        // a name that NO item carries: the shown item above that lists it is the context
        // (listingContainer). a name that several carry keeps the parent by name alone, as before
        if (!_exists(targetLabel)) lastContext = listingContainer(targetLabel)
        if (!lastContext && parentLabel != targetLabel && _exists(parentLabel, false /* allow_multiple */))
          lastContext = _item(parentLabel).elem?.querySelector('.container')
      }
      if (lastContext) {
        const contextLabel = (lastContext.querySelector('mark.label') as any)?.title.toLowerCase()
        const prefix = contextLabel + '/'
        let visibleTags = Array.from(
          lastContext.querySelectorAll('mark:not(.hidden,.label,.repeated,.deps-and-dependents *)')
        ).filter(isMarkWalkable)

        // drop duplicates case-insensitively (matching tag identity) to avoid ambiguities/cycles,
        // keeping the first written position and shown spelling
        visibleTags = _.uniqBy(visibleTags, (t: any) => (t.title ?? '').toLowerCase())

        // drop non-parsed tags that are dynamically generated via macros, html/dom manipulation, etc
        // const parsedVisibleTags = item(lastContext.getAttribute('data-item-id')).tagsVisible
        // visibleTags = visibleTags.filter((t: any) => parsedVisibleTags.includes(t.title.toLowerCase()))

        // drop indirect descendants as navigating to them directly would (confusingly) skip levels
        // const prefix = contextLabel + '/'
        // _.remove(
        //   visibleTags,
        //   (t: any) => t.title.toLowerCase().startsWith(prefix) && t.title.indexOf('/', prefix.length) >= 0
        // )

        let selectedIndex = visibleTags?.findIndex(e => e.matches('.selected')) ?? -1

        // if context is based on nesting (vs _context tag), then we only navigate among other nested descendants, thus giving preference to nested context navigation over unstructured context navigation which can be much more confusing; we also extend navigation to untagged children
        const contextBasedOnNesting = contextLabel && !item(lastContext.getAttribute('data-item-id')).context
        const selectedMarkIndex = selectedIndex // the selected visible tag (the _context stepping below)
        // the children Right/Left enumerate, by label: the integer-named ones first in numeric order (the
        // owner, 2026-10-05: a chat's turns and replies), then the others in the order they come
        let labels: string[] = []
        const targetLabel = editorText.trim().toLowerCase()
        if (contextBasedOnNesting) {
          // restrict visible tags to the tree's descendants (a tag child of the context qualifies)
          visibleTags = visibleTags.filter(t => labelLevels(t['title']?.toLowerCase() ?? '').includes(contextLabel))
          // expand w/ non-visible children, if any (the nested ones whose tree parent the context
          // still is, then its tag children), and determine selection based on target (i.e. query)
          labels = visibleTags.map(e => e['title'].toLowerCase())
          if (labelLevels(targetLabel).includes(contextLabel)) {
            labels = _.uniq(
              labels.concat(
                _labels(
                  label =>
                    label.length > prefix.length &&
                    label.startsWith(prefix) &&
                    label.indexOf('/', prefix.length) < 0 &&
                    labelLevels(label)[0] == contextLabel
                ).sort(),
                tagChildLabels(contextLabel)
              )
            )
          }
          // also expand to siblings of target if different from descendants/children of context
          // note this can be problematic since lastContext can change for siblings, causing inconsistent navigation
          // const parentLabel = targetLabel.replace(/\/[^\/]*$/, '')
          // if (parentLabel != targetLabel && parentLabel != contextLabel) {
          //   const prefix = parentLabel + '/'
          //   labels = _.uniq(
          //     labels.concat(
          //       _labels(
          //         label =>
          //           label.length > prefix.length && label.startsWith(prefix) && label.indexOf('/', prefix.length) < 0
          //       )
          //     )
          //   )
          // }

        } else if (contextLabel && integerChildLabels(contextLabel).length) {
          // a _context parent with integer-named children (review 0 B1): they are enumerated with the
          // parent's visible tags (the tags in their order after the numbers), tagged or not, so Down's
          // entry into one of them is no dead end
          labels = _.uniq(integerChildLabels(contextLabel).concat(visibleTags?.map(e => e['title'].toLowerCase()) ?? []))
        }
        if (labels.length) {
          labels = integerChildrenFirst(labels, contextLabel)
          // console.debug({ visibleTags, labels, contextLabel, targetLabel })
          selectedIndex = labels.indexOf(targetLabel)
          if (selectedIndex >= 0 && labels.length > 1) {
            const mod = (n, m) => ((n % m) + m) % m
            if (key == 'ArrowRight') selectedIndex = mod(selectedIndex + 1, labels.length)
            else if (key == 'ArrowLeft') selectedIndex = mod(selectedIndex - 1, labels.length)
            const childLabel = labels[selectedIndex]
            lastEditorChangeTime = 0 // force immediate update
            forceNewStateOnEditorChange = true // add to history like click-based nav
            onEditorChange(childLabel + ' ', true) // keep_times for consistency w/ mousedown w/ altKey:true
            // note since we are using onEditorChange, we need to handle scrolling as needed
            scrollToNewTarget()
            return
          }
        }
        if (!contextBasedOnNesting && selectedMarkIndex >= 0) {
          if (key == 'ArrowRight' && selectedMarkIndex < visibleTags.length - 1)
            visibleTags[selectedMarkIndex + 1].dispatchEvent(new MouseEvent('mousedown', { altKey: true }))
          else if (key == 'ArrowLeft' && selectedMarkIndex > 0)
            visibleTags[selectedMarkIndex - 1].dispatchEvent(new MouseEvent('mousedown', { altKey: true }))
          return
        }
      }
    }
    // let unmodified ArrowDown select first visible non-label non-secondary-selected "child" tag in target item; we avoid secondary-selected context tags since we are trying to navigate "down"
    if (key == 'ArrowDown' && !modified) {
      let targetLabel = (document.querySelector('.container.target mark.label') as any)?.title.toLowerCase()
      if (!_exists(targetLabel, false /* allow_multiple */)) targetLabel = null // avoid id-matching or multiple targets
      let nextTargetId
      if (targetLabel) {
        // INTEGER-NAMED children come first, the highest number first (the owner, 2026-12-18; previously
        // smallest, 2026-10-05): the target's immediate tree children named `<target>/<integer>` (a chat's
        // replies and turns), before the child tags of the item and the other nested names below; Right/Left
        // keep enumerating them in ascending numeric order (integerChildrenFirst above). the last of
        // integerChildLabels, which sorts them ascending as numbers (10 after 9)
        const integerChild = _.last(integerChildLabels(targetLabel))
        if (integerChild) {
          lastEditorChangeTime = 0 // force immediate update
          forceNewStateOnEditorChange = true // add to history like click-based nav
          onEditorChange(integerChild + ' ', true) // keep_times for consistency w/ mousedown w/ altKey:true
          // note since we are using onEditorChange, we need to handle scrolling as needed
          scrollToNewTarget()
          return
        }
        // we require nested children unless target is marked _context, because otherwise going "down" into non-nested children gets confusing since the target would not appear as context; note however target may not be treated as context if there are multiple nested children with the same label
        let child
        if (item(_item(targetLabel).id).context) {
          // allow arbitrary child tag (walkable marks only: visible, plus folded reply marks whose block shows)
          child = Array.from(
            document.querySelectorAll(
              '.container.target mark:not(.hidden,.label,.repeated,.secondary-selected,.deps-and-dependents *)'
            )
          ).find(isMarkWalkable)
        } else {
          // filter to walkable marks naming tree descendants (a tag naming a renamed child qualifies,
          // a nested label renamed away does not; marks hidden outside folded replies are excluded
          // before taking the first)
          const childTags = Array.from(
            document.querySelectorAll(
              '.container.target mark:not(.hidden,.label,.repeated,.secondary-selected,.deps-and-dependents *)'
            )
          ).filter(t => isMarkWalkable(t) && labelLevels(t['title']?.toLowerCase() ?? '').includes(targetLabel))
          child = childTags[0]
        }

        if (child) {
          child.dispatchEvent(new MouseEvent('mousedown', { altKey: true }))
          return
        } else {
          // if no child found on target, search for items w/ nested names that still descend from
          // the target in the tree and take the one with the shortest name; else the first of the
          // target's tag children (renamed nodes, by label)
          const childLabel =
            _labels((label, ids) => ids.length == 1 && label.startsWith(targetLabel + '/') && __item(ids[0]).ancestors?.includes(targetLabel)).sort(
              (a, b) => a.length - b.length
            )[0] ?? tagChildLabels(targetLabel)[0]
          if (childLabel) {
            lastEditorChangeTime = 0 // force immediate update
            forceNewStateOnEditorChange = true // add to history like click-based nav
            onEditorChange(childLabel + ' ', true) // keep_times for consistency w/ mousedown w/ altKey:true
            // note since we are using onEditorChange, we need to handle scrolling as needed
            scrollToNewTarget()
            return
          }

          // if still no child found, search for "next" non-pinned item w/ unique label; "next" means that the label is not in editorChangesWithTimeKept, which contains all recent arrow-based (or alt-held) navigation that is considered less intentional and should not modify item times
          // const targetIndex = item(_item(targetLabel).id).index
          // nextTargetId = items.find(
          //   item =>
          //     item.index > targetIndex && !item.pinned && item.labelUnique && !editorChangesWithTimeKept.has(item.label)
          // )?.id
        }
      } else if (!editorText.trim()) {
        // if there is no active query, select first non-pinned item w/ unique label (if visible on page)
        nextTargetId = items.find(item => !item.pinned && item.labelUnique)?.id
      }
      if (nextTargetId) {
        let nextTarget = document.querySelector(`#super-container-${nextTargetId} mark.label`)
        if (nextTarget) {
          nextTarget.dispatchEvent(new MouseEvent('mousedown', { altKey: true }))
          return
        }
      }
      // attempt to click on a show toggle & scroll down if needed
      const showToggle = document.querySelector(`.toggle.show`)
      if (showToggle) {
        // if toggle is too far down, bring it to ~upper-middle of page, snapping to header
        // alternatively, we could toggle only if already visible, to avoid forcing a scroll too far down page
        const toggleTop = scrollTopOf(showToggle)
        if (toggleTop < scroller.scrollTop + visualViewport.height) showToggle.dispatchEvent(new Event('click'))
        // if (toggleTop > document.body.scrollTop + visualViewport.height - 200)
        //   scrollTo(Math.max(headerdiv.offsetTop, toggleTop - visualViewport.height / 4))
        // showToggle.dispatchEvent(new Event('click'))
        return
      }
    }
    // One hold of Option is one walk: Option+Down (Alt+ArrowDown alone) starts a time-ordered walk
    // from the uniquely labeled item the box names (or globally from an empty box) and walks on
    // without wrapping; Option+Up (Alt+ArrowUp alone) steps back through the active walk to its
    // start and stops there; Option+PageDown (Alt+PageDown alone) jumps straight to the oldest item
    // (or starts a walk there as the first key of a hold); Option+PageUp (Alt+PageUp alone) jumps
    // straight back to the start; releasing Option (onKeyUpCapture) or losing window focus
    // (endRecentWalk) ends the walk so the next hold starts fresh from what the box names, and none
    // of the four keys does anything else (the owner, 2026-11-24, 2026-11-26 and 2026-11-27)
    if (isRecentDownKey(key, e) || isRecentUpKey(key, e) || isRecentPageDownKey(key, e) || isRecentPageUpKey(key, e)) {
      e.preventDefault()
      const queryOf = chosen =>
        chosen.labelUnique && chosen.label ? (labelTextOf(chosen.labelText, chosen.label) || chosen.label) + ' ' : selectName(chosen)
      const hasUniqueLabel = (label: string) => idsFromLabel.get(label)?.length == 1
      const selectedId = (query: string) => _item(query.trim(), true /* silent */)?.id // what the box selects now (a walk goes on from its own last item alone)
      const applyWalkStep = (walk: RecentWalk) => {
        // a query still debouncing (a label typed within 500 ms with the MindBox focused) is settled first, as
        // typing is, so the jump is an entry of its own after it and Back returns to the label typed: applied
        // alone, the jump's query cancelled the typed one's, and where the box had shown that very item before
        // it wrote no entry at all (review 0 of option_down). a press that selects nothing writes nothing
        if (editorChangePending) {
          lastEditorChangeTime = 0 // disable debounce even if editor focused
          skipNarrationJump = true
          try {
            onEditorChange(editorText)
          } finally {
            skipNarrationJump = false
          }
        }
        recentWalk = walk // (after the settling, which ends a walk whose query the box no longer holds)
        textArea(-1)?.blur()
        lastEditorChangeTime = 0 // force immediate update
        forceNewStateOnEditorChange = true // add to history like click-based nav
        finalizeStateOnEditorChange = true // keep the step if the user types after it
        tick().then(() => editor.setSelection(editorText.length, editorText.length))
        onEditorChange(walk.query, true) // keep_times for consistency w/ mousedown w/ altKey:true
        // note since we are using onEditorChange, we need to handle scrolling as needed
        scrollToNewTarget()
      }
      if (isRecentDownKey(key, e)) {
        const { item: next, walk } = stepRecentWalk(items, editorText, recentWalk, queryOf, hasUniqueLabel, selectedId)
        if (next && walk) applyWalkStep(walk)
        else recentWalk = walk
      } else if (isRecentPageDownKey(key, e)) {
        const { item: oldest, walk } = jumpRecentWalkOldest(items, editorText, recentWalk, queryOf, hasUniqueLabel, selectedId)
        if (oldest && walk) applyWalkStep(walk)
        else recentWalk = walk
      } else if (isRecentUpKey(key, e)) {
        const { query, walk } = stepRecentWalkBack(items, editorText, recentWalk, queryOf, hasUniqueLabel, selectedId)
        if (query !== null && walk) applyWalkStep(walk)
        else recentWalk = walk
      } else {
        const { query, walk } = jumpRecentWalkStart(items, editorText, recentWalk, queryOf, hasUniqueLabel, selectedId)
        if (query !== null && walk) applyWalkStep(walk)
        else recentWalk = walk
      }
      return
    }
    // let unmodified ArrowUp select label on last context item (i.e. move up to parent)
    if (key == 'ArrowUp' && !modified) {
      // first attempt to click on top-most hide toggle, if any
      const hideToggle = document.querySelector(`.toggle.hide`)
      if (hideToggle) {
        hideToggle.dispatchEvent(new Event('click'))
        return
      }
      // see comments above about lastContext
      let lastContext = Array.from(document.querySelectorAll('.container.target_context'))
        .filter(e => Array.from(e.querySelectorAll('mark.selected:not(.deps-and-dependents *)')).some(isMarkWalkable))
        .sort((a, b) => item(b.getAttribute('data-item-id')).time - item(a.getAttribute('data-item-id')).time)[0]
      if (!lastContext && editorText.trim().match(/^#[^#\s]+$/)) {
        const targetLabel = editorText.trim().toLowerCase()
        const parentLabel = parentLabelOf(targetLabel) // the tag parent of a renamed node, else the textual parent
        // (the query can name an item that does not exist: a missing tag takes a click, and Down walks
        // onto one. there is no context to read then, and reading it threw: the way up is the shown
        // item above that lists the name, listingContainer, else the parent by name. a name that
        // several items carry has no context to read either, and keeps the parent by name alone)
        const exists = _exists(targetLabel, false /* allow_multiple */)
        const contextLabel = exists ? item(_item(targetLabel).id).contextLabel : null // closest ancestor label from context
        if (!_exists(targetLabel)) lastContext = listingContainer(targetLabel)
        if (lastContext) {
          // (the listing item of a name no item carries)
        } else if (parentLabel != targetLabel && _exists(parentLabel, false /* allow_multiple */)) {
          lastContext = _item(parentLabel).elem?.querySelector('.container')
          // if (!lastContext?.querySelector('mark.selected:not(.deps-and-dependents *)')) lastContext = null
          // THE PARENT OF A NAME NO ITEM CARRIES CAN BE OFF THE PAGE: it is no match of the query, so
          // the press before, which folds what the page had unfolded, folds it away, and without
          // its element this press fell through and cleared the box. go to it by its label, as
          // Down and the side arrows go to a child that has no mark
          if (!lastContext && !_exists(targetLabel)) {
            lastEditorChangeTime = 0 // force immediate update
            forceNewStateOnEditorChange = true // add to history like click-based nav
            onEditorChange(parentLabel + ' ', true) // keep_times for consistency w/ mousedown w/ altKey:true
            scrollToNewTarget()
            return
          }
        } else if (contextLabel) {
          lastContext = _item(contextLabel).elem?.querySelector('.container')
        }
      }
      if (lastContext) {
        lastContext.querySelector('mark.label')?.dispatchEvent(new MouseEvent('mousedown', { altKey: true }))
        // collapse any extra revealed items (e.g. session items) without hiding past hideIndexMinimal
        update_dom().then(() => {
          if (hideIndex > hideIndexMinimal) toggleItems(hideIndexMinimal)
        })
        return
      }
    }

    // delete target item with Cmd/Ctrl+Backspace/Delete; with Shift, the item AND every item under
    // it in the tree (deleteSubtree), confirmed as one batch (the owner's chat subtrees, 2026-10-02);
    // without Shift, ask in the app's modal if the item has descendants that would be left behind
    // if trimmed editor text matches a unique item, then delete that item
    if ((key == 'Backspace' || key == 'Delete') && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      if (deleteConfirmPending) return
      if (_exists(editorText.trim(), false /* allow_multiple */)) {
        const target = _item(editorText.trim())
        if (e.shiftKey) target.delete_subtree(true /* confirm the batch */)
        else {
          const descendants = subtreeDescendants(items[target.index])
          if (descendants.length) confirmDeleteWithDescendants(target.index, { descendants })
          else target.delete(false /* skip confirmation */)
        }
        return
      }
    }

    // unedit last edited item (if any) on unmodified (and so far unhandled) escape or backspace/delete/arrowup
    // if no edited items left, then clear editor (mindbox)
    // note Safari has a problem with Escape (but not say Backspace) propagating to auto-cancel window.confirm
    if ((key == 'Escape' || key == 'Backspace' || key == 'Delete' || key == 'ArrowUp') && !modified) {
      e.preventDefault()
      if (editingItems.length) {
        // unedit the last edited item
        const index = _.last(editingItems)
        onItemEditing(index, (items[index].editing = false), true /* cancelled */, false /* run */, e)
        return
      } else if (editorText) {
        hideIndex = hideIndexMinimal
        // this follows onTagClick behavior
        editorText = ''
        forceNewStateOnEditorChange = true // force new state
        // finalizeStateOnEditorChange = true; // finalize state
        lastEditorChangeTime = 0 // disable debounce even if editor focused
        onEditorChange(editorText)
        return
      }
    }

    // resume-edit items on Shift-(save shortcut)
    if (
      (key == 'KeyS' && (e.metaKey || e.ctrlKey) && e.shiftKey) ||
      (key == 'Enter' && (e.metaKey || e.ctrlKey) && e.shiftKey)
    ) {
      e.preventDefault()
      resumeLastEdit()
      return
    }

    // disable various "unfocused" item editor shortcuts, focus on editor instead
    if (focusedItem >= 0) return // already focused on an item

    // copy the target item's name with Cmd/Ctrl+C when nothing is selected (the owner, 2026-10-11): the item
    // the MindBox names, as its unique label (a tag, and a query) or `id:<saved id>` (a query; the local id of
    // an item created in this session is temporary, so an unlabeled item not yet saved copies nothing); a
    // selection anywhere keeps the native copy, and so does a focused input or editable element (an input
    // embedded in an item); Shift or Alt is not this shortcut (Shift+Cmd+C targets elements in Safari); an
    // editor's Cmd/Ctrl+C never reaches the window, since the Editor stops modified keys
    if (key == 'KeyC' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
      if (!document.getSelection()?.isCollapsed) return // a selection: the native copy
      const active = document.activeElement as HTMLElement | null
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active?.isContentEditable) return
      const name = editorText.trim()
      if (!_exists(name, false /* allow_multiple */)) return // no unique target: nothing to copy
      const target = item(_item(name).id)
      const copy = target.labelUnique ? target.labelText : target.savedId ? 'id:' + target.savedId : null
      if (!copy) return // an unlabeled item not yet saved: its id is this session's
      e.preventDefault()
      navigator.clipboard.writeText(copy).catch(error => console.error('copy failed', error))
      return
    }

    // Cmd/Ctrl+arrows with the page scrolled away from the top: only the scroll (with its history entry, so Back
    // returns to the position) and the MindBox focus; the expanded items are kept, unlike the reset
    // below (the owner's "just scroll+focus if not on top", 2026-10-03). At the top, as before
    if ((key == 'ArrowUp' || key == 'ArrowDown') && (e.metaKey || e.ctrlKey) && scrollToTopWithHistory()) {
      e.preventDefault()
      tick().then(() => textArea(-1).focus())
      return
    }
    if (
      (key == 'Enter' && (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey)) ||
      (key == 'KeyS' && (e.metaKey || e.ctrlKey)) ||
      (key == 'Slash' && (e.metaKey || e.ctrlKey)) ||
      (key == 'KeyI' && ((e.metaKey && e.shiftKey) || (e.ctrlKey && e.altKey))) ||
      key == 'ArrowUp' /*&& e.metaKey*/ ||
      (key == 'ArrowDown' && (e.metaKey || e.ctrlKey)) ||
      key == 'Backspace' ||
      key == 'Delete' ||
      key == 'Tab' ||
      key == 'Escape'
    ) {
      e.preventDefault()
      hideIndex = retreatHideIndex()
      hideIndexExpanded = false
      const createKey =
        (key == 'Enter' && (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey)) ||
        (key == 'KeyS' && (e.metaKey || e.ctrlKey))
      const creates = createKey || (key == 'KeyI' && ((e.metaKey && e.shiftKey) || (e.ctrlKey && e.altKey)))
      const createsEmptyEditor =
        createKey &&
        !fixed &&
        !editorText.trim() &&
        (e.metaKey ? 1 : 0) + (e.ctrlKey ? 1 : 0) + (e.altKey ? 1 : 0) < 2
      // scroll to header if necessary; for an unfocused empty-box create shortcut that directly
      // opens a new item's editor, onEditorDone itself focuses and scrolls once to the new editor
      // (avoiding a scroll-to-header -> scroll-to-editor yoyo when pinned items sit above it).
      // every other path (commands, fixed/shared views, unnamed-id prompts, 2-modifier non-editing
      // creates) keeps the header scroll and MindBox focus
      if (!createsEmptyEditor) {
        if (!scrolledToTop()) {
          if (!creates) noteReaderScroll()
          scrollTo(pageTop())
        }
        tick().then(() => textArea(-1).focus())
      }

      // create/run new item on create/save shortcuts
      if (createKey) {
        onEditorDone(editorText, e, false, e.metaKey || e.ctrlKey /*run*/)
      }

      // create new image item on image shortcut (Shift+Cmd+I, or Ctrl+Alt+I)
      if (key == 'KeyI' && ((e.metaKey && e.shiftKey) || (e.ctrlKey && e.altKey))) {
        editor.insertImages(true)
      }
    }

    // forward unhandled key to window._on_key
    if (window['_on_key']) window['_on_key'](key, e)
  }

  function endRecentWalk() {
    recentWalk = null
  }

  // capture-phase keyup on window: sees Option release wherever focus sits (body, MindBox, item
  // editor, modal, or a widget that stops keyup propagation) without altering keyup dispatch
  function onKeyUpCapture(e: KeyboardEvent) {
    if (!recentWalk) return
    const key = eventKey(e) // physical code, except a character on a remapped keycode
    if (key && isRecentWalkEndKey(key, e)) endRecentWalk()
  }

  function onKeyUp(e: KeyboardEvent) {
    const key = eventKey(e) // physical code, except a character on a remapped keycode
    if (!key) return // can be empty for pencil input on ios
    // console.debug("window.onKeyUp:", e, key)
    e.stopPropagation()
    e.preventDefault()
  }

  function onFocused() {
    // invoke _on_focus() on all listener items
    items.forEach(item => {
      if (!item.listen) return // must be listener
      if (!itemDefinesFunction(item, '_on_focus')) return
      Promise.resolve(
        _item(item.id).eval(`_on_focus()`, {
          trigger: 'listen',
          async: item.deepasync, // run async if item is async or has async deps
          async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
        })
      ).catch(e => {}) // already logged
    })

    // update instance immediately (vs wait up to 60s) on focus
    // allows background instances to react to focus events across all instances
    updateInstance()
  }

  let lastFocusedElem
  // clears a remembered MindBox across desktop restoreFocus and mobile/tablet checkFocus/focus
  function forgetMindboxRestore() {
    const box = textArea(-1)
    if (box && lastFocusedElem === box) lastFocusedElem = null
  }
  let restoreFocusTimer = null // the delayed restore below, pending since the last window focus
  // completes a pending window-focus restore (from the 250 ms timer, or early in onKeyDownCapture with
  // keepWait=true); when keepWait is true and a visible or pending dialog blocks a background element,
  // keeps the timer and remembered element armed so closing the dialog within 250 ms still restores
  function restoreFocus(keepWait = false): HTMLElement | null {
    const elem = lastFocusedElem
    // do not refocus an element behind a visible or pending dialog (a control inside an active dialog still restores)
    const modalOpen = modal?.visible()
    const blockedByDialog = !((!modalOpen && !deleteConfirmPending) || (modalOpen && modal.contains(elem)))
    if (keepWait && blockedByDialog) return null
    clearTimeout(restoreFocusTimer)
    restoreFocusTimer = null
    lastFocusedElem = null
    if (!elem || elem == document.body || (document.activeElement && document.activeElement != document.body))
      return null
    if (!blockedByDialog) {
      elem.focus({ preventScroll: true })
      if (document.activeElement === elem) return elem
    }
    return null
  }
  let pendingFocus: PendingFocus | null = null
  function completePendingFocus() {
    if (!pendingFocus) return
    const next = consumePendingFocus(pendingFocus, {
      hasFocus: document.hasFocus(),
      now: Date.now(),
      currentIndex: getGlobalFocusIndex(),
    })
    pendingFocus = next.state
    if (next.claim) focus({ restore: false, reconcile: true })
  }
  function requestAppFocus() {
    pendingFocus = null
    if (document.hasFocus()) {
      focus({ restore: false, reconcile: true })
      return
    }
    if (!initialized || (!ios && !android)) return
    pendingFocus = createPendingFocus(Date.now(), getGlobalFocusIndex())
  }

  function onFocus(e?: Event) {
    if (pageReturn.hasPendingHide() && e?.type == 'focus') pageReturn.onReturn('focus')
    // NOTE: on ios (also android presumably), windows do not defocus when switching among split-screen windows
    if (ios || android) {
      if (e?.type == 'focus') completePendingFocus()
      return // focus handled in focus/checkFocus below
    }
    const was_focused = focused
    focused = document.hasFocus()
    // note focused element is not always restored as expected, so we restore manually on re-focus
    if (!focused && was_focused) {
      noteFocusLoss(scrollFocus)
      // a restore still pending from the last focus (a focus and a blur within its delay) is dropped: a
      // focus into a page without the system focus is silent (no event), so the element it focused
      // stayed active and, a textarea, visible behind the unfocused paint (the editor lane's system-blur
      // row under the full gate, 2026-10-28); its element stays recorded for the next focus unless
      // something else took the focus meanwhile
      const active = document.activeElement
      if (!restoreFocusTimer || (active && active != document.body)) lastFocusedElem = active
      clearTimeout(restoreFocusTimer)
      restoreFocusTimer = null
    }
    // note focus_time tracks interactions beyond focused=true
    if (focused) {
      focus_time = instance.focus_time = Date.now()
      primary = !instancesStopped // proactively mark self primary until global snapshot
    }
    if (focused && !was_focused) {
      onFocused() // handle change to focused=true
      // note delayed dispatch seems necessary in case there is a pending click that will update focus, e.g. when clicking inside editor after a find-on-page that temporarily removes focus from the page (to the browser)
      // the wait ends early on the first keydown (onKeyDownCapture -> restoreFocus) so overlay pastes and fast typing land in the editor
      // the restore keeps the caret only: a native focus scrolls the element into view (centered), which
      // threw away the scroll position of a page scrolled with the caret in the MindBox (2026-09-28)
      clearTimeout(restoreFocusTimer)
      restoreFocusTimer = setTimeout(() => restoreFocus(), 250)
    }
    // retreat to minimal hide index when window is defocused
    // if (was_focused && !focused) hideIndex = hideIndexMinimal;
  }

  // global focus index is the one stored in local storage, or in focus hidden item as fallback
  let focusIndex // local focus index updated in focus()
  let onStorageFired = false
  function getGlobalFocusIndex() {
    let index = parseInt(localStorage.getItem('mindpage_focus_index')) || 0
    if (!onStorageFired && !anonymous) {
      const focusItem = hiddenItemsByName.get('focus')?.item
      if (focusItem?.index > index) return focusItem.index
    }
    return index
  }
  function setGlobalFocusIndex(index) {
    localStorage.setItem('mindpage_focus_index', index.toString())
    if (!onStorageFired && !anonymous) saveHiddenItem('focus', { index })
  }

  function focus({ restore = true, reconcile = false } = {}) {
    if (!document.hasFocus()) return // decline focus (and updating focus_time) unless document has focus
    pendingFocus = null
    focus_time = instance.focus_time = Date.now() // note focus_time tracks interactions beyond focused=true
    primary = !instancesStopped // proactively mark self primary until global snapshot
    if (!ios && !android) {
      onFocus() // focus based on document.hasFocus()
      return
    }
    if (focused && !reconcile) return // already focused (only explicit notification claims reconcile a stale index)
    if (!initialized) return // decline focus until initialized
    const globalFocusIndex = getGlobalFocusIndex()
    if (!shouldClaimFocus({ focused, localIndex: focusIndex ?? 0, globalIndex: globalFocusIndex, reconcile })) return
    // NOTE: we ensure focus index increments are global by taking a max with Date.now()
    focusIndex = Math.max(globalFocusIndex + 1, Date.now())
    setGlobalFocusIndex(focusIndex)
    focused = true
    onFocused() // handle change to focused=true
    // see comment below; for cmd-tilde this works with an additional touch or keydown, but it does NOT allow single-touch switching, even if dispatched, and even if we disable touchstart/mousedown events and also focus on their targets below
    if (restore && lastFocusedElem && (!document.activeElement || document.activeElement == document.body) && (!modal?.visible() || modal.contains(lastFocusedElem))) lastFocusedElem.focus({ preventScroll: true })
    lastFocusedElem = null
  }

  function checkFocus() {
    if (!ios && !android) return // focus handled in onFocus above
    if (!pendingFocus && !focused) return // nothing armed and not focused
    if (!initialized) return // decline focus changes until initialized
    const globalFocusIndex = getGlobalFocusIndex()
    if (isPendingFocusStale(pendingFocus, globalFocusIndex)) pendingFocus = null
    if (!focused) return // not focused
    if (focusIndex == globalFocusIndex) return // focus is fine
    if (focusIndex > globalFocusIndex) {
      // should not happen since localStorage is always incremented together with focusIndex
      // could indicate some sort of external manipulation of localStorage
      console.error('focus index is ahead of stored global index')
      return
    }
    focused = false
    noteFocusLoss(scrollFocus)
    endRecentWalk()
    // hideIndex = hideIndexMinimal;
    // NOTE: blurring on defocus enables touch-to-focus-on-other-window on ipad, which seems to require the original window to not have focus (double tap is needed if first tap is to blur), but also inhibits cmd-tilde switching on ipad (since blurring means there is nothing to switch back to), which is particularly problematic as this switching seems to be undetectable (see comments in onEditorFocus) -- we are able to work around this by restoring focus on last blurred element but an additional touch or keydown (e.g. Shift or Alt) is still needed (true regardless of whether we blur on defocus or not)
    lastFocusedElem = document.activeElement as HTMLElement
    lastFocusedElem?.blur()
  }

  // the adoption merge for registration paths, OWNED BY THE CONTROLLER (round 35): it rebases the
  // projection from the immutable local-intent baseline when the name owes one, merges the found
  // state underneath, and publishes the exact result to the owner as a clone. registration paths
  // must not merge into a possibly stale projection themselves — mergeUnseen never overwrites a
  // filled-in key, so that kept a replaced document's values
  // `: undefined` is the contract registerHidden requires (see its mergeAdopted dep): the merge is
  // consumed synchronously inside the commit turn, and `void` would accept an async one
  const mergeAdoptedStore = (pending, found): undefined => hiddenPersistence.mergeAdopted(pending, found)

  // parses one hidden document into a wrapper, QUARANTINING anything unusable (unparseable text
  // or a missing/non-string name) exactly as initialization does: an invalid record is reported
  // and never indexed — a partially indexed wrapper made later application throw, and a wrapper
  // with an undefined name made cleanup throw AFTER authority was already granted
  // parses one hidden document's plaintext wrapper; malformed records are quarantined
  function parseHiddenWrapper(id, text) {
    try {
      const wrapper = Object.assign(JSON.parse(text), { id })
      if (typeof wrapper.name != 'string' || !wrapper.name) throw new Error('missing name')
      return wrapper
    } catch (e) {
      console.warn('quarantining malformed hidden item (unparseable; not indexed, not deleted)', id, e)
      hiddenItemsInvalid?.push({ wrapper: { id, name: '' }, reason: 'malformed' })
      return null
    }
  }


  // NOTE the post-prompt registration helper is gone: that path now takes one fresh
  // candidate-keyed scan (see getSecretPhrase) whose rows are already purely classified, so it
  // registers them directly rather than routing plaintext back through the effectful
  // parseHiddenWrapper — which logs and quarantines, and has no business doing either mid-scan

  // persistence runs through the per-name controller (src/hidden_persistence.ts, matrix-tested):
  // writes for a name are serialized, settlement goes through the index transitions, and an
  // unconfirmed create re-confirms the hidden index against the server first (failing closed on
  // any hidden-document error — a partial index must never lead to a duplicate document)
  // the owner-store publication seam (src/hidden_publish.ts): the controller and startup paths
  // that publish a store to its owner go through this one composition, and the delivery handler
  // takes its dependent-invalidation pass from it (keeping its own changed-state assignment), so
  // a changed store re-renders the owner AND the items that embed it — dependent invalidation
  // otherwise keys off item text hashes, which a store lacks. the adapters: local ids, the applied
  // hidden index, the owner's in-memory store, its transitive dependents, and the keyed
  // force-render invalidation
  const storePublisher = createStorePublisher({
    exists: (id: string) => _exists(id),
    localId: (savedId: string) => tempIdFromSavedId.get(savedId) ?? savedId,
    applied: (name: string) => hiddenItemsByName.get(name)?.item,
    current: (id: string) => item(id).global_store,
    assign: (id: string, state: unknown) => void (item(id).global_store = state),
    dependents: (id: string): readonly string[] => item(id).dependents ?? [],
    invalidate: (id: string) => _item(id).invalidate_elem_cache({ force_render: true }),
    equal: (a: unknown, b: unknown) => _.isEqual(a, b),
    clone: (state: unknown) => _.cloneDeep(state),
    readonly: () => readonly,
    foreignKeys: (name: string) => foreignStoreKeys(name),
  })

  // top-level store keys another writer owns: the vault bridge's `_agent` (its task projection,
  // design notes/design/mind_task_agents.md 3.4) and `_task_chat` (a task chat's snapshots, design
  // notes/design/mind_task_chat.md 2.4). a local save carries the latest applied value of these
  // keys, never this tab's copy (see foreignKeys in hidden_persistence.ts)
  const FOREIGN_STORE_KEYS = ['_agent', '_task_chat']
  const foreignStoreKeys = (name: string) => (name.startsWith('global_store_') ? FOREIGN_STORE_KEYS : [])
  const hiddenPersistence = createHiddenPersistence({
    index: hiddenIndex,
    foreignKeys: foreignStoreKeys,
    encryptState: state => encryptItem(state),
    // the v1 publication fence at the hidden enqueue seam (stage 3, review 92 §2)
    beforeWrite: data => fenceV1Item(data),
    // acquired BEFORE a payload is built, so a phrase prompt (which can register hidden
    // documents, introducing a lower-id record) cannot invalidate a target chosen before it.
    // this is the SAME single-flight acquisition every other consumer uses (acquireV0Secret —
    // review 85 §2.7): two name chains arriving together join one prompt, and a REJECTED prompt
    // clears its own slot instead of replaying the rejection on every hidden retry
    acquireSecret: async () => {
      if (anonymous) return
      await acquireV0Secret(true /* new_phrase */)
    },
    // a settled permission/validation failure means the change is NOT saved, while `owes()` is a
    // boolean and `isSaving(name)` has already cleared — so without this the only trace was a
    // console line, with owner notifications suppressed indefinitely behind the retained record
    armEcho: (id, cipher) => hiddenIngress.armEcho(id, cipher),
    notifyFailure: (name, error) => {
      const owner = name.match(/^global_store_(.+)$/)?.[1] ?? name
      // GUARDED formatter: `error` is an arbitrary thrown value. String(Symbol) is fine — the
      // real hazards are TEMPLATE INTERPOLATION of a Symbol (which throws) and hostile coercion
      // (a `message` getter or toString that throws), either of which would let save() escape
      // synchronously despite its contract (rounds 38-39)
      let detail = 'unknown error'
      try {
        detail = String((error as any)?.message ?? error)
      } catch {}
      faultNotes.note(faultToken('dlg:save-hidden', error))
      _modal_alert(`Could not save hidden state for ${owner}: ${detail}`)
    },
    // while a name owes a change, deliveries do not touch the owner's copy (see owes()); this
    // puts it back in step once the change settles, so the owner cannot be left behind
    // the applied index over the owner's copy, cloned only when it differs; a changed publication
    // re-renders the owner AND its dependents (see storePublisher)
    reconcileOwner: name => storePublisher.reconcileOwner(name),
    // an ordinary queued update. no revision field and no compare-and-set: firestore transactions
    // fail outright offline (they never reach the durable queue), and an advisory client-written
    // revision has the costs of a protocol with none of its guarantees — an offline client can
    // lower it, no rule enforces the increment, and equal revisions carry no order. ordering
    // comes from firestore itself, which delivers a document's changes in commit order; the
    // controller only has to recognize the echoes of writes it issued
    // NO frontier wait: the exact echo waiter answers precisely what the deleted snapshot
    // make LIKELY. every hidden write paid a macrotask plus the whole snapshot tail for a guess
    updateDoc: (id, data) => updateDoc(doc(getFirestore(firebase), 'items', id), data),
    // the plaintext user field is required for creates (see firestore rules); updates keep it
    createDoc: (id, data) => setDoc(doc(getFirestore(firebase), 'items', id), { ...data, user: user.uid }),
    newDocId: () => doc(collection(getFirestore(firebase), 'items')).id,
    // the coordinator's global gate and per-id receipt frontier: every writer staleness check
    // reads these instead of the listener's own receipt map
    gate: () => hiddenIngress.gate(),
    receiptFrontier: id => hiddenIngress.receiptFrontier(id),
    // the level-triggered wakes: a writer waits on a real coordinator transition instead of
    // polling, and a BLOCKED gate is reported once rather than retried forever
    whenActionable: () => hiddenIngress.whenActionable(),
    whenWritable: () => hiddenIngress.whenWritable(),
    knownOwner: name => storePublisher.knownOwner(name),
    noteOwner: (name, state, readOnly, normalized) => storePublisher.noteOwner(name, state, readOnly, normalized),
    fillDefaults: (target, found) => void _.defaultsDeep(target, found),
    // no cloneDeep: the controller clones at its boundary (see mergeAdopted/cloneState), so
    // `state` is already this call's private copy — a second full-state clone per publication
    // bought nothing (round 38). a changed publication re-renders the owner AND its dependents
    // (see storePublisher); an unchanged one assigns nothing (unless forced for rollback)
    syncOwner: (name, state, force): undefined => void storePublisher.syncOwner(name, state, force),
    invalidateAuthority: reason => revokeHiddenAuthority(reason),
    // ONE fresh complete hidden read for `name`, through the serialized corpus seam. the ADAPTER
    // fetches, decrypts and purely classifies; the CONTROLLER commits synchronously inside this
    // same turn (see the confirmTarget dep). the full-account query is unavoidable — names live
    // inside the ciphertext — and is deliberately NOT shared between callers: a create for B could
    // otherwise join a query fixed BEFORE B's record was committed, be told the name was free, and
    // duplicate it
    confirmTarget: async (name, hooks) => {
      return hiddenCorpus.run(async run => {
        // GATE CHECK ONE, after the corpus predecessor. a cheap early return: a delivery pending
        // by now already makes the server query and full-account decrypt unusable
        if (hiddenIngress.gate() != 'writable') return { kind: 'inconclusive' as const }
        // the read-start proof, captured immediately before the query
        const readMarker = hooks.captureReadMarker()
        // THE ONE SHARED SCAN (src/hidden_scan.ts): bounded prefix, raw membership, grouped
        // intersections, fail-closed classification and normalization. it owns prefix closure on
        // every outcome, one point read per unique id, and the historical admitted fact below
        const scan = await scanHiddenDocuments(hiddenScanDeps(run))
        // an ADMITTED intersection is owned by its real delivery, and this is a HISTORICAL fact,
        // not a gate reading: the gate is a CURRENT level, so a delivery that finished before gate
        // check two would leave it writable and let this older query answer commit over the newer
        // application
        if (scan.admittedIds.length) return { kind: 'inconclusive' as const }
        // ---- from here to the commit is ONE synchronous turn ----
        // GATE CHECK TWO, immediately before the commit: nothing can open between them
        if (hiddenIngress.gate() != 'writable') return { kind: 'inconclusive' as const }
        const index = hiddenIndex()
        const applied = new Map(scan.apply.map(row => [row.id, row]))
        const answer = new Map(
          scan.rawIds.map(id => {
            const row = applied.get(id)
            return [
              id,
              row
                ? // ELIGIBILITY from the CURRENT quarantine set, in this turn: that is the state
                  // whose registration is about to run
                  {
                    id,
                    kind: 'hidden' as const,
                    name: row.name,
                    wrapper: row.wrapper as HiddenWrapper,
                    eligible: !isQuarantined(index, id),
                  }
                : // suppressed by a fresh point answer, or simply not hidden: either way this id
                  // is not part of any hidden name any more
                  { id, kind: 'absent' as const },
            ]
          })
        )
        // ONLY the synchronous commit is wrapped. once it begins mutating -- removal, pointer
        // clearing, baseline publication, visible removal, registration, rebase, owner publication
        // -- a throw leaves a PARTIALLY MUTATED index, and the writer would see an ordinary build
        // failure while ingress stayed live and queued corpus turns kept running. that is exactly
        // what the active-cause channel exists for, and until now nothing supplied it.
        // fetch/decode/classification failures stay OUTSIDE: they happen before any mutation and
        // must reject normally without stopping the page
        // VERBATIM: translating to a two-value string forced the controller to capture
        // requiredMarker through mutable closure state, and a direct bypass then carried no proof
        // at all. commitOrStop owns the fatal boundary (see src/hidden_corpus.ts): the exact value
        // is rethrown so this active operation keeps its own error
        return commitOrStop(
          () => hooks.commit(answer, readMarker),
          active => stopIngress('hidden corpus commit failed', active)
        )
      })
    },
    // the visible-to-hidden discriminator prelude plus EXACTLY ONE registerHidden, whose first
    // eligible registration performs the single rebase/adoption/publication. notification-free:
    // confirmation runs for an owed name, and a live delivery keeps its own notification
    registerTargetRow: (wrapper, mergeAdoptedFor) => {
      removeVisibleForHiddenId(wrapper.id)
      registerHidden(hiddenIndex(), wrapper, mergeAdoptedFor)
      return undefined
    },
    newTempId: () => (Date.now() + sessionCounter++).toString(),
    readonly: () => readonly,
    // a FIXED page has no full-account listener keeping the hidden index current, so an update
    // must confirm its target the same way a create does
    confirmsUpdates: fixed,
  })

  // the ONE definition of what counts as an input block. the runnable flag (which shows the run
  // button) and the installed-item run path (which copies the blocks) both use it: when they
  // disagreed, an item could be marked runnable while the run path matched nothing, and the
  // resulting null match threw an uncaught TypeError on every click
  function inputBlockRegExp() {
    return blockRegExp('\\S+_input(?:_hidden|_removed)? *')
  }

  // returns false when the save was REJECTED (non-JSON state). the CONTROLLER settles the
  // rejection itself (it rolls the owner back through syncOwner); false only tells the caller to
  // stop its post-acceptance effects for a value that was never accepted
  function saveHiddenItem(name, item) {
    if (!initialized) throw new Error('saveHiddenItem called before initialized')
    if (anonymous) throw new Error('saveHiddenItem called on anonymous account')
    return hiddenPersistence.save(name, item)
  }

  // the TASK COMMAND enqueue (vault design notes/design/mind_task_agents.md, 2.2 and 3.1): ONE
  // immutable encrypted hidden document per owner gesture, created at a fresh id (or the
  // caller's id on a retry) with the SAME payload shape, encryption and publication fence as
  // every hidden store write, but NEVER through the per-name persistence controller: a command
  // is not a named state that adoption, merging or a later save may replace, and its wrapper
  // name (`task_command_<id>`) is unique by construction. the write reaches the SDK's durable
  // queue at once (an offline device's create waits for its reconnect); `written` settles on
  // the server's acknowledgment or a terminal failure, so the caller (the todoer) can keep or
  // clear its pending overlay and report. the size gate is the agreed app-side bound: the
  // bridge WRITER's stored-size cap on a ciphertext (vault lib/mindpage_publisher.py
  // MAX_STORED_BYTES; its reader imposes none), enforced HERE before anything is written and
  // reported to the owner
  const HIDDEN_DOCUMENT_CAP = 262144
  async function enqueueHiddenDocument(name, item, id = null) {
    if (!initialized) throw new Error('enqueueHiddenDocument called before initialized')
    if (anonymous) throw new Error('enqueueHiddenDocument called on anonymous account')
    if (typeof name != 'string' || !name) throw new Error('enqueueHiddenDocument: name required')
    if (id != null && (typeof id != 'string' || !id)) throw new Error('enqueueHiddenDocument: invalid id')
    const hold = deleteHolds.beginCommand()
    try {
      const text = JSON.stringify({ name, item })
      await acquireV0Secret(true /* new_phrase */)
      const data = await encryptItem({ hidden: true, time: Date.now(), attr: null, text })
      if (typeof data.cipher != 'string') throw new Error('enqueueHiddenDocument: document not encrypted')
      if (new TextEncoder().encode(data.cipher).length > HIDDEN_DOCUMENT_CAP)
        throw new Error(`document too large (over ${HIDDEN_DOCUMENT_CAP} encrypted bytes)`)
      fenceV1Item(data)
      if (!hold.isLive() || !user?.uid) throw new Error('enqueueHiddenDocument: superseded')
      const db = getFirestore(firebase)
      const docId = id ?? doc(collection(db, 'items')).id
      // setDoc AT the id: a retry with the same id after a terminal failure rewrites that document
      // instead of creating a second one; the plaintext user field is required for creates
      const written = setDoc(doc(db, 'items', docId), { ...data, user: user.uid })
      hold.arm(db, written)
      return { id: docId, written }
    } catch (e) {
      hold.cancel()
      throw e
    }
  }

  function hiddenItemChangedRemotely(name, change_type) {
    // check window focus if "focus" hidden item is changed (added, modified, or removed)
    if (name == 'focus') {
      checkFocus()
      return
    }

    // re-render local item for which global_store_<id> is changed remotely
    if (name.match(/^global_store_/)) {
      let id = name.replace(/^global_store_/, '')
      // warn if owner <id> (always saved_id for global_store) is missing locally
      // note owner item (not the hidden item itself) can be under temp id locally
      // also item should exist before its global_store does
      id = tempIdFromSavedId.get(id) ?? id
      if (!_exists(id)) {
        // a REMOVED store whose item is gone is what deleteItem's cascade (in this tab or in
        // another) and /_gc leave behind them: nothing to say (the applied change is logged like
        // any other). a store added or modified for a missing item still warns
        if (change_type == 'removed') storePublisher.forgetOwner(name)
        else console.warn(`missing local item for remote-${change_type} hidden item ${name}`)
        return
      }
      // the owner's dependents re-render for EVERY applied delivery, before the two early returns
      // below: a local save invalidates only the owner (save_global_store), so its own echo (equal
      // to the owner's remembered baseline) or a foreign delivery while that save is owed would
      // otherwise leave an item that embeds the owner rendered from a stale cache. one pass, once
      storePublisher.deliver(id)
      // every delivery is applied now, INCLUDING the echo of this tab's own write (see
      // isOwnPendingChange). so "changed remotely" is decided against the remembered owner
      // baseline, not the delivery itself: an echo that matches what this tab last accepted or
      // published changes nothing and must not clobber a newer unsaved edit or fire the callback.
      // a NEWER local change for this name is still queued: the delivery has been applied to the
      // index, but copying it onto the owner and announcing it as a remote change would roll the
      // owner backwards — and a handler that reacts by saving would then persist that older
      // state over the queued one. the owner is synchronized when the queued change executes
      if (hiddenPersistence.owes(name)) {
        // ... except the FOREIGN keys (another writer's, e.g. the bridge's `_agent`, `_task_chat`):
        // the owner's copy of those is never newer than the delivery, so both owner and remembered
        // baseline take them now (no callback: the owner's own change is still the one it will
        // announce), the owed save carries them, and a render that reads them is invalidated
        const delivered = hiddenItemsByName.get(name)?.item ?? {}
        if (storePublisher.overlayForeign(name, delivered))
          _item(id).invalidate_elem_cache({ force_render: true })
        return
      }
      if (!storePublisher.applyDelivery(name)) return // equal to remembered baseline

      // invoke _on_global_store_change(id, true) on all listener (or self) items
      // NOTE: "deletions" of hidden item correspond to a change to empty store {}
      // the OWNER's handler can take the render over: a synchronous `true` says it updated the
      // item's rendering in place (an element it holds rewritten, as #vault's tables), and the
      // forced re-render below is skipped; that re-render replaces the item's DOM and runs its
      // scripts only afterwards, so an item that fills its elements by script collapsed for a
      // frame at every delivery. any other value, a promise (an async item's handler), a
      // listener's result, or a throw leaves the re-render as it was; a local save opts out
      // through save_global_store({ invalidate_elem_cache: false }) instead
      let rendered = false
      items.forEach(item => {
        if (!item.listen && item.id != id) return // must be listener or self
        if (!itemDefinesFunction(item, '_on_global_store_change')) return
        const result = _item(item.id).eval(`_on_global_store_change('${id}',true)`, {
          trigger: item.listen ? 'listen' : 'change',
          async: item.deepasync, // run async if item is async or has async deps
          async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
        })
        if (item.id == id && result === true) rendered = true
        Promise.resolve(result).catch(e => {}) // already logged
      })

      // invalidate element cache and force re-render, unless the owner rendered the change itself
      if (!rendered) _item(id).invalidate_elem_cache({ force_render: true })
      return
    }
  }

  function itemAttrChanged(id, remote) {
    // invoke _on_attr_change(id, remote) on all listener (or self) items
    items.forEach(item => {
      if (!item.listen && item.id != id) return // must be listener or self
      // GENUINELY non-throwing per listener, itemDefinesFunction included (round 36): the .catch
      // covers only rejections, so any synchronous throw aborted the remaining listeners and
      // escaped into the caller. with this boundary, an exception reaching reconciliation can only
      // come from LATER work — which is what lets the retry decide from live attributes (the hook
      // phase was entered) instead of a restored witness that would rerun a SUCCEEDED hook
      try {
        if (!itemDefinesFunction(item, '_on_attr_change')) return
        Promise.resolve(
          _item(item.id).eval(`_on_attr_change('${id}', ${remote})`, {
            trigger: item.listen ? 'listen' : 'change',
            async: item.deepasync, // run async if item is async or has async deps
            async_simple: true, // use simple wrapper (e.g. no output/logging into item) if async
          })
        ).catch(e => {}) // already logged
      } catch (e) {
        console.error(`_on_attr_change failed for item ${item.id}:`, e)
      }
    })
  }

  function onTouchStart(e) {
    // if no focus, ignore event and let checkFocus recover focus
    // if (!focused) {
    //   e.preventDefault();
    //   e.stopPropagation();
    // }
    if ((!ios && !android) || focusInputActive()) focus() // ensure focus
    // e.target.focus();
  }

  function onMouseDown(e) {
    onTouchStart(e) // handle like touchstart
  }

  let bareScriptErrors = 0
  // redirect window.onerror to console.error (or alert if .console not set up yet)
  function onError(e) {
    if (!consolediv) return // can happen during login process
    // cross-origin script errors without CORS arrive masked as a bare 'Script error.' (no file,
    // line or error object); count them and warn quietly at 1, 10, 100 and 1000 instead of
    // logging console.error or opening a modal while the spinner is up
    if (e?.type == 'error' && e.message === 'Script error.' && !e.filename && !e.lineno && !e.error) {
      bareScriptErrors++
      if (bareScriptErrors == 1 || bareScriptErrors == 10 || bareScriptErrors == 100 || bareScriptErrors == 1000)
        console.warn(
          `${bareScriptErrors} script error${bareScriptErrors == 1 ? '' : 's'} w/o details so far, from a script outside this page (the browser's own, an extension, or a library loaded w/o crossorigin)`,
        )
      return
    }
    let msg = errorMessage(e)
    console.error(msg)
    // if spinner is active (condition mirrors svelte {#if ...} block below), show error using alert
    if (!user || !initialized || !headerScrolled || renderingVisibleItems || signingIn || signingOut) { faultNotes.note(faultToken('dlg:rejection', e)); _modal(msg) }
  }
  // wrap fetch to throw exceptions on HTTP errors, since they (unlike XMLHTTPRequest) do not throw exceptions or even log to console using console.error (since they also do not show up in mindpage console)
  if (isClient) {
    const _fetch = window.fetch
    const usingEmulators = isEmulatorLocation(location.hostname, location.port)
    window.fetch = async function (input, init, ...rest) {
      // snapshot target URL and effective method before awaiting _fetch so a mutable URL cannot
      // shift mid-flight, and share the parsed target with proxySecretFor
      const target = parseFetchTarget(input, location.href)
      const method = resolveFetchMethod(input, init)
      const authEndpoint = matchAuthRefusalTarget(target, method, usingEmulators)
      const authReqBody = authEndpoint === 'token' && typeof init?.body === 'string' ? init.body : null
      // the local proxy's per-host secret rides every same-origin /proxy/ request (vault design
      // mind_task_agents 9.9; provisioned once per browser profile by /_proxy_secret); a request
      // to anything else is untouched
      const secret = proxySecretFor(target)
      if (secret) {
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
        headers.set(PROXY_OPT_IN_HEADER, secret)
        init = { ...init, headers }
      }
      let traceReq: WakeTraceFetchHandle | null = null
      try {
        traceReq = wakeTrace?.onFetchStart(target, method, usingEmulators) ?? null
      } catch {}
      let trialReq: WakeTrialFetchHandle | null = null
      try {
        trialReq = wakeTrial?.onFetchStart(target, method, usingEmulators) ?? null
      } catch {}
      let resp: Response
      try {
        resp = await _fetch(input, init, ...rest)
      } catch (err) {
        try {
          traceReq?.onReject()
        } catch {}
        throw err
      }
      try {
        traceReq?.onResponse(resp.status)
      } catch {}
      if (!resp.ok) {
        // pass through an unread HTTP 400 on the initial Firestore WebChannel backchannel (AID=0)
        // so WebChannel reopens a dead brand-new SID immediately instead of retrying for 15-45 s;
        // narrow Auth 400 invalidations are checked below; everything else stays thrown
        if (shouldPassThroughFetchError(target, method, resp.status, usingEmulators)) return resp
        let passTrial = false
        try {
          passTrial = trialReq?.onResponse(resp) === true
        } catch {}
        if (passTrial) return resp
        if (authEndpoint && resp.status === 400) {
          const authResp = await maybePassThroughAuthRefusal(resp, authEndpoint, authReqBody, () => {
            const u = getAuth(firebase).currentUser
            return u ? u.refreshToken : null
          })
          if (authResp) return authResp
          throw _.assign(new Error(`fetch failed: ${resp.status} (${resp.statusText})`), { resp, body: '' })
        }
        let body = '(no body)'
        try {
          body = await resp.text()
        } catch {}
        // note we attach resp and body to thrown error
        throw _.assign(new Error(`fetch failed: ${resp.status} (${resp.statusText}); ` + body), { resp, body })
      }
      return resp
    }
  }
  // the provisioned proxy secret when `target` names a same-origin /proxy/ url, else null
  function proxySecretFor(target) {
    if (!target) return null
    // the proxy, and the localhost-only routes that serve host files (the same secret)
    const local = /^\/(?:proxy|file|file_abs|watch)\//.test(target.pathname)
    if (target.origin != location.origin || !local) return null
    return localStorage.getItem(PROXY_SECRET_STORAGE_KEY) || null
  }
  // set up firebase log handler to count firebase errors (client only)
  // hold a (shared) web lock for the lifetime of this tab, released on close or reload, so that
  // participating tabs or windows of this origin (sharing its Web Locks scope) can be sampled via
  // navigator.locks.query() (e.g. before clearing the local firestore cache in /_clear_cache, which
  // shuts them down). A lock snapshot can be stale when it arrives, covers only participating
  // windows of this origin, and cannot certify that this window was alone without interruption.
  const tab_lock = isClient ? `${SERVER_CHECK_TAB_LOCK_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2)}` : ''
  if (isClient && navigator.locks)
    navigator.locks.request(tab_lock, { mode: 'shared' }, () => new Promise(() => {})) // held until unload
  async function queryTabLocks(): Promise<TabLockSnapshot | null> {
    if (!navigator.locks?.query) return null
    try {
      return wakeNudgeTabLockCounts(await navigator.locks.query(), tab_lock)
    } catch {
      return null
    }
  }
  async function queryPeerLocks(): Promise<ServerCheckPeersState> {
    if (!navigator.locks?.query) return 'unknown'
    try {
      return serverCheckPeersFromLocks(await navigator.locks.query(), tab_lock)
    } catch {
      return 'unknown'
    }
  }
  async function countOtherTabs() {
    if (!navigator.locks?.query) return 0 // unsupported (e.g. old browsers), assume none
    return wakeNudgeTabLockCounts(await navigator.locks.query(), tab_lock)?.otherHeld ?? 0
  }
  // firestore shuts itself down when its local cache (see client.ts) is deleted from another tab or
  // window of this origin (e.g. via /_clear_cache or signout); listeners then fail w/ "Firestore shutting
  // down" and this tab silently stops syncing until reloaded, so we detect this in listener error handlers
  // (e.g. for items) and in firebase.onLog below, which covers listeners w/o error handlers (e.g. in
  // items), for which the sdk logs "Uncaught Error in snapshot listener", and prompt a reload (once)
  function isFirestoreShutdown(error_or_message) {
    return String(error_or_message?.message ?? error_or_message).includes('Firestore shutting down')
  }
  let firestore_shutdown_prompted = false
  function onFirestoreShutdown() {
    clearDeleteHolds(true)
    if (clearingFirestoreCache || firestore_shutdown_prompted) return
    firestore_shutdown_prompted = true
    faultNotes.note('dlg:shutdown')
    _modal(
      `MindPage's local data store was shut down, usually because its cache was cleared in another ` +
        `tab or window of ${hostname}. MindPage will now reload to attempt to continue syncing.`,
      { confirm: 'Reload', background: 'confirm', onConfirm: () => reloadPage() }
    )
  }
  let firebase_errors = 0
  // Private, version-specific one-shot observation of the pinned @firebase/firestore@4.17.1 default
  // queue (`db._queue.jc.name`), captured at setup outside `onLog` (never calling `getFirestore`
  // inside the hook). Every miss falls back unchanged to today's word.
  const readQueueErrorName = isClient ? createQueueErrorNameReader(firebase?.defaultFirestore) : () => null
  if (isClient)
    firebase.onLog(({ level, message, args, type }) => {
      // the SDK calls this hook synchronously from its own logging, before its default logger: an
      // exception here would propagate into the operation that logged, and can kill the client's
      // work queue. so nothing in it may throw (and it never logs through Firebase again)
      try {
        if (level == 'error') {
          firebase_errors++
          // any firestore error revokes hidden-index authority: the next hidden create then
          // re-confirms against the server, failing closed (see hiddenAuthorityUsable); the epoch
          // bump also invalidates any authoritative grant already queued behind applications.
          // first, before the optional diagnostics below
          revokeHiddenAuthority()
          let queueErrorName: string | null = null
          try {
            queueErrorName = readQueueErrorName(args, type)
          } catch {}
          const toks = sdkFaultTokens(message, args, type, queueErrorName)
          for (const tok of toks) faultNotes.note(tok)
          if (type === '@firebase/firestore' && toks.some(isQueueFailureToken)) onQueueFailure()
        }
        if ([message, ...(args ?? [])].some(isFirestoreShutdown)) onFirestoreShutdown()
      } catch {}
    })

  // convenient _modal-based async replacement for window.alert
  // note we do not display the 'OK' button and instead allow clicking on background
  function _modal_alert(msg, done = null) {
    return _modal(msg).then(() => done?.())
  }

  // convenient _modal-based async replacement for window.confirm
  function _modal_confirm(msg, confirmed = null, cancelled = null) {
    return _modal(msg, { confirm: 'OK', cancel: 'Cancel' }).then(ok => {
      if (ok) confirmed?.()
      else cancelled?.()
      return ok
    })
  }

  // convenient _modal-based async replacement for window.prompt
  function _modal_prompt(msg, default_text = '', confirmed = null, cancelled = null) {
    return _modal(msg, { confirm: 'OK', cancel: 'Cancel', input: default_text }).then(text => {
      if (text !== null) confirmed?.(text)
      else cancelled?.()
      return text
    })
  }

  function onWebcamClick(e) {
    intro = !intro
    // replace state except for first (always intro)
    if (sessionStateHistoryIndex > 0) updateState({ intro })
    e.stopPropagation()
    ;(e.target as HTMLElement).classList.toggle('intro')
  }

  // iOS top-edge strip: keeps the header's color only while `.header-container` still covers the
  // top 12 px of the viewport; once its bottom edge rises above 12 px, the strip switches to the
  // page's background color so it cannot leak below the header's bottom border or into gaps between
  // items. Observed with a Svelte action on `.header-container` (set up when the header mounts,
  // disconnected on teardown; no work on every scroll event)
  const TOP_EDGE_HEIGHT = 12 // matches .top-edge height in px
  let topEdgeHeaderCovered = true
  function observeHeaderTopEdge(node: HTMLElement) {
    if (!ios || translucent || typeof IntersectionObserver == 'undefined') return
    const observer = new IntersectionObserver(
      entries => {
        const entry = entries[entries.length - 1]
        if (entry) topEdgeHeaderCovered = entry.isIntersecting
      },
      { rootMargin: `-${TOP_EDGE_HEIGHT}px 0px 0px 0px` },
    )
    observer.observe(node)
    return {
      destroy() {
        observer.disconnect()
        topEdgeHeaderCovered = true
      },
    }
  }

  // favicon version to force updates, especially on iOS
  const favicon_version = 1
</script>

{#if user && processed}
  {#if ios && !translucent}
    <!-- the top edge on iOS: a strip under the header in the header's color while covered, then the page's background (see .top-edge in the styles) -->
    <div class="top-edge" class:scrolled={!topEdgeHeaderCovered} class:focused aria-hidden="true"></div>
  {:else if translucent}
    <!-- subtle translucent veil over the unclickable iOS status-bar strip on an active `t` icon (see .top-veil in the styles) -->
    <div class="top-veil" aria-hidden="true" use:observeTopVeil={shellEdges}></div>
  {/if}
  <div
    class="items"
    bind:this={itemsdiv}
    class:multi-column={columnCount > 1}
    class:hide-videos={narrating}
    class:focused
  >
    {#each { length: columnCount + 1 } as _, column}
      <div
        class="column"
        class:multi-column={columnCount > 1}
        class:hidden={column == columnCount}
        class:focused
        class:editorFocused
      >
        <div class="column-padding" data-haptic="tap" on:mousedown={onColumnPaddingMouseDown} use:observeHeaderPadding={ios && column == 0}></div>
        {#if column == 0}
          <div class="header" bind:this={headerdiv} on:click={() => textArea(-1).focus()}>
            <div class="header-container" class:focused={editorFocused} use:observeHeaderTopEdge>
              <div class="editor">
                <Editor
                  id_suffix="mindbox"
                  bind:this={editor}
                  bind:text={editorText}
                  bind:focused={editorFocused}
                  showButtons={true}
                  cancelOnDelete={true}
                  createOnAnyModifiers={true}
                  clearOnShiftBackspace={true}
                  allowCommandCtrlBracket={true}
                  propagateArrowUpDownAtEdges={true}
                  {onEditorKeyDown}
                  onEdited={onEditorChange}
                  onCompositionChange={c => {
                    mindboxComposing = c
                    if (c) pushController.onBlockerStateChange()
                  }}
                  onFocused={onEditorFocused}
                  {onPastedImage}
                  onDone={onEditorDone}
                  onPrev={onPrevItem}
                  onNext={onNextItem}
                  onScrollTop={scrollToTopWithHistory}
                />
              </div>
              <div class="spacer"></div>
              {#if user}
                <img
                  class="user"
                  class:anonymous
                  class:readonly
                  class:signedin
                  src={user.photoURL}
                  alt={user.displayName || user.email}
                  title={user.displayName || user.email}
                  referrerpolicy="no-referrer"
                  data-haptic="tap"
                  on:click|stopPropagation={() => (!signedin ? signIn() : requestSignOut())}
                />
              {/if}
            </div>
            <div class="status" class:hasDots={dotCount > 0} data-haptic={dotCount > 0 ? 'tap' : undefined} on:click={onStatusClick}>
              {#if fixed && items.length > 0}
                <div class="left">
                  {#if items[0].shared?.indices?.[shared_key] != 0}
                    <span class="triangle" data-haptic="tap" on:click={clearMindbox}>◀</span>
                  {/if}
                  <span title={(items[0].labelText ?? '').replace(/^#/, '')}>
                    {(items[0].labelText ?? '').replace(/^#/, '')}
                  </span>
                </div>
                <div
                  class="center"
                  title={(items[0].title || shared_key) + (sharer_short_name ? ', shared by ' + sharer_short_name : '')}
                >
                  <div class="title">{items[0].title || shared_key}</div>
                  {#if sharer_short_name}
                    <div class="subtitle">shared by <span class="sharer-name">{sharer_short_name || ''}</span></div>
                  {/if}
                </div>
              {/if}
              <span class="console-summary" data-haptic="tap" bind:this={summarydiv} on:click={onConsoleSummaryClick}></span>
              {#if dotCount > 0}
                {#if showDotted}
                  <div class="triangle">▲</div>
                {:else}
                  <div class="dots">
                    {#each { length: dotCount } as _, index}<span class:matching={items[index].matching}>•</span>{/each}
                  </div>
                {/if}
              {/if}
              {#if !fixed && items.length > 0}
                <div class="counts">
                  {#if matchingItemCount > 0}
                    &nbsp;<span class="matching"
                      >{matchingItemCount} matching item{matchingItemCount > 1 ? 's' : ''}</span
                    >
                  {:else}
                    {items.length} item{items.length > 1 ? 's' : ''}
                  {/if}
                </div>
              {/if}
              <div class="console" data-haptic="tap" bind:this={consolediv} on:click={onConsoleClick}></div>
            </div>
            <div class="history">
              <div class="history-container">
                {#each sessionStateHistory.links(positionUnknown && !stopPending ? null : sessionStateHistoryIndex) as link}
                  <div
                    class="history-item"
                    class:current={link.delta == 0}
                    data-haptic="tap"
                    on:mousedown={e => onHistoryItemMouseDown(e, link.delta)}
                  >
                    {link.text}
                  </div>
                {/each}
              </div>
            </div>
          </div>
        {/if}

        {#each fixed ? items : column < columnCount ? items.slice(0, hideIndex + 1) : renderIds.size ? items.filter(it => it.index >= hideIndex && renderIds.has(it.id)) : [] as item (item.id)}
          {#if item.column == column || (item.index >= hideIndex && column == columnCount)}
            {#if column < columnCount}
              {#if item.index == hideIndex}
                {#each toggles as toggle}
                  {#if toggle.start <= hideIndex && hideIndex < toggle.end}
                    <div class="toggle show" data-haptic="tap" on:click={() => toggleItems(toggle.end)}>
                      ▼ {toggle.positionBased
                        ? ''
                        : item.timeString || itemTimeString(item.time)}
                      <span class="count">show {toggle.end - hideIndex} items</span>
                    </div>
                  {/if}
                {/each}
              {:else if item.index < hideIndex}
                {#each toggles as toggle}
                  {#if item.index == toggle.start}
                    <div class="toggle hide" data-haptic="tap" on:click={() => toggleItems(toggle.start)}>
                      ▲ {toggle.positionBased
                        ? ''
                        : items[toggle.start].timeString || itemTimeString(items[toggle.start].time)}
                      <span class="count">hide {Math.min(hideIndex, items.length) - toggle.start} items</span>
                    </div>
                  {/if}
                {/each}
              {/if}
            {/if}
            {#if item.index < hideIndex || (column == columnCount && renderIds.has(item.id))}
              <Item
                onEditing={onItemEditing}
                onFocused={onItemFocused}
                onEdited={onItemEdited}
                onCompositionChange={onItemCompositionChange}
                onEditorKeyDown={onItemEditorKeyDown}
                onRun={onItemRun}
                onSave={onItemSave}
                {onNumberClick}
                onUpdate={onItemUpdate}
                onPush={onItemPush}
                onPreview={onItemPreview}
                onResized={onItemResized}
                onEscape={onItemEscape}
                {onImageRendering}
                {onImageRendered}
                {onPastedImage}
                {onTagClick}
                {onCommandClick}
                {onLinkClick}
                {onLogSummaryClick}
                onPrev={onPrevItem}
                onNext={onNextItem}
                {onMacrosExpanded}
                expanded={item.expanded}
                text={item.text}
                bind:editorText={item.editorText}
                bind:editing={item.editing}
                remoteConflict={!!item.remoteConflict}
                remoteRemoved={hasFixedRemovalHold(item)}
                bind:focused={item.focused}
                editable={item.editable}
                pushable={item.pushable}
                failedTests={item.failedTests}
                previewable={item.previewable}
                saving={item.saving}
                running={item.running}
                acting={item.acting}
                status={item.status}
                progress={item.shownProgress}
                admin={item.admin}
                {fixed}
                hideLabel={fixed && (item.shared?.labels !== true || item.shared?.indices?.[shared_key] == 0)}
                source={item.attr ? item.attr.source : ''}
                path={item.attr ? item.attr.path : ''}
                hidden={item.index >= hideIndex || (item.dotted && !showDotted)}
                showLogs={item.showLogs}
                height={item.height}
                time={item.time}
                index={item.index}
                id={item.id}
                name={item.name}
                label={item.label}
                labelText={item.labelText}
                labelUnique={item.labelUnique}
                headerMinimal={item.headerMinimal}
                hash={item.hash}
                deephash={item.deephash}
                bind:version={item.version}
                contextLabel={item.contextLabel}
                missingTags={item.missingTags.join(' ')}
                danglingTags={(item.danglingTags ?? []).join(' ')}
                matchingTerms={item.matchingTerms.join(' ')}
                matchingTermsSecondary={item.matchingTermsSecondary.join(' ')}
                childrenString={item.childrenString ?? ''}
                childHighlightSelected={item.childHighlightSelected ?? ''}
                childHighlightSecondary={item.childHighlightSecondary ?? ''}
                matching={item.matching}
                target={item.target}
                target_context={item.target_context}
                timeString={item.timeString || (!fixed && itemMeta[item.id] ? itemTimeString(item.time) : '')}
                timeOutOfOrder={item.timeOutOfOrder}
                meta={fixed ? null : (itemMeta[item.id] ?? null)}
                depsString={item.depsString}
                styleDepsString={item.styleDepsString}
                dependentsString={item.dependentsString}
                aboveFold={item.aboveFold}
                leader={item.leader}
                runnable={item.runnable}
                lastChangeHtml={lastChange?.id === item.id ? lastChange.html : ''}
                lastChangeShowNormal={lastChange?.id === item.id && !!lastChange.showNormal}
                onLastChangeClose={() => lastChangeController.close()}
                onLastChangeFold={idx => lastChangeController.toggleFold(idx)}
              />
              {#if item.nextColumn >= 0 && item.index < hideIndex && (!fixed || item.index < hideIndexFixed - 1)}
                <div class="section-separator">
                  <hr />
                  <span class="arrows">{item.arrows}</span>{item.index + 2}
                  {#if item.nextItemInColumn >= 0 && item.nextItemInColumn <= hideIndex}
                    &nbsp; &nbsp; &nbsp;
                    <span class="arrows">↓</span>{item.nextItemInColumn + 1}
                  {/if}
                  <hr />
                </div>
              {/if}
            {/if}
          {/if}
        {/each}
      </div>
    {/each}
  </div>
  <!-- <script src="https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11.2.0/build/languages/mathematica.min.js"></script> -->
  <!-- <script src="https://cdn.jsdelivr.net/gh/highlightjs/cdn-release@11.2.0/build/languages/swift.min.js"></script> -->
{/if}

<div
  class="loading"
  class:translucent={!nativeGuardActive && (renderingVisibleItems || (reloading && !!user && initialized && headerScrolled && !signingIn && !signingOut))}
  class:visible={loadingVisible}
>
  <Jumper size="20" unit="vw" color="#48f" duration="1.2s" />
</div>

<Modal bind:this={modal} {onPastedImage} onShow={() => pushController.onBlockerStateChange()} />

<!-- the note of a stop (noteStop) -->
<div class="stop-note" class:visible={!!stopNote} role="status">{stopNote}</div>
{#if swipeCueShell}
  <div class="swipe-cue" aria-hidden="true" bind:this={swipeCueEl}><span class="swipe-cue-tri swipe-cue-back" bind:this={swipeBackEl}></span><span class="swipe-cue-tri swipe-cue-fwd" bind:this={swipeFwdEl}></span></div>
{/if}
{#if syncSignState}
  <div class="sync-sign" class:checking={syncSignState.kind === 'checking'} class:warn={syncSignState.kind === 'offline' || (syncSignState.kind === 'unconfirmed' && !syncSignState.rejected)} class:rejected={syncSignState.kind === 'unconfirmed' && syncSignState.rejected} class:stopped={syncSignState.kind === 'stopped'} class:checked={syncSignState.kind === 'checked'} role="status" aria-live="polite"><span class="sync-sign-text"><span class="sync-sign-label">{syncSignState.text}</span>{#if syncSignState.elapsed}<span class="sync-sign-elapsed" aria-hidden="true">{syncSignState.elapsed}</span>{/if}</span><button type="button" class="sync-sign-dismiss" aria-label="Dismiss sync message" on:pointerdown={onSyncSignPointerDown} on:pointercancel={clearSyncSignPress} on:mousedown|preventDefault={onSyncSignMouseDown} on:touchstart|nonpassive|preventDefault={onSyncSignTouchStart} on:touchend|preventDefault={onSyncSignTouchEnd} on:touchcancel={clearSyncSignPress} on:click|stopPropagation={onSyncSignClick} on:keydown={e => onOverlayButtonKeyDown(e, dismissSyncSignFromKey)} on:keyup={onPageHideButtonKeyUp}></button></div>
{/if}
{#if showSignInBar}
  <div class="signin-bar" role="status">
    {#if useNativeShellUi}
      {#if nativeNeedsReload}
        {#if reloading}
          <span>Reloading…</span>
        {:else}
          <span>Reload to continue.</span><button type="button" on:click|stopPropagation={() => triggerNativeReload()} on:keydown={e => onOverlayButtonKeyDown(e, () => triggerNativeReload())} on:keyup={onPageHideButtonKeyUp}>Reload</button>
        {/if}
      {:else if nativeSignInPhase === 'submitted'}
        <span>Signing in…</span>
      {:else}
        {#if !signingIn && !reloading && authStateReceived}<button type="button" on:click|stopPropagation={() => signIn()} on:keydown={e => onOverlayButtonKeyDown(e, () => signIn())} on:keyup={onPageHideButtonKeyUp}>Try Again</button>{/if}<button type="button" on:click|stopPropagation={cancelNativeSignInToDemo} on:keydown={e => onOverlayButtonKeyDown(e, cancelNativeSignInToDemo)} on:keyup={onPageHideButtonKeyUp}>Cancel</button>
      {/if}
    {:else}
      {#if signInTrialLabel}<span>{signInTrialLabel}</span>{/if}<button type="button" on:click|stopPropagation={backToPopupSignIn} on:keydown={e => onOverlayButtonKeyDown(e, backToPopupSignIn)} on:keyup={onPageHideButtonKeyUp}>Back to popup sign-in</button>
    {/if}
  </div>
{/if}
{#if recoveryPrompt && !nativeGuardActive}
  <div class="pagehide-note" role="alert" use:placePageHideNote><span>{recoveryPrompt.note ?? 'Saving may have stopped. Copy edits.'}</span><button type="button" on:click|stopPropagation={openRecoveryPrompt} on:keydown={e => onOverlayButtonKeyDown(e, openRecoveryPrompt)} on:keyup={onPageHideButtonKeyUp}>Review &amp; reload</button></div>
{/if}

<svelte:window
  on:keydown|capture={endStopNote}
  on:keydown|capture={onKeyDownCapture}
  on:pointerdown|capture={endStopNote}
  on:pointerdown|capture={e => { if (pageReturn.hasPendingHide() && e.isTrusted) { pageReturn.onReturn('press'); updateSyncSign() } }}
  on:click|capture={onTopStripClick}
  on:keyup|capture={onKeyUpCapture}
  on:keydown={onKeyDown}
  on:keyup={onKeyUp}
  on:focus={onFocus}
  on:focusin={onFocus}
  on:blur={onFocus}
  on:blur={endRecentWalk}
  on:error={onError}
  on:touchstart|passive={onTouchStart}
  on:mousedown={onMouseDown}
  on:unhandledrejection={onError}
  on:resize={invalidateTopBand}
  on:popstate={onPopState}
  on:hashchange={() => {
    pushController.onNavigation()
    shiftHost?.active?.onNavigation()
  }}
  on:beforeunload={onBeforeUnload}
  on:pageshow={e => {
    if (useNativeShellUi) nativePageHidden = false
    if (e.persisted && isNativeGuarded() && !isSharedOrigin(hostname)) {
      const stamp = () => sessionStorage.setItem(RESTORED_RELOAD_KEY, String(Date.now()))
      if (nativeNeedsReload) try { stamp() } catch {}
      else if (signedOut || !hasUnsavedOrPendingDeletes()) nativeDeferredRestoreStamp = stamp
      return
    }
    pageReturn.onReturn('pageshow', e.persisted)
    updateSyncSign()
  }}
  on:pagehide={onNativeSignInPageHide}
  on:pagehide={() => {
    wakeTrial?.clear()
    pushController.onPageDeparture()
    shiftHost?.active?.onHide()
  }}
  on:pagehide={e => { pageReturn.onPageHide(e.persisted); if (pageReturn.hasPendingHide()) syncSign.onRecovery(); updateSyncSign() }}
  on:pagehide={dropUnsavedNotice}
  on:pagehide={retireReturn}
  on:pagehide={endStopNote}
  on:pagehide={endRecentWalk}
  on:pagehide={faultNotes.pagehide}
  on:online={onOnline}
  on:offline={onOffline}
/>

<svelte:document on:visibilitychange={onVisibilityChange} />

<!-- increase list item padding on android, otherwise too small -->
<!-- also hack for custom font wrapping issue (if needed) -->
{#if android}
  <style>
    span.list-item {
      margin-left: 0 !important;
    }
    .editor textarea,
    .editor .backdrop {
      padding-right: 11px !important;
      /* font-family: monospace !important; */
    }
    /* .items {
      min-height: 100%;
    }
    .column-padding {
      display: none;
    } */
  </style>
{/if}

{#if inverted}
  <style>
    html,
    img {
      filter: invert(100%);
    }
    textarea {
      caret-color: #0ff !important; /* maintain red (#f00) caret */
    }
    .own-caret {
      background: #0ff !important; /* maintain red (#f00) own caret */
    }
  </style>
{/if}

{#if fixed}
  <style>
    .column-padding,
    .header .editor,
    .header .history,
    .header .status .counts,
    .super-container > .time,
    .super-container > .item-meta {
      display: none !important;
    }
    /* (no column padding here to reach behind an active `t` icon's header: it keeps its taps) */
    html[data-translucent='active'] .header {
      pointer-events: auto !important;
    }
    .header .header-container {
      justify-content: center;
      background: transparent !important;
      border: none !important;
      padding: 0 !important;
    }
    .header .header-container .user {
      position: absolute;
      top: 0;
      right: 0;
      margin: 0;
      margin-right: -1px; /* hit right edge of page */
      height: 40px;
      width: 40px;
      min-width: 28px;
      border-radius: 0;
      border-bottom-left-radius: 5px;
      z-index: 1;
    }
    .column.multi-column .header .header-container .user {
      right: 1px; /* align w/ item container edge below, see "margin-right: 1px" above */
      border-bottom-right-radius: 5px; /* round out right side also */
    }
    .header .status {
      position: static !important; /* position absolute children relative to .header instead */
      display: flex; /* allow flexible sizing of lable, title, etc */
      justify-content: right; /* in case .left/.center are hidden due to no items */
      margin-right: 48px !important; /* clear .user */
      padding: 0 !important;
      height: 44px !important; /* .user + 4px margin below */
      margin-bottom: -4px !important; /* eat into top padding of first item's .super-container */
      /* to allow selection in .counts, we are forced to undo styles on parent, then redo on console-summary */
      -webkit-touch-callout: auto !important;
      -webkit-user-select: auto !important;
      user-select: auto !important;
      cursor: auto !important;
    }
    .header .status :is(.left, .center) {
      box-sizing: border-box;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      text-align: left;
      font-family: 'Open Sans', sans-serif;
      font-weight: 600;
      font-size: 15px;
    }
    .header .status .left {
      flex-grow: 1;
      max-width: fit-content;
      height: fit-content;
      color: black;
      background: #aaa;
      padding: 8px;
      border-bottom-right-radius: 5px;
      font-size: 16px;
    }
    .column.multi-column .header .status .left {
      margin-left: 1px; /* align w/ item container edge below, see "margin-right: 1px" above */
      border-bottom-left-radius: 5px; /* round out left side also */
    }
    .header .status .left .triangle {
      /* color: #666; */
      color: black;
      cursor: pointer;
      margin: -10px;
      padding: 10px;
      margin-right: -5px;
      font-family: 'JetBrains Mono', monospace; /* consistent on iPhone */
      /* these improve vertical centering */
      display: inline-block;
      vertical-align: middle;
      margin-top: -17px;
    }
    .header .status .center {
      flex-grow: 2;
      display: flex;
      flex-direction: column;
      justify-content: center; /* center title vertically when there is no subtitle */
      padding: 4px; /* minimal padding to avoid crowding title and subtitle */
      padding-left: 10px; /* extra padding to match padding of .left */
    }
    .header .status .center .title {
      color: #eee;
      font-weight: 700; /* bold */
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .header .status .center .subtitle {
      font-size: 70%;
      color: #777;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .header .status .center .subtitle .sharer-name {
      color: #aaa;
      font-weight: 700; /* bold */
    }
    .header .status .console-summary {
      flex-grow: .5;
      /* display: flex;
      justify-content: right;
      align-items: center; */
      line-height: 40px; /* align dots to middle of .user */
      min-width: min(20%, 40px) !important; /* ensure clickability */
      max-width: 20% !important;
      height: 100% !important;
      box-sizing: border-box !important;
      position: static !important; /* position inside flex */
      padding: 0 !important;
      text-align: right !important;
      -webkit-touch-callout: none !important;
      -webkit-user-select: none !important;
      user-select: none !important;
      cursor: pointer;
    }
    .header .status .console {
      top: 10px;
      right: 10px;
      left: auto;
      max-width: calc(100% - 20px); /* leave 10px on sides */
    }
    .items {
      padding-bottom: 0 !important;
    }
    /* .container > .item-menu,
    .item > div:first-child {
      display: none !important;
    } */
    /* note label hiding on shared pages is handled per item (see hideLabel in Item.svelte) */
    {#if items[0].title}
      /* hide the focused item's first heading (in document order), which the header shows as the
         page title; note :first-of-type would hide the first heading of every level */
      .header + .super-container :is(h1, h2, h3, h4, h5, h6):not(:is(h1, h2, h3, h4, h5, h6) ~ :is(h1, h2, h3, h4, h5, h6)) {
        display: none;
      }
      .header + .super-container :is(h1, h2, h3, h4, h5, h6):not(:is(h1, h2, h3, h4, h5, h6) ~ :is(h1, h2, h3, h4, h5, h6)) + br {
        display: none;
      }
    {/if}
    .item > :is(.deps-summary, .dependents-summary) {
      display: none !important;
    }
  </style>
{/if}

<Webcam {narrating} {intro} {onWebcamClick} />

<svelte:head>
  <title>{hostname + (anonymous && !readonly ? '-admin' : '')}</title>
  <link rel="icon" type="image/x-icon" href="{hostdir}/favicon.ico?v={favicon_version}" />
  <link rel="icon" type="image/png" sizes="32x32" href="{hostdir}/favicon-32x32.png?v={favicon_version}" />
  <link rel="icon" type="image/png" sizes="16x16" href="{hostdir}/favicon-16x16.png?v={favicon_version}" />
  <!-- see https://stackoverflow.com/a/25041921 about custom apple-touch-icon location -->
  <link rel="apple-touch-icon" type="image/png" href="{hostdir}/apple-touch-icon.png?v={favicon_version}" />
  <link rel="manifest" href="manifest.json?v={favicon_version}" />
  <!-- Google Ads conversion tag (AW-11040878740), disabled for now: ad blockers reject the
       doubleclick collect POST (net::ERR_BLOCKED_BY_CLIENT in console) wherever it runs, so the
       conversion data is unreliable anyway. If re-enabled, keep it gated to the product host,
       since signins on olcan.com/mindbox.io/localhost are not conversions.
  {#if signedin && hostname == 'mind.page'}
    Google tag (gtag.js):
    <script async src="https://www.googletagmanager.com/gtag/js?id=AW-11040878740"></script>
    <script>
      window.dataLayer = window.dataLayer || []
      function gtag() {
        dataLayer.push(arguments)
      }
      gtag('js', new Date())
      gtag('config', 'AW-11040878740')
    </script>
    Event snippet for Signed-in Page view conversion page:
    <script>
      gtag('event', 'conversion', { send_to: 'AW-11040878740/R6I_CMmf0oQYEJTh2ZAp' })
    </script>
  {/if}
  -->
</svelte:head>

<style>
  :global(html) {
    --page-focused-background: rgb(10, 10, 10);
    font-family: 'Open Sans', sans-serif;
    font-weight: 400;
    /* Safari renders heavier fonts under default subpixel-antialiasing */
    -webkit-font-smoothing: antialiased;
    /* disable tap highlights on ios and android */
    -webkit-tap-highlight-color: transparent;
  }
  /* disable ligatures which can be confusing (especially in regexes and other places where the characters should remain separate) and can cause shifting and color bleeding for editor highlights and may also cause line wrapping issues (note this directive does not work if only applied to html/body)*/
  :global(*) {
    font-variant-ligatures: none;
  }
  /* no focus ring on any link of the page (the owner, 2026-09-29: the ring showed on links after the
     window returned from another app, the todoer rows' proposal links among them; first the wiki
     links alone, 2026-09-27) */
  :global(a:focus),
  :global(a:focus-visible) {
    outline: none;
  }
  :global(b, strong) {
    font-weight: 700;
  }
  /* disable scrollbars to save space (see https://stackoverflow.com/a/56926685) */
  :global(html, body) {
    -ms-overflow-style: none !important;
    scrollbar-width: none !important;
    overflow: auto; /* necessary on iOS */
  }
  /* an active `t` Home Screen icon (/t/, /0t/../9t/ promoted to 'active' in app.html when
     navigator.standalone === true) draws under an iPhone's status bar: there a page of 100% stops
     short of the screen by the bar's height, one of 100vh does not (the header's own padding for
     the bar is at .header, below) */
  :global(html[data-translucent='active']),
  :global(html[data-translucent='active'] body) {
    height: 100vh !important;
  }
  :global(body::-webkit-scrollbar) {
    display: none;
  }
  /* retained-height Page scrolling trial (html[data-scroller='page'], set once in +page.js):
     html keeps overflow: auto and existing 100% / 100vh heights while body takes visible overflow
     on both axes so viewport scrolling runs on document.scrollingElement (html) alone */
  :global(html[data-scroller='page']) {
    overflow: auto;
  }
  :global(html[data-scroller='page'] body) {
    overflow: visible;
  }
  :global(html[data-scroller='page']::-webkit-scrollbar) {
    display: none;
  }
  /* a browser that paints classic scrollbars (html.classic-scrollbars, probed in app.html: Linux,
     Windows, macOS with "always show") gets slim scrollbars of the app's own on every inner scroller
     (code blocks, item panels, the modal's pre): a thumb over the element's own background and no
     arrow buttons, which Chrome's native bars keep even at scrollbar-width: thin; an overlay one
     (macOS, iOS, Chrome's overlay-scrollbars flag) keeps its shape, since a styled ::-webkit-scrollbar
     is always visible, and is recolored below instead. Chrome ignores these pseudo-elements on an
     element with scrollbar-width or scrollbar-color set (html and body keep their none above, so no
     item may set them), and Firefox, without them, gets the standard properties, with the buttons it
     never paints */
  :global(.classic-scrollbars *::-webkit-scrollbar) {
    width: 11px;
    height: 11px;
  }
  :global(.classic-scrollbars *::-webkit-scrollbar-thumb) {
    background-color: #555;
    border: 2px solid transparent; /* a gap around the thumb, the track showing through */
    background-clip: padding-box;
    border-radius: 6px;
  }
  :global(.classic-scrollbars *::-webkit-scrollbar-thumb:hover) {
    background-color: #777;
  }
  :global(.classic-scrollbars *::-webkit-scrollbar-track),
  :global(.classic-scrollbars *::-webkit-scrollbar-corner) {
    background: transparent;
  }
  @supports not selector(::-webkit-scrollbar) {
    :global(.classic-scrollbars) {
      scrollbar-color: #555 transparent;
    }
    :global(.classic-scrollbars *) {
      scrollbar-width: thin;
    }
  }
  /* an overlay scrollbar takes no space, so its browser is not marked and the rules above stay out:
     the standard property recolors it instead (Chrome's overlay bar was the same gray-on-white one,
     shown on hover: the owner on gen14 with the flag, 2026-10-28); Safari, without the property,
     keeps its native bar */
  :global(html:not(.classic-scrollbars) *) {
    scrollbar-color: #555 transparent;
  }

  /* customize selection colors */
  /* see https://css-tricks.com/almanac/selectors/s/selection/ */
  :global(::-moz-selection) {
    color: white;
    background: rgba(255, 0, 0, 0.5);
  }
  :global(::selection) {
    color: white;
    background: rgba(255, 0, 0, 0.5);
  }

  .loading {
    display: none; /* set in .visible */
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    justify-content: center;
    align-items: center;
    /* NOTE: if you add transparency, initial zero-height layout and unscrolled header will be visible */
    background: rgba(17, 17, 17, 1);
  }
  :global(html[data-scroller='page']) .loading {
    position: fixed;
  }
  .loading.visible {
    display: flex;
  }
  .loading.translucent {
    background: rgba(17, 17, 17, 0.75);
    -webkit-backdrop-filter: blur(2px);
    backdrop-filter: blur(2px);
  }
  .loading > :global(div) {
    opacity: 0.75;
  }
  /* the note of a stop (noteStop): in the middle of the window, where the app's modal stood, over the page,
     over a modal's background (Modal.svelte, z-index 100) and over the narration camera and its title
     (Webcam.svelte, 1000 and 1001: in intro mode the camera covers the middle of the window, and at 101 the
     note was painted under it), passing every pointer through */
  .stop-note {
    position: fixed;
    z-index: 1002;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: max-content;
    max-width: calc(100% - 40px);
    box-sizing: border-box;
    padding: 12px 20px;
    border-radius: 5px;
    background: #eee;
    color: black;
    font-size: 17px;
    line-height: 24px;
    box-shadow: 0 2px 12px rgba(0, 0, 0, 0.6);
    pointer-events: none;
    -webkit-user-select: none;
    user-select: none;
    visibility: hidden;
  }
  .stop-note.visible {
    visibility: visible;
  }
  .swipe-cue {
    position: fixed; z-index: 21;
    top: max(calc(20% - 44px), calc(env(safe-area-inset-top, 0px) + 40px));
    left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2);
    transform: translateX(-50%);
    width: 170px; height: 88px; box-sizing: border-box; padding: 0 24px;
    display: flex; align-items: center; justify-content: center; gap: 8px; direction: ltr;
    pointer-events: none; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none;
    visibility: hidden;
  }
  .swipe-cue:global([data-show='1']) { visibility: visible; }
  .swipe-cue:global([data-reason])::after {
    content: attr(data-reason);
    position: absolute; top: calc(100% + 6px); left: 50%; transform: translateX(-50%);
    padding: 4px 10px; border-radius: 999px; white-space: nowrap; max-width: calc(100vw - 24px); box-sizing: border-box;
    font-size: 13px; font-weight: 600; line-height: 1.2;
    color: #1f1700; background: rgba(245, 208, 66, 0.94); border: 1px solid rgba(120, 88, 0, 0.35);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
    pointer-events: none; -webkit-user-select: none; user-select: none;
  }
  .swipe-cue-tri {
    width: 57px; height: 62px; flex: none; box-sizing: border-box;
    display: inline-flex; align-items: center; justify-content: center; white-space: nowrap;
    font-size: 14px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums;
    color: #f2f4f8; background: rgba(56, 60, 68, 0.78);
    text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85), 0 0 4px rgba(0, 0, 0, 0.55);
    pointer-events: none; -webkit-user-select: none; user-select: none;
  }
  .swipe-cue-back { -webkit-clip-path: polygon(0 50%, 100% 0, 100% 100%); clip-path: polygon(0 50%, 100% 0, 100% 100%); padding-left: 19px; transform-origin: 100% 50%; }
  .swipe-cue-fwd { -webkit-clip-path: polygon(100% 50%, 0 0, 0 100%); clip-path: polygon(100% 50%, 0 0, 0 100%); padding-right: 19px; transform-origin: 0% 50%; }
  .swipe-cue-tri:global([data-active='1']) { transform: scale(calc(1 + 0.41421356 * var(--p, 0))); }
  .swipe-cue-tri:global([data-tone='ok']) { color: #dcffea; background: rgba(42, 145, 84, 0.78); }
  .swipe-cue-tri:global([data-tone='no']) { color: #ffe2e2; background: rgba(185, 52, 52, 0.78); }
  .swipe-cue-tri:global([data-tone='cancel']) { color: #fff8cc; background: rgba(188, 148, 24, 0.84); }
  @supports ((-webkit-backdrop-filter: blur(3px)) or (backdrop-filter: blur(3px))) {
    .swipe-cue-tri { -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); background: rgba(120, 128, 140, 0.34); }
    .swipe-cue-tri:global([data-tone='ok']) { background: rgba(65, 195, 115, 0.36); background: rgba(65, 195, 115, calc(0.24 + 0.24 * var(--p, 0))); }
    .swipe-cue-tri:global([data-tone='no']) { background: rgba(230, 70, 70, 0.40); background: rgba(230, 70, 70, calc(0.28 + 0.24 * var(--p, 0))); }
    .swipe-cue-tri:global([data-tone='cancel']) { background: rgba(240, 200, 45, 0.42); background: rgba(240, 200, 45, calc(0.30 + 0.24 * var(--p, 0))); }
  }
  @media (prefers-reduced-motion: reduce) {
    .swipe-cue-tri:global([data-active='1']) { transform: none; }
    @supports ((-webkit-backdrop-filter: blur(3px)) or (backdrop-filter: blur(3px))) {
      .swipe-cue-tri:global([data-tone='ok']) { background: rgba(65, 195, 115, 0.36); }
      .swipe-cue-tri:global([data-tone='no']) { background: rgba(230, 70, 70, 0.40); }
      .swipe-cue-tri:global([data-tone='cancel']) { background: rgba(240, 200, 45, 0.42); }
    }
  }
  .pagehide-note { position: fixed; z-index: 90; bottom: 96px; left: 50%; transform: translateX(-50%); width: max-content; box-sizing: border-box; display: flex; align-items: center; gap: 8px; max-width: calc(100% - 24px); padding: 6px 10px; border-radius: 6px; background: #422; color: #fdd; border: 1px solid #a55; font-size: 13px; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.5); pointer-events: none; }
  .pagehide-note button { pointer-events: auto; flex-shrink: 0; min-height: 36px; min-width: 44px; padding: 6px 12px; border-radius: 4px; border: 1px solid #d88; background: #fff; color: #222; font-size: 13px; font-weight: 600; cursor: pointer; }
  .signin-bar { position: fixed; z-index: 95; bottom: 24px; left: 50%; transform: translateX(-50%); width: max-content; box-sizing: border-box; display: flex; align-items: center; gap: 8px; max-width: calc(100% - 24px); padding: 6px 10px; border-radius: 6px; background: #1e2a3a; color: #dce8ff; border: 1px solid #48f; font-size: 13px; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.5); }
  .signin-bar button { flex-shrink: 0; min-height: 36px; min-width: 44px; padding: 6px 12px; border-radius: 4px; border: 1px solid #68a; background: #263448; color: #eef; font-size: 13px; font-weight: 600; cursor: pointer; }
  .sync-sign { position: fixed; z-index: 25; top: 0; left: 0; width: 100%; height: calc(env(safe-area-inset-top, 0px) + 28px); box-sizing: border-box; padding: env(safe-area-inset-top, 0px) calc(12px + env(safe-area-inset-right, 0px)) 0 calc(12px + env(safe-area-inset-left, 0px)); display: flex; align-items: center; justify-content: center; font-size: 12px; font-weight: 500; line-height: 16px; text-shadow: 0 1px 2px rgba(0, 0, 0, 0.85), 0 0 4px rgba(0, 0, 0, 0.55); -webkit-backdrop-filter: blur(3px); backdrop-filter: blur(3px); pointer-events: auto; touch-action: none; -webkit-user-select: none; user-select: none; -webkit-touch-callout: none; }
  .sync-sign > span { min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sync-sign-dismiss { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; padding: 0; border: 0; background: transparent; color: inherit; cursor: pointer; touch-action: none; -webkit-tap-highlight-color: transparent; }
  .sync-sign-dismiss:focus-visible { outline: 2px solid currentColor; outline-offset: -2px; }
  .sync-sign.checking { background: rgba(255, 255, 255, 0.08); box-shadow: inset 0 -1px 0 rgba(255, 255, 255, 0.14); color: #f2f4f8; }
  .sync-sign.warn { background: rgba(240, 205, 50, 0.24); box-shadow: inset 0 -1px 0 rgba(240, 205, 50, 0.40); color: #fff8cc; }
  .sync-sign.rejected { background: rgba(245, 115, 35, 0.28); box-shadow: inset 0 -1px 0 rgba(245, 115, 35, 0.44); color: #ffe8d6; }
  .sync-sign.stopped { background: rgba(230, 70, 70, 0.28); box-shadow: inset 0 -1px 0 rgba(230, 70, 70, 0.42); color: #ffe2e2; }
  .sync-sign.checked { background: rgba(65, 195, 115, 0.24); box-shadow: inset 0 -1px 0 rgba(65, 195, 115, 0.38); color: #dcffea; }
  .sync-sign-elapsed { font-variant-numeric: tabular-nums; }
  :global(html[data-mindpage-edges][data-translucent='active']) :is(.stop-note, .pagehide-note, .signin-bar) { left: calc(50% + (env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)) / 2); }
  :global(html[data-mindpage-edges][data-translucent='active']) .stop-note { max-width: calc(100% - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 40px); }
  :global(html[data-mindpage-edges][data-translucent='active']) .pagehide-note { bottom: max(calc(96px + env(safe-area-inset-bottom, 0px)), var(--keyboard-clearance, 0px)); max-width: calc(100% - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px); }
  :global(html[data-mindpage-edges][data-translucent='active']) .signin-bar { bottom: calc(24px + env(safe-area-inset-bottom, 0px)); max-width: calc(100% - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px) - 24px); flex-wrap: wrap; justify-content: center; }
  /* the top edge on iOS (the owner's iPhone, iOS 27.2.1, the app run from the Home Screen, 2026-11-17):
     the system blurs the top of the page there, the tops of the header's buttons and picture with it.
     this strip is the app's answer: fixed along the top edge, at the page's own layer (no z-index) and
     before .items in the document, so the header and every positioned box that follows paint over it
     and take the taps: it covers nothing. while .header-container covers the top 12 px the strip holds
     the unfocused header's color (#171717); once .header-container's bottom edge rises above 12 px
     (observed via observeHeaderTopEdge with rootMargin -12px), .top-edge.scrolled takes the page's own
     background color (body's via #sapper when unfocused, .items.focused's --page-focused-background
     when focused), so no gray band leaks below the header's bottom border (into .status) or through
     gaps between scrolling items (the owner's report of 2026-12-13). the evidence for the strip itself
     is the owner's two trials on the phone with an item's switches (the vault's changelog entries of
     the `mobile_app` run), and they do not agree about a strip painted OVER the header: in one trial
     the on-top 12 px strip was reported to work, while covering the tops of the buttons and the
     picture; in the later trial only three forms worked, a strip UNDER the header (this one), a strip
     with the header's controls raised over it, and a sticky header (which would make the header a
     stacking context and put its console under the items). the app's row (tests/e2e/top_edge.spec.ts)
     holds this placement, both color states and that the strip covers nothing. it establishes neither
     WebKit's mechanism (its source was read, never run: LocalFrameView::fixedContainerEdges looks 4 px
     below the edge and takes a box's own color only above 10 px, hence 12 px) nor this second state on
     a phone, which has NOT been seen on a phone yet (whether the phone's top area follows the strip's
     color change and whether the blur stays away while the strip holds the page's background color) */
  .top-edge {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: 12px;
    background: #171717; /* matches .header-container unfocused background */
  }
  .top-edge.scrolled {
    background-color: inherit; /* matches body background (static/global.css) via #sapper */
  }
  .top-edge.scrolled.focused {
    background-color: var(--page-focused-background); /* matches .items.focused */
  }
  /* trial option: hide only the iOS .top-edge strip, leaving the installed /t/ .top-veil alone */
  :global(html[data-scroller='page'][data-scroller-hide-edge='1']) .top-edge {
    display: none;
  }
  /* subtle veil over the unclickable iOS status-bar strip on an active `t` icon: fixed above
     scrolled items, item menus/badges (z-index 1..3), and the header/console (z-index 10), below
     modals (Modal.svelte, z-index 100) and app overlays (z-index 87..1100); zero height wherever
     the top safe-area inset is zero, and never catches pointers */
  .top-veil {
    position: fixed;
    top: 0;
    left: 0;
    width: 100%;
    height: env(safe-area-inset-top, 0px);
    z-index: 20;
    pointer-events: none;
  }
  :global(html[data-translucent='active']:not([data-mindpage-edges])) .top-veil {
    /* a faint frosted glass (the owner, 2026-12-17: "probably light and blurry like glass", then of two
       tried on the phone: "frost is better but can be lighter (less white) and less blurred"); no
       edge line, which would show at a zero height; unmarked icon only (clear in the marked shell) */
    background: rgba(255, 255, 255, 0.08);
    -webkit-backdrop-filter: blur(3px);
    backdrop-filter: blur(3px);
  }
  :global(html[data-translucent='active']:not([data-mindpage-edges])) .top-veil:has(~ .sync-sign) {
    background: none;
    -webkit-backdrop-filter: none;
    backdrop-filter: none;
  }
  .header {
    max-width: 100%;
    position: relative; /* for .history to attach to top */
  }
  /* on an active `t` Home Screen icon the header's content rests just below the status bar (the
     owner, 2026-12-17: "unable to click app under top bar"): a transparent padding of the bar's
     height, while the header's top stays the scroll's target and scrolled notes pass under the bar
     (the iOS top-edge strip is left out there and replaced by .top-veil: see the markup). the
     bar's strip above the content belongs to the COLUMN PADDING above the header, as wherever
     the page is pulled down (the owner, 2026-12-18, of an empty strip that focused the box at a
     tap: "the padding above the mindbox should extend instead"; "it doesn't take taps as the
     padding div does and i don't know if it will show history as it does"): the padding reaches
     down behind the header's own padding by the bar's height, in its own color, the header lets
     taps on its own area through to it, and the history hangs from the frame's top again. the
     header's place does not change with the bar's height. the editor's buttons are cut at the
     bar's lower edge by cutHeaderButtons */
  /* the bar's inset in the pixels of the zoomed items' container (`--zoom-factor`, set with the
     zoom): its header padding, history and padding strip then match the veil, which is outside it */
  :global(html[data-translucent='active']) .items {
    --local-top-inset: calc(env(safe-area-inset-top, 0px) / var(--zoom-factor, 1));
  }
  :global(html[data-translucent='active']) .header {
    padding-top: var(--local-top-inset);
    pointer-events: none;
  }
  :global(html[data-translucent='active']) .header > :global(*) {
    pointer-events: auto;
  }
  :global(html[data-translucent='active']) .header .history {
    top: var(--local-top-inset);
  }
  :global(html[data-translucent='active']) .column:first-child .column-padding {
    position: relative;
  }
  :global(html[data-translucent='active']) .column:first-child .column-padding::after {
    content: '';
    position: absolute;
    top: 100%;
    left: 0;
    right: 0;
    height: var(--local-top-inset);
    background: inherit;
  }
  .header-container {
    display: flex;
    padding: 10px;
    background: #171717;
    border-radius: 0 0 5px 5px;
    border-bottom: 1px solid #222;
    /*padding-left: 2px;*/ /* matches 1px super-container padding + 1px container border */
  }
  .header-container.focused {
    background: #222; /* #222 matches .user background */
    border-bottom: 1px solid #333;
  }
  .editor {
    width: 100%;
    /* push editor down/left for more clearance for buttons and from profile picture */
    margin-top: 4px;
    margin-bottom: -5px;
    margin-left: -4px;
    margin-right: 5px;
  }
  /* remove dashed border when top editor is unfocused */
  .header .editor :global(.backdrop:not(.focused)) {
    border: 1px solid transparent;
  }
  /* lighten solid border when top editor is focused */
  .header .editor :global(.backdrop.focused) {
    border: 1px solid #333;
    /* border: 1px solid transparent; */
  }
  .spacer {
    flex-grow: 1;
  }
  .user {
    height: 56px; /* 45px = focused height of single-line editor (also see @media query below) */
    width: 56px;
    min-width: 56px; /* seems necessary to ensure full width inside flex */
    border-radius: 50%;
    margin: -5px;
    margin-left: 0;
    background: #222;
    cursor: pointer;
    overflow: hidden;
  }
  .user.anonymous:not(.readonly).signedin {
    background: green;
  }
  .console {
    display: none;
    position: absolute;
    min-height: 20px; /* covers .console-summary (w/ +8px padding) */
    min-width: 60px; /* covers .console-summary */
    width: max-content;
    max-width: 100%;
    box-sizing: border-box;
    top: 2px; /* some spacing from border above */
    left: 0;
    z-index: 10;
    padding: 4px;
    color: #999;
    background: rgba(0, 0, 0, 0.85);
    border-radius: 4px;
    border: 1px solid #222;
    font-family: 'JetBrains Mono', monospace;
    font-weight: 300;
    text-align: left;
    -webkit-touch-callout: auto;
    -webkit-user-select: auto;
    user-select: auto;
    white-space: pre-wrap;
  }
  :is(.console, .console-summary) :global(.console-debug) {
    color: #666;
  }
  :is(.console, .console-summary) :global(.console-info) {
    color: #777;
  }
  :is(.console, .console-summary) :global(.console-log) {
    color: #999;
  }
  :is(.console, .console-summary) :global(.console-warn) {
    color: yellow;
  }
  :is(.console, .console-summary) :global(.console-error) {
    color: #f55;
  }
  .status {
    padding: 4px;
    height: 20px;
    text-align: center;
    font-family: 'JetBrains Mono', monospace;
    font-weight: 300;
    font-size: 12px;
    color: #999;
    position: relative;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
    word-break: break-all;
  }
  .status .console-summary {
    position: absolute;
    left: 0;
    top: 0;
    padding-top: 4px;
    height: 24px; /* matches .status height(+padding) above */
    min-width: min(30%, 60px); /* ensure clickability */
    max-width: 30%; /* try not to cover center (item dots) */
    text-align: left;
    overflow: hidden;
    padding-left: 4px;
    cursor: pointer;
    white-space: nowrap;
  }
  .status.hasDots {
    cursor: pointer;
  }
  .status .dots {
    color: #666;
  }
  .status .counts {
    font-family: 'Open Sans', sans-serif;
    font-weight: 400;
    font-size: 13px;
    position: absolute;
    right: 0;
    top: 0;
    padding: 0px 4px;
    margin: 4px 0px;
    border-radius: 4px;
  }
  .status .counts :global(:is(.unit, .comma)) {
    color: #666;
    font-size: 80%;
  }
  .status .counts .matching,
  .status .dots .matching {
    color: #9f9;
  }

  .items {
    width: 100%;
    display: flex;
    /* prevent horizontal overflow which causes stuck zoom-out on iOS Safari */
    /* (note that overflow-x did not work but this is fine too) */
    overflow: hidden;
    /* fill full height of page even if no items are shown */
    /* otherwise (tapped) .console can be cut off at the bottom when there are no items */
    /* also prevents content height going below 100%, which can trigger odd zooming/scrolling effects in iOS  */
    min-height: 100%;

    /* bottom padding for easier tapping on last item, also more stable editing/resizing of bottom items */
    /* matches .column-padding (+ active top band) to enable scrolling to page top regardless of .items contents */
    padding-bottom: calc(85vh + var(--top-band, 0px) / var(--zoom-factor, 1));
    /* box-sizing: border-box; */
  }
  /* .items.multi-column {
    padding-bottom: 0;
  } */
  .items.focused {
    background: var(--page-focused-background);
    /* border-left: 1px solid #333; */
    /* border-right: 1px solid #333; */
  }
  :global(#sapper) {
    min-height: 100%;
    background-color: inherit; /* propagates body background from static/global.css to .top-edge.scrolled */
  }

  .column {
    flex: 1;
    /* NOTE: BOTH min/max width are necessary to get proper flexing behavior */
    min-width: 0px;
    max-width: 1000px; /* see minColumnWidth (700), the column-count divisor, for the widths of multi-column layouts */
    /* allow absolute-positioned .hidden items */
    position: relative;
    /* prevents content height going below 100%, which can trigger odd zooming/scrolling effects in iOS  */
    min-height: 100%;
    /* margin-right ensures absolute-positioned elements can use width:100% to get same width as regular elements */
    /* also ensures consistent width as items switch columns (conditional left/right-margins would also work) */
    /* also helps avoid scroll bar on desktop (which conditional left/right margins would not)*/
    margin-right: 8px;
  }
  /* under a zoom a short page must still bring the header to the window's top: the first column,
     which holds the padding above the header, is at least one view tall ON SCREEN whatever the
     zoom (`--zoom-factor`, set with the zoom); with the matching bottom padding of the items that
     leaves a full view below the header's place. `--view-height` is the height in pixels that
     the route measures where it replaces `vh` (updateVerticalPadding: everywhere but iOS).
     Only in a window that has had a zoom (`zoomed`, set with the first one and kept): without
     one, a page too short to reach its header stays as it was */
  .items:global(.zoomed) .column:first-child {
    min-height: calc(var(--view-height, 100vh) / var(--zoom-factor, 1));
  }
  /* column padding allows scrolling top items to ~anywhere on screen */
  .column-padding {
    height: 85vh;
  }
  .column:first-child .column-padding {
    background: #171717; /* matches .header-container unfocused background */
  }
  .column:first-child.editorFocused .column-padding {
    background: #222; /* matches .header-container focused background */
  }

  /* single-column layout can remove margin since there is no concern of having columns w/ same width */
  .column:not(.multi-column) {
    margin-right: 1px; /* consistent w/ 1px padding-left of .super-container */
  }
  /* multi-column layout can add padding on left for symmetry */
  .items.multi-column {
    padding-left: 8px;
    box-sizing: border-box; /* include added padding */
  }

  .items:not(.focused) :global(.item-menu),
  .items:not(.focused) :global(.log-summary),
  .items:not(.focused) :global(.deps-summary),
  .items:not(.focused) :global(.dependents-summary),
  .items:not(.focused) :global(.deps-and-dependents) {
    opacity: 0.5 !important;
  }
  .items:not(.focused) :global(.column-padding),
  .items:not(.focused) :global(.header) {
    opacity: 0.5;
  }
  .items:not(.focused) .header :global(.buttons) {
    opacity: 0;
  }
  .items:not(.focused) :global(.super-container),
  .items:not(.focused) :global(.toggle) {
    opacity: 0.75;
  }
  .items:not(.focused) :global(.super-container.target_context) {
    opacity: 0.85;
  }
  /* (an item that can be pushed or previewed dims as any other item of its kind: to 0.75, to 0.85
     as context of the target, and only a target or an edited item stays at 0.95, its menu at the
     0.5 above as every item's. its border, which this kept readable, is a circle by its number
     since 2026-11-19, and a brighter item read as an odd one) */
  .items:not(.focused) :global(.super-container:is(.target, .editing)) {
    opacity: 0.95;
  }

  .column.hidden {
    position: absolute;
    left: -100000px;
    /* right: 750px; */
    /* the following (when used together) work even if hidden column is on screen */
    visibility: hidden;
    opacity: 0;
    pointer-events: none;
    z-index: -10;
  }

  .section-separator {
    display: flex;
    align-items: center;
    justify-content: center;
    margin: 4px 0;
    height: 72px; /* + margins = separatorHeight used in updateItemLayout */
    color: #444; /* same as time indicators */
    /* background: #171717; */
    background: repeating-linear-gradient(45deg, #171717, #171717 8px, #000 8px, #000 16px);
    font-size: 16px;
    font-weight: 600;
  }
  .section-separator .arrows {
    margin-bottom: 5px; /* aligns better w/ surrounding text */
    /* font-family: 'JetBrains Mono', monospace; */
    font-family: monospace; /* down arrow looks too large w/ JetBrains Mono */
    font-weight: 300;
    font-size: 40px;
  }
  .section-separator .arrows:first-of-type {
    margin-right: 3px; /* extra spacing for diagonal/sideways arrows pointing at other columns */
  }
  .section-separator .arrows:not(:first-of-type) {
    margin-right: -2px; /* remove some spacing next to down arrow */
  }
  .section-separator hr {
    display: none;
    /* display: inline-block; */
    vertical-align: middle;
    background: transparent;
    border: 0;
    border-top: 3px dashed #444;
    height: 0; /* disappears if both height and border are 0 */
    width: 25%;
    margin: 0 15px;
  }

  /* allow time strings to overlap preceding section separators */
  .section-separator + :global(.super-container.timed) {
    margin-top: -29px; /* align bottom of .time w/ bottom edge of separator */
  }
  .section-separator + :global(.super-container.timed :is(.time, .item-meta)) {
    margin-bottom: 9px; /* 4px + 5px compensation for .super-container margin-top */
    background: black;
  }
  .section-separator + :global(.super-container.timed .time) {
    margin-left: -1px; /* align w/ left edge of separator */
    border-top-right-radius: 5px;
  }

  /* allow time strings to overlap preceding .toggle */
  .toggle + :global(.super-container.timed) {
    margin-top: -24px;
  }
  .toggle {
    display: flex;
    justify-content: center;
    align-items: center;
    color: #999;
    background: #222;
    /* color: black; */
    /* background: #666; */
    font-weight: 600;
    border-radius: 4px;
    cursor: pointer;
    width: fit-content;
    white-space: nowrap;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }
  .toggle .count {
    font-size: 80%;
    font-weight: 400;
    color: #777;
    display: none;
  }
  .toggle.show {
    font-size: 20px;
    margin: 20px auto;
    padding: 15px 25px;
  }
  .toggle.show .count {
    margin-left: 25px;
  }
  .toggle.hide {
    font-size: 16px;
    margin: 14px auto;
    padding: 10px 20px;
  }
  .toggle.hide .count {
    margin-left: 20px;
  }
  .toggle + .toggle {
    display: none;
  }

  .history {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
  }
  .history-container {
    position: absolute;
    bottom: 0; /* align bottom of history w/ top of header */
    left: 0;
    right: 0;
    pointer-events: none;
  }
  .history-item {
    color: #444;
    pointer-events: auto;
    font-family: 'JetBrains Mono', monospace;
    font-size: 14px;
    white-space: nowrap;
    max-width: calc(100% - 12px);
    box-sizing: border-box;
    overflow: hidden;
    text-overflow: ellipsis;
    border-radius: 4px;
    padding: 5px;
    margin-left: 12px; /* 12 margin + 5 padding = 17 text indent (10 header + 10 editor + 1 border - 4 editor margin); has to be updated if header padding-left is reduced <10 on smaller screens below */
    margin-bottom: 2px;
    width: fit-content;
    cursor: pointer;
  }
  .history-item.current {
    color: #777;
  }
  .history-item:last-child {
    /* the last entry's box ends where its text is cut, 180 px before the list's right edge (12 margin-left + 180), as its
       text always was: no part of it reaches the editor buttons, whose left edge stands 176 to 178 px from that edge by
       the font their labels are drawn in (the row measures the Create button with both fonts) */
    padding-right: 0;
    max-width: calc(100% - 192px);
  }

  /* override italic comment style of sunburst */
  :global(.hljs-comment) {
    font-style: normal;
    color: #666;
  }

  /* adapt to smaller windows/devices */
  @media only screen and (max-width: 600px) {
    .column:not(.multi-column) {
      margin-right: 0; /* consistent w/ 0 padding-left of .super-container on small screen */
    }
    .header-container {
      /*padding-left: 1px;*/ /* matches 1px container border, no super-container padding */
      padding-left: 10px; /* not best use of space, but looks good and avoids edge on curved screens */
      padding-right: 6px; /* reduced padding to save space */
    }
    .user {
      height: 52px; /* 41px = height of single-line editor (on narrow window) */
      width: 52px;
      min-width: 52px;
    }
  }
</style>
