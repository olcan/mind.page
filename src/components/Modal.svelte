<script lang="ts">
  const marked = globalThis['marked'] // imported (and set up) in client.ts
  import { tick } from 'svelte'
  import { escapedUrlChar, escapedUrlEntity, numberWithCommas } from '../util.js'
  import { eventKey } from '../event_key'
  import { computePageCoverPlacement } from '../modal_cover'
  import { SCROLLER_MODE_ATTR } from '../scroller_trial'
  import type { FullAutoFill } from 'svelte/elements'
  export let onPastedImage = (url: string, file: File, size_handler = null) => {}
  export let onShow = () => {}

  let content = ''
  let confirm = ''
  let cancel = ''
  let extra = ''
  type ModalCopy = { label: string; getText: () => string }
  let copy: ModalCopy | null = null
  let copyStatus = ''
  let copyFallback = ''
  let copyPending: Promise<unknown> | null = null
  let copyField: HTMLTextAreaElement | null = null
  let copyButton: HTMLButtonElement | null = null
  let input = null
  let password = false
  let username = ''
  let autocomplete: FullAutoFill = ''
  let images = false
  let style = ''
  let canConfirm = (input: string) => input == null || input.length > 0 // confirm by default for non-input modal
  let onConfirm = (input = null) => {}
  let onCancel = () => {}
  let onExtra = () => {}
  let background = '' // can be "confirm", "cancel", or "block"; default ("") is block OR close if no confirm/cancel buttons
  let passthrough = false // pass clicks on non-input/button/_clickable elements to background?
  let trustedConfirm = false // opt-in: require trusted activation bound to this shown modal
  let selected_images = [] // used internally for file input
  let ready_image_count = 0
  let _visible = false
  let lastActiveElement = null // element last active when _visible=true (triggering blur and input focus)
  let lastKeyDown: KeyboardEvent = null // the page's last keydown, noted at the window in the capture phase (before its target's and the bubble phase's handlers)
  let keyAtShow: KeyboardEvent = null // lastKeyDown when the visible modal was shown (see onKeyDown)
  type ModalButton = 'copy' | 'cancel' | 'extra' | 'confirm'
  let lit: ModalButton | null = null // keyboard-highlighted dialog button (cleared on open, close, button change, or focus inside the dialog)
  let litResetCount = 0
  function clearLit() {
    lit = null
    litResetCount++
  }
  function resetCopyState() {
    copyStatus = ''
    copyFallback = ''
    copyPending = null
  }
  let pointerMoved = false // true after a real non-touch pointer move since the modal was shown
  let lastPointer: [number, number] | null = null
  function onPointerMove(e: PointerEvent) {
    if (e.pointerType == 'touch') return
    const [x, y] = lastPointer ?? [e.screenX - e.movementX, e.screenY - e.movementY]
    lastPointer = [e.screenX, e.screenY]
    if (_visible && (e.screenX != x || e.screenY != y)) pointerMoved = true
  }
  let enabled = false
  $: enabled =
    canConfirm(input) && (!images || (selected_images.length > 0 && ready_image_count == selected_images.length))

  const defaults = {
    content,
    confirm,
    cancel,
    extra,
    copy,
    input,
    password,
    username,
    autocomplete,
    images,
    style,
    canConfirm,
    onConfirm,
    onCancel,
    onExtra,
    background,
    passthrough,
    trustedConfirm,
  }

  let inputelem: HTMLInputElement
  let pending_options = new Map() // options for pending modals
  let pending_outputs = new Map() // outputs for cancelled modals
  let promise_pending // promise for all modals (visible AND pending)
  let promise_visible // promise for currently visible modal
  let resolve_visible // resolve callback for visible promise
  // restore prior focus without scrolling an out-of-view MindBox or editor back into the viewport
  function restoreFocus() {
    lastActiveElement?.focus({ preventScroll: true })
    lastActiveElement = null
  }
  export function show(options) {
    const promise = (promise_pending = Promise.allSettled([promise_pending]).then(
      () =>
        new Promise(resolve => {
          promise_visible = promise
          resolve_visible = resolve
          // fetch/remove options from pending option map
          // if no options, modal was cancelled before shown
          const options = pending_options.get(promise)
          pending_options.delete(promise)
          if (!options) {
            const output = pending_outputs.get(promise)
            pending_outputs.delete(promise)
            restoreFocus()
            _visible = false
            clearLit()
            resetCopyState()
            promise_visible = null
            resolve_visible(output)
            resolve_visible = null
            return
          }
          ;({
            content,
            confirm,
            cancel,
            extra,
            copy,
            input,
            password,
            username,
            autocomplete,
            images,
            style,
            canConfirm,
            onConfirm,
            onCancel,
            onExtra,
            background,
            passthrough,
            trustedConfirm,
          } = Object.assign({ ...defaults }, options))
          // console.debug(options, confirm, cancel);
          selected_images = []
          ready_image_count = 0
          clearLit()
          resetCopyState()
          pointerMoved = false
          _visible = true
          onShow()
          keyAtShow = lastKeyDown
          lastActiveElement ??= document.activeElement
          ;(document.activeElement as HTMLElement)?.blur()

          // hacky "fix" for Chrome autofill onchange bug https://stackoverflow.com/a/62199697
          // chrome fails to trigger onchange and enable confirm button despite autofill
          const browser = new window['UAParser'](navigator.userAgent).getBrowser().name
          if (browser == 'Chrome' && input != null && autocomplete) {
            const promise_visible_at_dispatch = promise_visible
            const checkForChromeAutofill = () => {
              if (promise_visible != promise_visible_at_dispatch) return // cancel
              try {
                if (inputelem?.matches(':-internal-autofill-selected')) {
                  input = inputelem.value // did not work in experiments but just in case
                  enabled = true
                  return
                }
                setTimeout(checkForChromeAutofill, 100)
              } catch (e) {
                // report errors as warnings
                console.warn(e)
              }
            }
            checkForChromeAutofill() // start checking
          }
        })
    ))
    // store options in pending_options, subject to change in update()
    pending_options.set(promise, options)
    return promise
  }

  // update specific modal identified by its promise
  // could be any modal, visible or pending
  export function update(promise, options) {
    // if modal is not visible yet, just update pending options and return
    if (promise_visible != promise) {
      if (!pending_options.has(promise)) throw new Error(`invalid promise for modal update`)
      pending_options.set(promise, options)
      return promise
    }
    // update visible modal
    const prevCopy = copy
    const prevButtons = [copy?.label ?? '', cancel, extra, confirm]
    ;({
      content,
      confirm,
      cancel,
      extra,
      copy,
      input,
      password,
      username,
      autocomplete,
      images,
      style,
      canConfirm,
      onConfirm,
      onCancel,
      onExtra,
      background,
      passthrough,
      trustedConfirm,
    } = Object.assign(
      {
        content,
        confirm,
        cancel,
        extra,
        copy,
        input,
        password,
        username,
        autocomplete,
        images,
        style,
        canConfirm,
        onConfirm,
        onCancel,
        onExtra,
        background,
        passthrough,
        trustedConfirm,
      },
      options
    ))
    if (copy !== prevCopy) resetCopyState()
    if (
      (copy?.label ?? '') !== prevButtons[0] ||
      cancel !== prevButtons[1] ||
      extra !== prevButtons[2] ||
      confirm !== prevButtons[3]
    )
      clearLit()
    return promise
  }

  // close/cancel all modals or specific modal identified by its promise
  // can also resolve specific modal w/ specified output
  export function close(promise = undefined, output = undefined) {
    if (!promise) {
      // cancel all pending modals w/ undefined output
      if (output) throw new Error(`can not return output when closing all modals`)
      pending_options.clear() // cancel all pending modals
      // NOTE: we allow modals closed earlier to get any specified outputs
      // pending_outputs.clear() // also clear pending outputs (forcing undefined)
    } else {
      // close specified modal
      // if modal is not visible yet, just cancel and return
      // cancel means move promise from pending_options to pending_outputs
      if (promise_visible != promise) {
        if (!pending_options.has(promise)) throw new Error(`invalid promise for modal close`)
        pending_options.delete(promise) // cancel promise
        pending_outputs.set(promise, output) // save output for resolve
        return promise
      }
    }
    // resolve and close any visible modal
    if (_visible) {
      restoreFocus()
      _visible = false
      clearLit()
      resetCopyState()
      promise_visible = null
      resolve_visible(output)
      resolve_visible = null
    }
    return promise
  }

  // returns true iff specified (or any) modal is visible
  export function visible(promise = undefined) {
    if (promise) return promise_visible == promise
    return _visible
  }

  function _onConfirm(e = null) {
    if (trustedConfirm && e?.isTrusted !== true) return
    if (e?.button != null && (e.button !== 0 || e.ctrlKey)) return
    e?.stopPropagation()
    e?.preventDefault()
    if (!enabled) return
    const output = images ? selected_images : input != null ? input : true
    onConfirm(output)
    // resolve and close visible modal (unless alredy closed in onConfirm)
    if (_visible) {
      restoreFocus()
      _visible = false
      clearLit()
      resetCopyState()
      promise_visible = null
      resolve_visible(output)
      resolve_visible = null
    }
  }

  function _onCancel(e = null) {
    e?.stopPropagation()
    e?.preventDefault()
    if (!cancel) return
    onCancel()
    // resolve and close visible modal
    const output = images ? [] : input != null ? null : false
    restoreFocus()
    _visible = false
    clearLit()
    resetCopyState()
    promise_visible = null
    resolve_visible(output)
    resolve_visible = null
  }

  function _onExtra(e = null) {
    if (e?.button != null && (e.button !== 0 || e.ctrlKey)) return
    e?.stopPropagation()
    e?.preventDefault()
    if (!extra) return
    onExtra()
    // resolve and close visible modal (unless already closed in onExtra)
    if (_visible) close(promise_visible, 'extra')
  }

  async function _onCopy(e: MouseEvent | KeyboardEvent | null = null) {
    if (e && 'button' in e && e.button != null && (e.button !== 0 || e.ctrlKey)) return
    e?.stopPropagation()
    e?.preventDefault()
    const dlg = promise_visible
    if (!copy || !dlg) return
    clearLit()
    if (copyPending === dlg) {
      if (e?.type === 'click') copyButton?.blur()
      return
    }
    const text = copy.getText()
    if (!text) {
      copyFallback = ''
      copyStatus = 'Nothing to copy.'
      if (e?.type === 'click') copyButton?.blur()
      return
    }
    copyPending = dlg
    copyFallback = ''
    copyStatus = 'Copying…'
    try {
      const writing = navigator.clipboard.writeText(text)
      if (e?.type === 'click') copyButton?.blur()
      await writing
      if (promise_visible !== dlg) return
      copyPending = null
      copyStatus = 'Text copied.'
    } catch {
      if (promise_visible !== dlg) return
      copyPending = null
      copyStatus = 'Could not copy to the clipboard. Select and copy the text below:'
      copyFallback = text
      await tick()
      if (promise_visible !== dlg || !copyField) return
      copyField.focus()
      copyField.select()
    }
  }

  let modaldiv

  function isPageScroller() {
    return typeof document !== 'undefined' && document.documentElement?.getAttribute(SCROLLER_MODE_ATTR) === 'page'
  }

  function modalHasFocusedInput() {
    const active = document.activeElement
    if (!active || !modaldiv?.contains(active)) return false
    const tag = active.tagName
    return tag === 'INPUT' || tag === 'TEXTAREA' || (active as HTMLElement).isContentEditable === true
  }

  const LATE_CHECK_DELAYS_MS = [500, 1500]
  const FOCUSED_SCROLL_SETTLE_MS = 150

  // Svelte action on `.background`: in Page mode, positions the open cover as an element of the
  // page at the visible glass, watches underlying page extent so shrinks re-clamp, blocks root
  // scrolling from the backdrop, runs bounded late checks after open/geometry changes, and clears
  // all inline styles on close. Implemented as an action so DOM writes never mutate reactive state.
  function pageCover(node: HTMLDivElement, visible: boolean) {
    let open = visible
    let active = false
    let openToken = 0
    let placeTimer: ReturnType<typeof setTimeout> | null = null
    let focusedScrollTimer: ReturnType<typeof setTimeout> | null = null
    let pendingUnconditional = false
    let pendingLateChecks = false
    let lateTimers: ReturnType<typeof setTimeout>[] = []
    let contentObserver: ResizeObserver | null = null
    let lastPlacedHeight = 0
    let lastSig = ''

    const cancelFocusedScrollCheck = () => {
      if (focusedScrollTimer !== null) {
        clearTimeout(focusedScrollTimer)
        focusedScrollTimer = null
      }
    }

    const cancelLateChecks = () => {
      for (const t of lateTimers) clearTimeout(t)
      lateTimers = []
    }

    const isInModal = (target: EventTarget | null) =>
      !!modaldiv && target instanceof Node && modaldiv.contains(target)

    const onWheel = (e: WheelEvent) => {
      if (!isInModal(e.target)) e.preventDefault()
    }
    const onTouchMove = (e: TouchEvent) => {
      if (!e.touches || e.touches.length !== 1 || !isInModal(e.target)) e.preventDefault()
    }

    const sig = () => {
      const root = document.documentElement
      const vv = window.visualViewport
      const r = node.getBoundingClientRect()
      return [
        vv?.pageTop ?? '',
        vv?.offsetTop ?? '',
        vv?.height ?? '',
        Math.round(window.scrollY),
        Math.round(window.innerHeight),
        root.clientHeight,
        root.scrollHeight,
        Math.round(r.top),
        Math.round(r.height),
      ].join('|')
    }

    const place = (force = false) => {
      if (!open || !isPageScroller() || !node.classList.contains('visible')) return
      if (!force && lastSig !== '' && sig() === lastSig) return
      node.style.top = '0px'
      node.style.height = '0px'
      const root = document.documentElement
      const vv = window.visualViewport
      const naturalScrollHeight = root.scrollHeight
      let next = computePageCoverPlacement({
        pageTop: vv?.pageTop,
        scrollY: window.scrollY,
        innerHeight: window.innerHeight,
        naturalScrollHeight,
      })
      node.style.top = `${next.top}px`
      node.style.height = `${next.height}px`
      const r = node.getBoundingClientRect()
      const adjusted = computePageCoverPlacement({
        pageTop: next.top,
        scrollY: next.top,
        innerHeight: next.height,
        naturalScrollHeight,
        rectTop: r.top,
      })
      if (adjusted.top !== next.top) {
        next = adjusted
        node.style.top = `${next.top}px`
      }
      lastPlacedHeight = next.height
      lastSig = sig()
    }

    // Bounded late checks after open and geometry changes (replacing perpetual 250 ms polling):
    // each tick compares one signature sample and skips unchanged or already-clamped frames.
    const armLateChecks = () => {
      cancelLateChecks()
      if (!open || !isPageScroller()) return
      for (const delay of LATE_CHECK_DELAYS_MS) {
        lateTimers.push(
          setTimeout(() => {
            if (!open || !isPageScroller()) return
            place(false)
          }, delay),
        )
      }
    }

    // One coalesced settled check when a window-only scroll is skipped while a dialog input has
    // focus: avoids fighting keyboard panning mid-motion while still catching document scrolls
    // that fire no visualViewport events once motion rests.
    const scheduleFocusedScrollCheck = () => {
      cancelFocusedScrollCheck()
      focusedScrollTimer = setTimeout(() => {
        focusedScrollTimer = null
        if (!open || !isPageScroller() || placeTimer !== null) return
        place(false)
      }, FOCUSED_SCROLL_SETTLE_MS)
    }

    // Coalesce all viewport/scroll updates into one macrotask so scroll listeners perform zero
    // layout reads inside a WebKit scroll dispatch and burst resize/scroll events place once.
    const schedulePlace = (opts?: { fromWindowScroll?: boolean; lateChecks?: boolean }) => {
      if (!opts?.fromWindowScroll) pendingUnconditional = true
      if (opts?.lateChecks) pendingLateChecks = true
      if (placeTimer !== null) return
      placeTimer = setTimeout(() => {
        placeTimer = null
        const unconditional = pendingUnconditional
        const lateChecks = pendingLateChecks
        pendingUnconditional = false
        pendingLateChecks = false
        if (!open || !isPageScroller()) return
        if (!unconditional && modalHasFocusedInput()) {
          scheduleFocusedScrollCheck()
          return
        }
        cancelFocusedScrollCheck()
        place(false)
        if (lateChecks) armLateChecks()
      }, 0)
    }

    const onViewportChange = () => schedulePlace({ lateChecks: true })
    const onWindowScroll = () => schedulePlace({ fromWindowScroll: true })
    const onVisualScroll = () => schedulePlace()

    // Watch the underlying page flow independently of the absolute cover: when trailing page
    // content shrinks while the cover sits at the page end, root.scrollHeight stays pinned by
    // the cover itself until we collapse and re-clamp to the new natural extent.
    const observeContent = () => {
      contentObserver?.disconnect()
      contentObserver = null
      if (typeof ResizeObserver !== 'function') return
      const targets: Element[] = []
      const itemsEl = document.querySelector('.items')
      if (itemsEl) targets.push(itemsEl)
      if (document.body && !targets.includes(document.body)) targets.push(document.body)
      if (!targets.length) return
      const heights = new Map<Element, number>()
      for (const el of targets) heights.set(el, el.getBoundingClientRect().height)
      contentObserver = new ResizeObserver(entries => {
        if (!open || !isPageScroller()) return
        let shrunk = false
        let grew = false
        for (const entry of entries) {
          const h = entry.target.getBoundingClientRect().height
          const prev = heights.get(entry.target)
          if (prev !== undefined) {
            if (h < prev - 0.5) shrunk = true
            else if (h > prev + 0.5) grew = true
          }
          heights.set(entry.target, h)
        }
        if (shrunk || (grew && lastPlacedHeight < window.innerHeight - 1)) {
          place(true)
          armLateChecks()
        }
      })
      for (const el of targets) contentObserver.observe(el)
    }

    const start = () => {
      if (!isPageScroller()) return
      const token = ++openToken
      if (!active) {
        active = true
        const vv = window.visualViewport
        window.addEventListener('resize', onViewportChange)
        window.addEventListener('orientationchange', onViewportChange)
        window.addEventListener('scroll', onWindowScroll, { passive: true })
        vv?.addEventListener('resize', onViewportChange)
        vv?.addEventListener('scroll', onVisualScroll)
        node.addEventListener('wheel', onWheel, { passive: false })
        node.addEventListener('touchmove', onTouchMove, { passive: false })
      }
      tick().then(() => {
        if (token !== openToken || !open || !isPageScroller()) return
        place(true)
        observeContent()
        armLateChecks()
      })
    }

    const stop = () => {
      openToken++
      if (active) {
        active = false
        const vv = window.visualViewport
        window.removeEventListener('resize', onViewportChange)
        window.removeEventListener('orientationchange', onViewportChange)
        window.removeEventListener('scroll', onWindowScroll)
        vv?.removeEventListener('resize', onViewportChange)
        vv?.removeEventListener('scroll', onVisualScroll)
        node.removeEventListener('wheel', onWheel)
        node.removeEventListener('touchmove', onTouchMove)
      }
      contentObserver?.disconnect()
      contentObserver = null
      if (placeTimer !== null) {
        clearTimeout(placeTimer)
        placeTimer = null
      }
      pendingUnconditional = false
      pendingLateChecks = false
      cancelFocusedScrollCheck()
      cancelLateChecks()
      lastPlacedHeight = 0
      lastSig = ''
      node.style.top = ''
      node.style.height = ''
    }

    if (open) start()
    return {
      update(nextVisible: boolean) {
        if (nextVisible === open) return
        open = nextVisible
        if (open) start()
        else stop()
      },
      destroy() {
        open = false
        stop()
      },
    }
  }

  // returns true iff elem is inside the modal dialog
  export function contains(elem: Node | null = null) {
    return Boolean(elem && modaldiv?.contains(elem))
  }
  function onBackgroundClick(e = null) {
    if (modaldiv.contains(e?.target)) {
      if (!passthrough) return // ignore click on modal w/o passthrough mode
      if (e.target.closest('input, button, [_clickable]')) return // ignore click on interactive element
      if (
        window.getSelection().type == 'Range' &&
        (e.target.contains(window.getSelection().anchorNode) || e.target.contains(window.getSelection().focusNode))
      )
        return // ignore click when text is selected in target element
      // otherwise pass through to background ...
    }
    e?.stopPropagation()
    e?.preventDefault()
    if (!copy && !confirm && !cancel && !extra && background.toLowerCase() != 'block') close(promise_visible)
    else if (confirm && background.toLowerCase() == 'confirm') _onConfirm(e)
    else if (cancel && background.toLowerCase() == 'cancel') _onCancel(e)
    // else block
  }

  const ARROW_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'])

  function shownButtons(): ModalButton[] {
    const out: ModalButton[] = []
    if (copy) out.push('copy')
    if (cancel) out.push('cancel')
    if (extra) out.push('extra')
    if (confirm) out.push('confirm')
    return out
  }

  function onModalFocusIn() {
    clearLit()
  }

  function moveLit(key: string, stops: ModalButton[]) {
    if (!stops.length) return
    if (lit == null) {
      lit = stops[0]
      return
    }
    const i = stops.indexOf(lit)
    if (i < 0) {
      lit = stops[0]
      return
    }
    if (key == 'ArrowLeft') lit = stops[Math.max(0, i - 1)]
    else if (key == 'ArrowRight') lit = stops[Math.min(stops.length - 1, i + 1)]
  }

  function onKeyDown(e: KeyboardEvent) {
    const key = eventKey(e) // physical code, except a character on a remapped keycode
    // NOTE: modal is on top of the page and handles ALL key events
    if (!_visible) return // ignore if not visible
    const alreadyPrevented = e.defaultPrevented
    const target = e.target as HTMLElement | null
    const copyFocused = !!copy && !!copyButton && (target === copyButton || document.activeElement === copyButton)
    const copyFocusKey =
      copyFocused &&
      (key == 'Enter' || key == 'Space' || key == ' ') &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey

    // always stop Enter and Escape (and focused Space on the copy button)
    // also stop all non-modal non-modifier key events as a modal should
    if (
      key == 'Enter' ||
      key == 'Escape' ||
      copyFocusKey ||
      (!target?.closest?.('.modal') && !e.metaKey && !e.ctrlKey && !e.altKey)
    ) {
      e.stopPropagation()
      e.preventDefault()
    }

    // the keydown that opened the modal is not its answer, and neither are a held key's repeats:
    // that one event (the page's last keydown when the modal was shown) and every repeat are
    // ignored, no more (the timer below still applies a key to whatever modal is visible when it
    // runs). a modal shown by the microtasks of a keydown handler (the create key on an unnamed
    // item, /_rename entered with the mindbox unfocused: index.svelte) can be visible before this
    // listener gets that same event, which then confirmed it unseen (2026-11-17); where this
    // listener gets the event first, the modal is still hidden and the check above returns
    if (e.repeat || e == keyAtShow) return

    if (copyFocusKey) {
      if (!alreadyPrevented) void _onCopy(e)
      return
    }

    // (a key sent to the document or the window itself has a target without `closest`: it is outside)
    const outsideDialog = !target?.closest?.('.modal') && !contains(document.activeElement)
    const stops = shownButtons()
    const handlesArrow =
      ARROW_KEYS.has(key) &&
      outsideDialog &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      !e.shiftKey &&
      !alreadyPrevented &&
      stops.length > 0
    if (handlesArrow) {
      moveLit(key, stops)
      return
    }

    // handle highlighted Copy synchronously before the generic timer so clipboard writes keep
    // user activation and cannot leave a stale highlight behind
    if (key == 'Enter' && outsideDialog && lit == 'copy') {
      void _onCopy(e)
      return
    }

    // dispatch to keep modal visible and prevent handling by window onKeyDown (in Index.svelte)
    const shownAtKey = promise_visible
    const choiceAtKey = key == 'Enter' && outsideDialog ? lit : null
    const resetAtKey = litResetCount
    const enabledAtKey = choiceAtKey == 'confirm' && enabled
    setTimeout(() => {
      if (key == 'Enter') {
        if (choiceAtKey == null) {
          if (!trustedConfirm || promise_visible === shownAtKey) _onConfirm(e)
        } else if (promise_visible === shownAtKey && litResetCount === resetAtKey) {
          if (choiceAtKey == 'cancel') _onCancel()
          else if (choiceAtKey == 'extra') _onExtra()
          else if (enabledAtKey && enabled) _onConfirm(e)
        }
      } else if (key == 'Escape') {
        if (cancel) _onCancel()
        else onBackgroundClick()
      }
    })
  }

  function onFilesSelected(e) {
    let input = e.target as HTMLInputElement
    selected_images = []
    ready_image_count = 0
    Array.from(input.files).map((file, index) => {
      const url = URL.createObjectURL(file)
      let image = {
        url: url,
        name: file.name,
        type: file.type,
        fname: null,
        size: null,
      }
      selected_images.push(image)
      Promise.resolve(
        onPastedImage(url, file, size => {
          if (selected_images[index]?.url != url) return // cancelled
          selected_images[index].size = size
        })
      ).then(fname => {
        if (selected_images[index]?.url != url) return // cancelled
        selected_images[index].fname = fname
        ready_image_count++
      })
    })
  }

  function replaceNakedURLs(text) {
    // replace naked urls w/ links <a href="$1" target="_blank">$1</a>
    // similar to replaceURLs in Item.svelte but applied _after_ markdown->html conversion
    // means this can replace urls e.g. in code blocks
    // the markdown->html conversion escapes the text, so the url characters are the escaped-html
    // ones (escapedUrlChar in util.js): a closing `&quot;` ends the url, an `&amp;` stays in it
    const url_regex = new RegExp(`(^|.?)(https?:\\/\\/${escapedUrlChar('[^\\s)<"]')}*)`, 'g')
    const entity_end = new RegExp(`${escapedUrlEntity}$`)
    return text.replace(url_regex, (m, pfx, url) => {
      // try to maintain html attributes, other url strings, etc
      if (pfx.match(/[="'`:]$/)) return m // : can be from generated urls, e.g. blob:http://localhost//...
      // move certain suffixes out of url into suffix (the `;` of a kept entity is not one)
      let sfx = entity_end.test(url) ? '' : (url.match(/(?:[\.,;:]|:\d+:\d+)$/)?.pop() ?? '')
      if (sfx) url = url.slice(0, -sfx.length)
      try {
        let obj = new URL(url)
        return `${pfx}<a href="${url}" target="_blank">${url}</a>${sfx}`
      } catch (_) {
        return pfx + url + sfx
      }
    })
  }
</script>

<div class="background" class:visible={_visible} use:pageCover={_visible} on:click={onBackgroundClick}>
  <div class="modal" {style} bind:this={modaldiv} on:focusin|capture={onModalFocusIn}>
    {#if content}{@html replaceNakedURLs(marked.parse(content, { breaks: true }))}{/if}
    {#if input != null}
      <!-- for Chrome warnings, we wrap in form and add username of type "text" -->
      <form>
        {#if password}
          <input type="text" name="username" value={username} autocomplete="username" style="display:none" />
          <input
            id="modal-input"
            type="password"
            name="password"
            bind:value={input}
            bind:this={inputelem}
            {autocomplete}
            on:keydown={onKeyDown}
          />
        {:else}
          <input id="modal-input" bind:value={input} on:keydown={onKeyDown} bind:this={inputelem} {autocomplete} />
        {/if}
      </form>
    {/if}
    {#if images}
      <form>
        <label class="button" data-haptic="tap">
          Select Images
          <input type="file" accept="image/*,application/pdf" multiple on:input={onFilesSelected} />
        </label>
      </form>
      {#if selected_images.length > 0}
        <div class="uploads">
          {#each selected_images as image (image.url)}
            {#if image.fname}
              Ready to insert "{image.name}" ({numberWithCommas(Math.ceil(image.size / 1024))} KB) as "{image.fname}".
            {:else if image.size != null}
              {window['_user'].uid == 'anonymous' ? 'Processing' : 'Uploading'} "{image.name}" ({numberWithCommas(
                Math.ceil(image.size / 1024)
              )} KB) ...
            {:else}
              {window['_user'].uid == 'anonymous' ? 'Processing' : 'Uploading'} "{image.name}" ...
            {/if}
            <br />
          {/each}
        </div>
      {/if}
    {/if}
    {#if _visible && copyStatus}
      <div class="copy-status" role="status">{copyStatus}</div>
    {/if}
    {#if _visible && copyFallback}
      <textarea
        class="copy-fallback"
        readonly
        rows="5"
        aria-label="Unsaved text to copy"
        bind:this={copyField}
        value={copyFallback}
      ></textarea>
    {/if}
    {#if copy || confirm || cancel || extra}
      <div class="buttons" class:hoverable={pointerMoved}>
        {#if copy}
          <button
            type="button"
            class="button copy"
            class:lit={lit == 'copy'}
            aria-busy={copyPending === promise_visible}
            bind:this={copyButton}
            on:click={_onCopy}
          >
            {copy.label}
          </button>
        {/if}
        {#if cancel}
          <div class="button cancel" data-haptic="tap" class:lit={lit == 'cancel'} on:mousedown={_onCancel} on:touchend={_onCancel}>
            {cancel}
          </div>
        {/if}
        {#if extra}
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <div class="button extra" data-haptic="tap" class:lit={lit == 'extra'} on:mousedown={_onExtra} on:touchend={_onExtra}>
            {extra}
          </div>
        {/if}
        {#if confirm}
          <div
            class="button confirm"
            class:enabled
            data-haptic={enabled ? 'tap' : 'off'}
            class:lit={lit == 'confirm'}
            on:mousedown={_onConfirm}
            on:touchend={_onConfirm}
          >
            {confirm}
          </div>
        {/if}
      </div>
    {/if}
  </div>
</div>

{#if _visible}
  <script>
    setTimeout(() => {
      document.activeElement?.blur()
      // auto-focus/select input
      const input = document.querySelector('#modal-input')
      if (input) {
        input.setSelectionRange(0, input.value.length)
        input.focus()
      }
    })
  </script>
{/if}

<svelte:window on:keydown|capture={e => (lastKeyDown = e)} on:keydown={onKeyDown} on:pointermove|capture={onPointerMove} />

<style>
  .background {
    position: fixed;
    z-index: 100;
    top: 0;
    left: 0;
    display: flex;
    width: 100%;
    height: 100%;
    justify-content: center;
    align-items: center;
    min-height: 100%;
    background: rgba(17, 17, 17, 0.8);
    visibility: hidden;
  }
  .background.visible {
    visibility: visible;
    -webkit-backdrop-filter: blur(2px);
    backdrop-filter: blur(2px);
  }
  /* trial option: hide only this closed dialog backdrop, leaving the editor's .backdrop alone */
  :global(html[data-scroller='page'][data-scroller-hide-backdrop='1']) .background:not(.visible) {
    display: none;
  }
  /* Page mode: keep the open cover in document flow (position:absolute at the visible glass) so a
     displaced fixed frame on the foldable cannot uncover the bottom band or shift .modal; closed
     .background stays fixed so it never extends scrollHeight */
  :global(html[data-scroller='page']) .background.visible {
    position: absolute;
    min-height: 0;
    overflow: hidden;
    touch-action: none;
    overscroll-behavior: none;
  }
  :global(html[data-scroller='page']) .background.visible .modal {
    max-height: 100%;
    overflow: auto;
    touch-action: pan-x pan-y;
    overscroll-behavior: contain;
  }
  :global(html[data-scroller='page']) .background.visible :global(.modal pre),
  :global(html[data-scroller='page']) .background.visible :global(.modal .delete-list),
  :global(html[data-scroller='page']) .background.visible :global(.modal .shortcuts-menu),
  :global(html[data-scroller='page']) .background.visible :global(.modal .unsaved-items),
  :global(html[data-scroller='page']) .background.visible :global(.modal .copy-fallback) {
    overscroll-behavior: contain;
  }
  /* marked native shell: keep backdrop full-screen (including Page measured placement) while
     bounding dialogs and their scrollable contents/actions inside the safe area on short screens */
  :global(html[data-mindpage-edges][data-translucent='active']) .background {
    box-sizing: border-box;
    padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px)
      env(safe-area-inset-left, 0px);
  }
  :global(html[data-mindpage-edges][data-translucent='active']) .background.visible .modal {
    max-height: 100% !important;
    overflow: auto;
    overscroll-behavior: contain;
  }
  .modal {
    box-sizing: border-box;
    /* note we use css variables that can be modified in style attribute */
    height: auto;
    /* width + max-width works best across devices, including android chrome */
    width: 500px;
    max-width: 100%;
    background: #eee;
    border-radius: 5px;
    padding: 20px;
    /* padding-bottom: 30px; */
    color: black;
    font-size: 17px;
    line-height: 24px;
    font-weight: 400;
    word-wrap: break-word; /* same as .item */
  }
  :global(.modal a) {
    color: #79e;
    text-decoration: none;
  }
  input {
    -webkit-appearance: none;
    appearance: none;
    font-size: 20px;
    border-radius: 4px;
    border: 1px solid #ddd;
    background: white;
    padding: 5px;
    width: 100%;
    box-sizing: border-box;
    margin: 10px 0;
  }
  input[type='file'] {
    display: none;
  }
  label.button {
    margin-left: 0;
    width: 100%;
    box-sizing: border-box;
    margin-top: 15px;
    font-weight: 600;
    font-size: 20px;
  }
  .uploads {
    padding: 10px 0;
    font-size: 16px;
    color: #666;
  }

  .buttons {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 10px;
    flex-shrink: 0;
    font-size: 20px;
    margin-left: auto;
    width: fit-content;
    padding-top: 15px;
    font-weight: 600;
  }
  :global(.modal .delete-list) {
    overflow-y: auto;
    min-height: 0;
  }
  .button {
    display: inline-flex;
    justify-content: center;
    align-items: center;
    cursor: pointer;
    border-radius: 5px;
    background: #fff;
    border: 1px solid #ddd;
    color: #59f; /* neutral enabled color */
    padding: 10px;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }
  .copy-status {
    margin-top: 10px;
    font-size: 15px;
    line-height: 21px;
    color: #333;
  }
  .copy-fallback {
    display: block;
    width: 100%;
    box-sizing: border-box;
    margin-top: 8px;
    padding: 8px;
    border: 1px solid #ccc;
    border-radius: 4px;
    background: #fff;
    color: #111;
    font-family: 'JetBrains Mono', monospace;
    font-size: 13px;
    line-height: 18px;
    min-height: 90px;
    max-height: 28vh;
    resize: vertical;
    overscroll-behavior: contain;
  }
  button.button {
    font: inherit;
    line-height: inherit;
    margin: 0;
  }
  .copy {
    color: #333;
  }
  .buttons.hoverable .copy:hover,
  .copy:active,
  .copy.lit {
    background: #333;
    color: white;
    border-color: white;
  }
  .buttons.hoverable .extra:hover,
  .extra:active,
  .extra.lit {
    background: #59f;
    color: white;
    border-color: white;
  }
  .confirm {
    color: #4b4;
  }
  .buttons.hoverable .confirm.enabled:hover,
  .confirm:active,
  .confirm.lit {
    background: #4b4;
    color: white;
    border-color: white;
  }
  .confirm:not(.enabled) {
    background: #ddd;
    border-color: #ddd;
    color: #999;
    cursor: not-allowed;
  }
  .button.lit {
    outline: 2px solid #59f;
    outline-offset: 2px;
  }

  .cancel {
    color: #f55;
  }
  .buttons.hoverable .cancel:hover,
  .cancel:active,
  .cancel.lit {
    background: #f55;
    color: white;
    border-color: white;
  }

  /* basic styling for markdown elements, similar to those in Item.svelte */
  :global(.modal code) {
    font-size: 15px; /* 2px smaller looks better */
    font-family: 'JetBrains Mono', monospace;
    font-weight: 400; /* heavier better w/ light modal background */
    background: #ddd;
    white-space: pre-wrap;
    padding: 2px 4px;
    border-radius: 4px;
  }
  :global(.modal > ul, .modal > ol) {
    padding-left: 35px;
    padding-bottom: 5px;
  }
  :global(.modal ul ul, .modal ol ol) {
    padding-left: 20px;
  }
  :global(.modal pre) {
    margin: 0;
    max-width: 100%;
    max-height: 40vh; /* max 40% of viewport height */
    overflow: auto; /* scroll paints both classic scrollbars even when nothing overflows */
    background: #222;
    border-radius: 4px;
    word-break: break-all; /* prevent horizontal expansion out of screen bounds */
  }
  :global(.modal pre > code) {
    display: block;
    color: #ddd;
    background: none;
    padding: 2px 5px;
    /* should be smaller than textarea (Editor.svelte) since modal has less width */
    font-size: 12px;
    line-height: 19px;
  }

  @media only screen and (max-width: 600px) {
    :global(.modal pre > code) {
      font-size: 11px;
      line-height: 18px;
    }
  }

  @media only screen and (max-width: 400px) {
    :global(.modal pre > code) {
      font-size: 10px;
      line-height: 17px;
    }
  }
</style>
