// Tack — click an element on the page, say what should change, and the note goes to the agent.
// MIT License. Fork of https://github.com/Dkibkalo/tack at 35c31e33925ae2624af6d0e30f5ba5863f84b59b (v0.6.0).
//
// This is the page side of the Curator extension's page-notes toolbar. It runs in the page's
// MAIN world and never starts by itself: the extension calls window.__tack.on({paused, since})
// after every page load in a tab where markup is on, and window.__tack.off() when markup is
// ended from the extension. Everything outside the page goes through ask() (a postMessage
// request answered by the extension's relay): a note is sent to the service as soon as it is
// saved and can afterwards only be deleted; pausing, ending markup and dictating are requests
// too. Notes live in localStorage until the service has them and the markup session moves on.
;(function () {
  var D = document, W = window, notes = [], active = false, paused = false
  var host, shadow, pins = [], raf = 0, oPush, oRepl
  var hoverEl = null, sticky = 0, picked = [], down = null, band = null
  var catcher, label
  var flying = {}                      // note id -> 1 while its source hint or its send is pending
  var INLINE = /^(B|I|EM|STRONG|SPAN|A|CODE|BR|SMALL|U|MARK|SUP|SUB)$/
  var ATTRS = ['alt', 'placeholder', 'title', 'aria-label', 'href', 'value']

  function path () { return location.pathname + location.search }
  function url () { return (location.origin && location.origin !== 'null' ? location.origin : '') + path() }
  function here () { return notes.filter(n => n.path === path()) }
  function byId (id) { return notes.find(n => n.id === id) }

  // --- Storage ---
  function nid () { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }
  function load () {
    var raw = null
    try { raw = JSON.parse(localStorage.getItem('tack_notes')) } catch (e) {}
    var list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.notes) ? raw.notes : [])
    return list.filter(n => n && (typeof n.note === 'string' || n.edit)).map(function (n) {
      if (!n.id || typeof n.id === 'number') n.id = nid()
      if (typeof n.path !== 'string') n.path = path()
      if (typeof n.note !== 'string') n.note = ''
      return n
    })
  }
  function save () {
    try { localStorage.setItem('tack_notes', JSON.stringify({ v: 3, notes: notes })) }
    catch (e) { toast('Не удалось сохранить — хранилище заполнено или закрыто') }
    updBar()
  }

  // --- Element identification ---
  function cssEsc (s) { return W.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/[^\w-]/g, '\\$&') }
  function uniq (root, s) { try { return root.querySelectorAll(s).length === 1 } catch (e) { return false } }
  function pathIn (el, root) {
    if (el.id && uniq(root, '#' + cssEsc(el.id))) return '#' + cssEsc(el.id)
    var tid = el.getAttribute && el.getAttribute('data-testid')
    if (tid) { var t = '[data-testid="' + tid.replace(/["\\]/g, '\\$&') + '"]'; if (uniq(root, t)) return t }
    var parts = []
    while (el && el.nodeType === 1 && el !== root && el !== D.body) {
      var p = el.parentElement; if (!p) break
      var tag = el.tagName.toLowerCase()
      var sibs = [].filter.call(p.children, c => c.tagName === el.tagName)
      parts.unshift(sibs.length > 1 ? tag + ':nth-of-type(' + (sibs.indexOf(el) + 1) + ')' : tag)
      el = p
    }
    return parts.join(' > ')
  }
  // Selectors cross OPEN shadow roots via " >>> ". Closed roots are not reachable.
  function sel (el) {
    var chain = [], cur = el, guard = 0
    while (cur && guard++ < 20) {
      var root = cur.getRootNode()
      chain.unshift(pathIn(cur, root === D ? D : root))
      if (W.ShadowRoot && root instanceof ShadowRoot) cur = root.host; else break
    }
    return chain.join(' >>> ')
  }
  function q (s) {
    if (!s) return null
    var parts = String(s).split(' >>> '), root = D, el = null
    for (var i = 0; i < parts.length; i++) {
      try { el = root.querySelector(parts[i]) } catch (e) { return null }
      if (!el) return null
      if (i < parts.length - 1) { if (!el.shadowRoot) return null; root = el.shadowRoot }
    }
    return el
  }
  function heading (el) {
    var hs = D.querySelectorAll('h1,h2,h3,h4,h5,h6'), best = ''
    for (var i = 0; i < hs.length; i++) {
      if (hs[i].compareDocumentPosition(el) & 4) best = hs[i].textContent.replace(/\s+/g, ' ').trim().slice(0, 80)
      else break
    }
    return best
  }
  function rawtxt (el) { return (el.textContent || '').replace(/\s+/g, ' ').trim() }
  function txt (el) {
    var t = rawtxt(el)
    return t.length > 120 ? t.slice(0, 120) + '…' : t
  }
  function cls (el) {
    var c = (el.getAttribute && el.getAttribute('class') || '').replace(/\s+/g, ' ').trim()
    return c.length > 120 ? '' : c
  }
  function role (el) {
    if (!el.getAttribute) return ''
    return el.getAttribute('role') || el.getAttribute('aria-label') || ''
  }
  function name (el) {
    var c = (el.getAttribute && el.getAttribute('class') || '').trim().split(/\s+/)[0]
    return el.tagName.toLowerCase() + (el.id ? '#' + el.id : (c ? '.' + c : ''))
  }

  // --- Source hint ---
  //
  // Some dev servers stamp the file that rendered an element straight onto the DOM.
  // Astro does it by default in dev; the React and Vue inspectors do it when someone
  // installs them. When it is there it is the best anchor an agent can get, and when
  // it is not, none of this costs anything. It stays a hint: the value comes from the
  // page, so it is validated here before it is sent.
  var SRC_FILE = /\.(astro|[cm]?[jt]sx?|vue|svelte|html?|erb|php|twig|hbs|liquid|py|rb|go|rs)$/i
  var SRC_PROBES = [
    ['data-astro-source-file', 'data-astro-source-loc'],          // Astro
    ['data-inspector-relative-path', 'data-inspector-line', 'data-inspector-column'],
    ['data-v-inspector'],                                          // vite-plugin-vue-inspector
    ['data-tsd-source'],                                           // TanStack Devtools
    ['data-component-path', 'data-component-line']
  ]
  function srcAt (el) {
    if (!el || !el.getAttribute) return ''
    for (var i = 0; i < SRC_PROBES.length; i++) {
      var p = SRC_PROBES[i], v = el.getAttribute(p[0])
      if (!v || v.length > 300 || /[\n\r\t<>"']/.test(v)) continue
      for (var j = 1; j < p.length; j++) {
        var extra = el.getAttribute(p[j])                       // "line", or Astro's "line:col"
        if (extra && /^\d{1,7}(:\d{1,7})?$/.test(extra)) v += ':' + extra
      }
      // trailing :line[:col] is location, whatever is left has to look like a file
      var parts = v.split(':'), loc = []
      while (parts.length > 1 && loc.length < 2 && /^\d{1,7}$/.test(parts[parts.length - 1])) loc.unshift(parts.pop())
      if (SRC_FILE.test(parts.join(':'))) return v
    }
    return ''
  }
  function srcOf (el) {
    var cur = el, hops = 0
    while (cur && hops < 10) {
      var s = srcAt(cur)
      if (s) return { v: s, up: hops ? 1 : 0 }
      cur = cur.parentElement || (cur.getRootNode && cur.getRootNode().host) || null
      hops++
    }
    return null
  }
  // The source hint is async when it has to be resolved from the framework's dev build (a
  // React 19 source map is fetched), so this returns a promise of the note once it answered.
  function withSrc (n, el) {
    var s = srcOf(el)
    if (s) { n.src = s.v; if (s.up) n.srcUp = 1; return Promise.resolve(n) }
    // nothing stamped by a dev plugin — ask the resolver (tack-src.js, never rejects)
    if (!W.__tackSource) return Promise.resolve(n)
    return W.__tackSource.resolve(el).then(function (v) { if (v) n.src = v; return n })
  }
  // Which values on this element can be rewritten directly?
  function edits (el) {
    var out = [], t = rawtxt(el)
    var inlineOnly = [].every.call(el.children || [], c => INLINE.test(c.tagName))
    if (t && t.length < 600 && inlineOnly) out.push({ a: '', v: t })
    ATTRS.forEach(function (a) {
      var v = el.getAttribute && el.getAttribute(a)
      if (v && v.length < 600) out.push({ a: a, v: v })
    })
    return out
  }
  function valOf (el, a) { return a ? (el.getAttribute(a) || '') : rawtxt(el) }

  // --- UI shell ---
  //
  // --vt/--vb/--vcx/--vvw/--vvh say where the screen actually is. A page whose
  // content is wider than the phone gets a layout viewport wider than the phone,
  // and position:fixed resolves against that rather than against what you can
  // see — so the bar and the toasts land outside the screen. frame() measures the
  // gap and writes it here. The defaults are the no-gap case, which is every
  // ordinary page, so none of this costs anything there.
  //
  // The (pointer:coarse) block near the bottom grows the controls for a finger
  // and leaves the desktop toolbar compact.
  var CSS_ = `
:host{all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none;font-family:system-ui,sans-serif;
--bg:#1e293b;--fg:#e2e8f0;--mut:#94a3b8;--bd:#334155;--in:#0f172a;--ac:#f59e0b;--sh:0 8px 32px rgba(0,0,0,.4);
--vt:0px;--vb:0px;--vcx:50%;--vvw:100vw;--vvh:100vh}
button{font:inherit;cursor:pointer;border:0}
.cat{position:fixed;inset:0;pointer-events:auto;cursor:crosshair}
.bar{pointer-events:auto;position:fixed;top:calc(12px + var(--vt));left:var(--vcx);transform:translateX(-50%);display:flex;align-items:center;gap:6px;
background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:999px;padding:6px 8px;box-shadow:var(--sh);font-size:13px;white-space:nowrap}
.bar .st{flex:0 0 76px;padding-left:6px;color:var(--ac);font-weight:600} .bar.ps .st{color:var(--mut)}
.bar button{background:transparent;color:var(--mut);padding:5px 9px;border-radius:999px;font-size:12px}
.bar button:hover{background:rgba(127,127,127,.18);color:var(--fg)}
.bar button:disabled{opacity:.55;cursor:default;background:transparent}
.bar .pz{flex:0 0 96px}
.pop{pointer-events:auto;position:fixed;width:min(320px,calc(var(--vvw) - 24px));background:var(--bg);color:var(--fg);border:1px solid var(--bd);
border-radius:10px;box-shadow:var(--sh);overflow:hidden}
.hd{display:flex;align-items:center;gap:8px;padding:7px 10px;background:rgba(127,127,127,.09);cursor:move;font:12px system-ui;color:var(--mut)}
.hd .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hd button{background:none;color:var(--mut);font-size:13px;padding:0 2px}
.tabs{display:flex;gap:4px;padding:8px 10px 0}
.tabs button{background:transparent;color:var(--mut);font-size:12px;padding:4px 9px;border-radius:6px}
.tabs button.on{background:rgba(127,127,127,.18);color:var(--fg)}
.bd2{padding:8px 10px 10px}
textarea,select{width:100%;background:var(--in);color:var(--fg);border:1px solid var(--bd);border-radius:6px;
padding:8px;font:13px/1.45 system-ui;box-sizing:border-box}
textarea{height:66px;resize:vertical} textarea:focus,select:focus{outline:2px solid #3b82f6;border-color:transparent}
select{margin-bottom:6px;height:30px;padding:4px 6px}
.was{font:11px/1.4 ui-monospace,monospace;color:var(--mut);background:var(--in);border:1px solid var(--bd);
border-radius:6px;padding:6px 8px;margin-bottom:6px;max-height:54px;overflow:auto;white-space:pre-wrap}
.nt{font:13px/1.45 system-ui;white-space:pre-wrap;max-height:150px;overflow:auto}
.sty{display:grid;gap:6px;max-height:210px;overflow:auto}
.srow{display:flex;align-items:center;gap:8px;font:12px system-ui;color:var(--mut)}
.srow label{flex:0 0 78px}
.srow input{flex:1;min-width:0;background:var(--in);color:var(--fg);border:1px solid var(--bd);
border-radius:6px;padding:5px 7px;font:12px system-ui;box-sizing:border-box}
.srow input[type=color]{padding:2px;height:27px;cursor:pointer}
.srow em{font-style:normal;color:var(--ac);font-size:10px;flex:0 0 auto}
.row{display:flex;gap:6px;margin-top:8px;align-items:center} .row .f{flex:1}
.row button{padding:5px 12px;border-radius:6px;font:12px/16px system-ui;color:#fff}
.sv{background:#2563eb} .cn{background:#475569} .dl{background:#dc2626}
.nl{pointer-events:auto;position:fixed;top:calc(58px + var(--vt));left:var(--vcx);transform:translateX(-50%);width:min(360px,calc(var(--vvw) - 24px));
background:var(--bg);border:1px solid var(--bd);border-radius:10px;padding:4px;box-shadow:var(--sh);max-height:min(60vh,calc(var(--vvh) - 90px));overflow:auto}
.item{display:flex;gap:8px;padding:6px 10px;border-radius:6px;font:12px system-ui;color:var(--fg);cursor:pointer;align-items:center}
.item:hover{background:rgba(127,127,127,.15)} .item i{color:var(--ac);font-style:normal;font-weight:600;min-width:14px} .item.un i{color:#ef4444}
.item span{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.item button{background:none;color:var(--mut);font-size:12px;padding:2px 6px;border-radius:6px} .item button:hover{color:#ef4444}
.hl{position:fixed;border:2px solid var(--ac);border-radius:3px;pointer-events:none;box-sizing:border-box}
.hl.sel{border-color:#3b82f6;background:rgba(59,130,246,.1)}
.mk{position:fixed;pointer-events:auto;cursor:pointer;transform:translate(-50%,-50%);background:var(--ac);color:#111;
border-radius:999px;min-width:19px;height:19px;font:600 11px/19px system-ui;text-align:center;padding:0 4px;box-shadow:0 1px 4px rgba(0,0,0,.35)}
.mk.un{background:#ef4444;color:#fff}
.lb{position:fixed;pointer-events:none;background:#0f172a;color:#e2e8f0;border-radius:5px;padding:3px 7px;
font:11px ui-monospace,monospace;box-shadow:0 2px 8px rgba(0,0,0,.4);white-space:nowrap;z-index:3}
/* the hover label rides above highlights and markers, Tack's own windows above it */
.bar,.pop,.nl,.chip,.tst{z-index:4}
.bnd{position:fixed;border:1px solid #3b82f6;background:rgba(59,130,246,.12);pointer-events:none}
.chip{pointer-events:auto;position:fixed;left:var(--vcx);bottom:calc(70px + var(--vb));transform:translateX(-50%);background:#2563eb;color:#fff;
border-radius:999px;padding:6px 14px;font:13px system-ui;box-shadow:var(--sh)}
.tst{pointer-events:auto;position:fixed;left:var(--vcx);bottom:calc(16px + var(--vb));transform:translateX(-50%);background:var(--bg);color:var(--fg);
border:1px solid var(--bd);padding:8px 16px;border-radius:8px;font-size:13px;box-shadow:var(--sh);max-width:calc(var(--vvw) - 24px)}
@media (pointer:coarse){
.bar{padding:8px 10px} .bar button{padding:9px 12px}
.tabs button{padding:8px 12px} .row button{padding:9px 14px}
.hd button{padding:6px 8px} .item button{padding:8px 10px}
.srow input{padding:9px 8px} .sty{max-height:38vh}
.mk::after{content:'';position:absolute;left:50%;top:50%;width:44px;height:44px;transform:translate(-50%,-50%)}
}`

  function build () {
    host = D.createElement('div'); host.id = 'tack-host'
    shadow = host.attachShadow({ mode: 'closed' })
    var st = D.createElement('style'); st.textContent = CSS_; shadow.appendChild(st)
    catcher = D.createElement('div'); catcher.className = 'cat'
    shadow.appendChild(catcher)
    catcher.addEventListener('mousemove', onMove)
    catcher.addEventListener('mousedown', onDown)
    catcher.addEventListener('mouseleave', () => { hoverEl = null; clearHover() })
    label = D.createElement('div'); label.className = 'lb'; label.style.display = 'none'
    shadow.appendChild(label)
    D.documentElement.appendChild(host)
    frame()
    updBar()
  }

  /**
   * The box a fixed element can be placed in and still be seen, in the same
   * coordinate space as getBoundingClientRect().
   *
   * The host is `position:fixed; inset:0`, so its rect IS the fixed containing
   * block — no probe element, and nothing appended to the page to find out.
   * visualViewport describes the part of that block the user is looking at, in
   * the same units. On an ordinary page the two coincide and this is a no-op;
   * where they differ (a page wider than the screen, pinch zoom, or a software
   * keyboard eating the bottom) it is the difference between visible and gone.
   */
  function vbox () {
    var r = host ? host.getBoundingClientRect() : null      // one layout read per call
    if (!r || !r.width) {
      var e = D.documentElement
      return { l: 0, t: 0, r: e.clientWidth, b: e.clientHeight, w: e.clientWidth, h: e.clientHeight,
               ft: 0, fb: e.clientHeight }
    }
    var v = W.visualViewport
    var l = r.left + (v ? v.offsetLeft : 0)
    var t = r.top + (v ? v.offsetTop : 0)
    var w = v ? v.width : r.width
    var h = v ? v.height : r.height
    // ft/fb are the near and far edges of the fixed containing block, which is what
    // `top:`/`bottom:` count from. The gap to t/b is what has to be added.
    return { l: l, t: t, r: l + w, b: t + h, w: w, h: h, ft: r.top, fb: r.bottom }
  }
  /** The screen the reviewer was actually looking at, recorded with each note. */
  function vp () { var v = vbox(); return { w: Math.round(v.w), h: Math.round(v.h) } }
  function frame () {
    if (!host) return
    var b = vbox(), s = host.style
    s.setProperty('--vt', Math.max(0, b.t - b.ft) + 'px')
    s.setProperty('--vb', Math.max(0, b.fb - b.b) + 'px')
    s.setProperty('--vcx', (b.l + b.w / 2) + 'px')
    s.setProperty('--vvw', b.w + 'px')
    s.setProperty('--vvh', b.h + 'px')
  }
  function el (tag, cls2, txt2) {
    var e = D.createElement(tag); if (cls2) e.className = cls2
    if (txt2 != null) e.textContent = txt2
    return e
  }
  function gone (s) { var e = shadow && shadow.querySelector(s); if (e) e.remove() }

  // --- Toolbar ---
  //
  // The bar is shown in both states and never moves: the status sits in a fixed slot, the
  // pause button keeps its place and only changes its name, and a button that does not apply
  // stays where it is, disabled.
  function updBar () {
    if (!shadow) return
    gone('.bar')
    var h = here().length
    var bar = el('div', paused ? 'bar ps' : 'bar')
    bar.appendChild(el('span', 'st', paused ? 'Пауза' : 'Разметка'))
    var pz = el('button', 'pz', paused ? 'Продолжить' : 'Пауза')
    pz.title = paused ? 'Вернуть разметку' : 'Приостановить разметку, чтобы ходить по ссылкам'
    pz.onclick = togglePause; bar.appendChild(pz)
    var ls = el('button', null, 'Заметки (' + h + ')'); ls.disabled = !h; ls.onclick = toggleList
    bar.appendChild(ls)
    var x = el('button', null, '✕'); x.title = 'Закончить разметку'; x.onclick = end
    bar.appendChild(x)
    shadow.appendChild(bar)
    if (shadow.querySelector('.nl')) { if (h) buildList(); else gone('.nl') }
  }

  // Pause lets the page work as usual: the catcher stops taking the mouse, and the markers,
  // highlights, popup and selection go away. The bar stays.
  function applyPause () {
    catcher.style.pointerEvents = paused ? 'none' : 'auto'
    if (paused) {
      closeAll(); picked = []; hoverEl = null; sticky = 0; clearHover()
      if (band) { band.remove(); band = null }
      down = null; W.removeEventListener('mouseup', onUpCatch, true)
    }
    updBar(); render()
  }
  function togglePause () {
    paused = !paused; applyPause()
    ask('pause', { paused: paused }, 10000)
  }
  // Ending markup: the bar goes and the extension is told, which also forgets the tab.
  function end () { off(); ask('end', null, 10000) }

  // What a note says, one line per part: the comment, the new text, the style changes.
  function gist (n) {
    var out = []
    if (n.note) out.push(n.note)
    if (n.edit) out.push('✎ ' + n.edit.to)
    ;(n.style || []).forEach(s => out.push('◨ ' + s.p + ': ' + s.to))
    return out
  }

  function toggleList () {
    if (shadow.querySelector('.nl')) return gone('.nl')
    closePop(); buildList()
  }
  function buildList () {
    gone('.nl')
    var m = el('div', 'nl')
    here().forEach(function (n, i) {
      var it = el('div', n.sid ? 'item' : 'item un')
      it.appendChild(el('i', null, String(i + 1)))
      it.appendChild(el('span', null, gist(n).join(' · ')))
      var d = el('button', null, 'Удалить')
      d.onclick = ev => { ev.stopPropagation(); deleteNote(n) }
      it.appendChild(d)
      it.onclick = () => { gone('.nl'); reveal(n) }
      m.appendChild(it)
    })
    shadow.appendChild(m)
  }

  function reveal (n) {
    var t = q(n.selector)
    if (!t) return toast('Элемент не найден на странице')
    t.scrollIntoView({ block: 'center', behavior: 'smooth' })
    setTimeout(render, 350)
  }

  // A sent note is deleted on the service first and stays here if that fails; an unsent one
  // is only dropped here, and if its send is in flight, sendNote deletes it on the service
  // once the answer comes.
  function removeNote (n) { notes = notes.filter(x => x.id !== n.id); save(); render() }
  function deleteNote (n) {
    if (!n.sid) { removeNote(n); return Promise.resolve() }
    return ask('delete', { id: n.sid }, 10000).then(function (r) {
      if (!r.ok) return toast('Не удалось удалить: ' + r.error)
      removeNote(n); toast('Заметка удалена')
    })
  }

  // --- Popup ---
  // --- Style preview ---
  //
  // Showing a proposed style has to change how the element looks without changing the
  // element. A paused, filled Web Animation does exactly that: it sits above the author
  // cascade and inline styles, reaches inside an open shadow root, and leaves nothing
  // behind when cancelled — no attribute, no inline style. commitStyles() would write
  // into the style attribute, so it is never called. `!important` still wins, which is
  // why applyPreview reports back what actually took effect.
  var STYLES = [
    ['font-size', 'Размер'], ['line-height', 'Межстрочный'], ['font-weight', 'Насыщенность'],
    ['color', 'Цвет'], ['background-color', 'Фон'],
    ['padding', 'Отступ'], ['gap', 'Промежуток'], ['border-radius', 'Скругление']
  ]
  var anim = null
  function camel (p) { return p.replace(/-(\w)/g, (m, c) => c.toUpperCase()) }
  function dropPreview () { if (anim) { try { anim.cancel() } catch (e) {} anim = null } }
  function applyPreview (target, changes) {
    dropPreview()
    if (!target || !changes.length || !target.animate) return {}
    var kf = {}
    changes.forEach(function (c) { kf[camel(c.p)] = c.to })
    try {
      anim = target.animate([kf], { duration: 1, fill: 'both' })
      anim.pause(); anim.currentTime = 1
    } catch (e) { anim = null; return {} }
    // what the browser actually settled on, which is not the request when !important wins
    var cs = W.getComputedStyle(target), out = {}
    changes.forEach(function (c) { out[c.p] = cs.getPropertyValue(c.p) })
    return out
  }
  function styleRows (target) {
    if (!target || !target.animate || !W.getComputedStyle) return []
    var cs = W.getComputedStyle(target)
    return STYLES.filter(s => s[0] !== 'gap' || /flex|grid/.test(cs.display))
      .map(s => ({ p: s[0], label: s[1], from: cs.getPropertyValue(s[0]) }))
  }
  function hexOf (v) {
    var m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)$/.exec(v || '')
    if (!m || (m[4] !== undefined && +m[4] < 1)) return ''
    return '#' + [m[1], m[2], m[3]].map(n => ('0' + (+n).toString(16)).slice(-2)).join('')
  }

  function closePop () {
    dropPreview(); gone('.pop')
    if (rec === 1) { rec = 0; dict = null; ask('voice-cancel', null, 10000) }   // the mic goes off with the popup
  }
  function closeAll () { closePop(); gone('.nl'); gone('.chip') }

  // The popup frame: a draggable header with a title and ✕. The caller fills in the rest
  // and mounts it with mountPop.
  function shellPop (title) {
    closeAll()
    var p = el('div', 'pop')
    var hd = el('div', 'hd')
    hd.appendChild(el('span', 'nm', title || ''))
    var xb = el('button', null, '✕'); xb.onclick = closePop; hd.appendChild(xb)
    p.appendChild(hd)
    return p
  }
  function mountPop (p, rect) {
    shadow.appendChild(p)
    place(p, rect)
    drag(p, p.firstChild)
  }

  // A saved note can only be read and deleted.
  function viewNote (rect, n, i) {
    var p = shellPop(n.heading || n.text || 'заметка ' + (i + 1))
    var body = el('div', 'bd2')
    body.appendChild(el('div', 'nt', gist(n).join('\n')))
    var row = el('div', 'row')
    var db = el('button', 'dl', 'Удалить'); db.onclick = () => { closePop(); deleteNote(n) }
    row.appendChild(db); row.appendChild(el('span', 'f'))
    var cl = el('button', 'cn', 'Закрыть'); cl.onclick = closePop; row.appendChild(cl)
    body.appendChild(row); p.appendChild(body)
    mountPop(p, rect)
  }

  function popup (rect, opts) {
    var p = shellPop(opts.label)
    var av = opts.edits || []
    var sr = styleRows(opts.styleEl)
    var tabs = el('div', 'tabs')
    var bNote = el('button', 'on', 'Комментарий'), bEdit = el('button', null, '✎ Текст')
    var bSty = el('button', null, '◨ Стиль')
    tabs.appendChild(bNote); if (av.length) tabs.appendChild(bEdit)
    if (sr.length) tabs.appendChild(bSty)
    p.appendChild(tabs)

    var body = el('div', 'bd2')
    var ta = D.createElement('textarea'); ta.placeholder = 'Что поменять?'
    var pick = D.createElement('select')
    av.forEach(function (e2, i) {
      var o = D.createElement('option'); o.value = String(i)
      o.textContent = e2.a ? '@' + e2.a : 'текст'
      pick.appendChild(o)
    })
    if (av.length < 2) pick.style.display = 'none'
    var was = el('div', 'was')
    var te = D.createElement('textarea'); te.placeholder = 'Новый текст…'
    var ai = 0
    function syncEdit () {
      ai = +pick.value || 0
      was.textContent = av[ai] ? 'сейчас: ' + av[ai].v : ''
      te.value = te.value || (av[ai] ? av[ai].v : '')
    }
    if (av.length) syncEdit()
    pick.onchange = () => { te.value = av[+pick.value].v; syncEdit() }

    // --- style tab ---
    var styBox = el('div', 'sty'), styIn = {}
    sr.forEach(function (r) {
      var line = el('div', 'srow')
      line.appendChild(el('label', null, r.label))
      var h = hexOf(r.from)
      var inp = D.createElement('input')
      inp.type = h && /color/.test(r.p) ? 'color' : 'text'
      inp.value = inp.type === 'color' ? h : r.from
      inp.oninput = repaint
      styIn[r.p] = { input: inp, from: r.from }
      line.appendChild(inp)
      var warn = el('em', 'no'); line.appendChild(warn)
      styIn[r.p].warn = warn
      styBox.appendChild(line)
    })
    function styChanges () {
      return sr.map(function (r) {
        var v = (styIn[r.p].input.value || '').trim()
        return v && v !== r.from && v !== hexOf(r.from) ? { p: r.p, from: r.from, to: v } : null
      }).filter(Boolean)
    }
    function repaint () {
      var ch = styChanges()
      var got = applyPreview(opts.styleEl, ch)
      sr.forEach(function (r) { styIn[r.p].warn.textContent = '' })
      ch.forEach(function (c) {
        // a rule marked !important cannot be beaten; say so instead of pretending
        if (got[c.p] !== undefined && got[c.p] !== c.to && hexOf(got[c.p]) !== c.to) {
          styIn[c.p].warn.textContent = 'не меняется: !important'
        }
      })
    }

    body.appendChild(ta); p.appendChild(body)
    function show (i) {
      bNote.className = i === 0 ? 'on' : ''
      bEdit.className = i === 1 ? 'on' : ''
      bSty.className = i === 2 ? 'on' : ''
      body.textContent = ''
      if (i === 0) body.appendChild(ta)
      else if (i === 1) { body.appendChild(pick); body.appendChild(was); body.appendChild(te) }
      else body.appendChild(styBox)
      if (mic) mic.style.display = i === 0 ? '' : 'none'          // voice goes into the comment
      body.appendChild(row)
      // the style tab is much taller than the others, so a popup placed clear of the
      // element can end up on top of it — which is useless when the point is to watch
      // that element change. Re-place, unless the reviewer has dragged it themselves.
      if (!p.moved) place(p, rect)
      if (i !== 2) (i === 0 ? ta : te).focus()
    }
    bNote.onclick = () => show(0); bEdit.onclick = () => show(1); bSty.onclick = () => show(2)

    var row = el('div', 'row')
    var mic = el('button', 'cn', '🎤')
    mic.title = 'Диктовка: нажмите, чтобы начать, и ещё раз, чтобы закончить'; mic.onclick = () => voice(mic, ta); row.appendChild(mic)
    row.appendChild(el('span', 'f'))
    var cb2 = el('button', 'cn', 'Отмена'); cb2.onclick = closePop; row.appendChild(cb2)
    var sb = el('button', 'sv', 'Отправить ⌘↵')
    sb.onclick = function () {
      // Saving while dictating ends the dictation, waits for the final text and saves with
      // it; after a failure (toasted) the popup stays open with the words so far. A popup
      // closed meanwhile is not saved.
      if (rec) {
        sb.disabled = true
        return voice(mic, ta).then(function (ok) { sb.disabled = false; if (ok && sb.isConnected) sb.click() })
      }
      var note = ta.value.trim()
      var edit = null
      if (av.length && te.value.trim() && te.value.trim() !== av[ai].v) {
        edit = { a: av[ai].a, from: av[ai].v, to: te.value.trim() }
      }
      // record what the browser resolved the request to, so the agent has something exact
      // even if the input was "1.5rem"
      var style = styChanges()
      if (style.length && opts.styleEl && W.getComputedStyle) {
        var cs2 = W.getComputedStyle(opts.styleEl)
        style.forEach(function (s) {
          var got = cs2.getPropertyValue(s.p)
          // Only worth recording when the browser resolved the request to something
          // else — "1.5rem" becoming "24px". If it came back as the old value the
          // request never took (an !important rule), and storing that would claim a
          // resolved value nobody got.
          if (got && got !== s.to && got !== s.from) s.tc = got
        })
      }
      if (!note && !edit && !style.length) return
      opts.onSave(note, edit, style); closePop()
    }
    row.appendChild(sb); body.appendChild(row)

    function key (e) {
      if (e.key === 'Escape') { e.stopPropagation(); closePop() }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') sb.click()
    }
    ta.onkeydown = key; te.onkeydown = key

    mountPop(p, rect)
    ta.focus()
  }

  // Never cover the element being annotated, never leave the screen, and stay below the
  // bar, which is drawn over everything at the top.
  function place (p, r) {
    var v = vbox(), bar = shadow.querySelector('.bar')
    var x0 = v.l + 12, y0 = Math.max(v.t + 12, bar ? bar.getBoundingClientRect().bottom + 8 : 0)
    var x1 = v.r - 12, y1 = v.b - 12
    var pw = p.offsetWidth || 320, ph = p.offsetHeight || 210
    var left = Math.min(r.left, x1 - pw), top = r.bottom + 8
    if (top + ph > y1) {
      var above = r.top - ph - 8
      if (above > y0) top = above
      else {
        top = Math.max(y0, Math.min(r.top, y1 - ph))
        left = r.right + 8
        if (left + pw > x1) left = r.left - pw - 8
        if (left < x0) { left = Math.min(r.left, x1 - pw); top = Math.max(y0, y1 - ph) }
      }
    }
    p.style.left = Math.max(x0, left) + 'px'
    p.style.top = Math.max(y0, top) + 'px'
  }
  function drag (p, handle) {
    handle.addEventListener('mousedown', function (e) {
      if (e.target.tagName === 'BUTTON') return
      e.preventDefault()
      var r = p.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top
      function mv (ev) {
        p.moved = 1
        var v = vbox()
        p.style.left = Math.max(v.l, Math.min(ev.clientX - dx, v.r - r.width)) + 'px'
        p.style.top = Math.max(v.t, Math.min(ev.clientY - dy, v.b - 40)) + 'px'
      }
      function up () { W.removeEventListener('mousemove', mv, true); W.removeEventListener('mouseup', up, true) }
      W.addEventListener('mousemove', mv, true); W.addEventListener('mouseup', up, true)
    })
  }

  function toast (msg) {
    if (!shadow) return
    gone('.tst')
    var t = el('div', 'tst', msg)
    shadow.appendChild(t); setTimeout(() => { if (t.parentNode) t.remove() }, 6000)
  }

  // --- Markers (overlay only, page DOM untouched) ---
  function clearPins () {
    pins.forEach(p => { p.hl.remove(); if (p.mk) p.mk.remove() }); pins = []
  }
  function render () {
    if (!shadow) return
    clearPins()
    if (!paused) {
      here().forEach(function (n, i) {
        var targets = [n.selector].concat(n.multi || [])
        targets.forEach(function (s, j) {
          var hl = el('div', 'hl'); shadow.appendChild(hl)
          var mk = null
          if (j === 0) {
            mk = el('div', n.sid ? 'mk' : 'mk un', String(i + 1)); mk.title = gist(n).join('\n')
            mk.onclick = function (ev) { ev.stopPropagation(); viewNote(mk.getBoundingClientRect(), n, i) }
            shadow.appendChild(mk)
          }
          pins.push({ el: q(s), hl: hl, mk: mk, box: j === 0 ? n.region : null })
        })
      })
      picked.forEach(function (t) {
        var hl = el('div', 'hl sel'); shadow.appendChild(hl)
        pins.push({ el: t, hl: hl, mk: null })
      })
    }
    layout()
    chip()
  }
  function layout () {
    pins.forEach(function (p) {
      // a region has no element; its box was recorded in page coordinates
      var r = p.box
        ? { left: p.box.x - W.scrollX, top: p.box.y - W.scrollY, width: p.box.w, height: p.box.h,
            right: p.box.x - W.scrollX + p.box.w, bottom: p.box.y - W.scrollY + p.box.h }
        : (p.el && p.el.isConnected ? p.el.getBoundingClientRect() : null)
      if (!r || (!r.width && !r.height)) {
        p.hl.style.display = 'none'; if (p.mk) p.mk.style.display = 'none'; return
      }
      p.hl.style.cssText = 'display:block;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px'
      var vb = vbox()
      if (p.mk) p.mk.style.cssText = 'display:block;left:' + Math.min(r.right, vb.r - 14) + 'px;top:' + Math.max(r.top, vb.t + 12) + 'px'
    })
  }
  function onScroll () { if (!raf) raf = requestAnimationFrame(function () { raf = 0; frame(); layout() }) }

  function chip () {
    gone('.chip')
    if (picked.length < 1) return
    var k = picked.length
    var c = el('div', 'chip', 'Заметка к ' + k + (k % 10 === 1 && k % 100 !== 11 ? ' элементу' : ' элементам'))
    c.onclick = function () { newNote(picked[0], picked[0].getBoundingClientRect(), picked.slice(1)) }
    shadow.appendChild(c)
  }

  // --- Targeting ---
  function under (x, y) {
    var list = D.elementsFromPoint ? D.elementsFromPoint(x, y) : [D.elementFromPoint(x, y)]
    for (var i = 0; i < list.length; i++) {
      var e = list[i]
      if (!e || e === host || e.nodeType !== 1) continue
      if (/^(HTML|BODY)$/.test(e.tagName)) continue
      return e
    }
    return null
  }
  function onMove (e) {
    if (down && !band && (Math.abs(e.clientX - down.x) > 6 || Math.abs(e.clientY - down.y) > 6)) startBand()
    if (band) return moveBand(e)
    if (sticky) return
    var t = under(e.clientX, e.clientY)
    hoverEl = t
    paintHover(e)
  }
  function paintHover (e) {
    var hv = shadow.querySelector('.hv')
    if (!hoverEl) { if (hv) hv.remove(); label.style.display = 'none'; return }
    if (!hv) { hv = el('div', 'hl hv'); hv.style.borderColor = '#3b82f6'; shadow.appendChild(hv) }
    var r = hoverEl.getBoundingClientRect()
    hv.style.cssText = 'display:block;border-color:#3b82f6;left:' + r.left + 'px;top:' + r.top + 'px;width:' + r.width + 'px;height:' + r.height + 'px'
    label.textContent = name(hoverEl) + ' · ' + Math.round(r.width) + '×' + Math.round(r.height) + (sticky ? ' · ↑↓ — выше/ниже' : '')
    label.style.display = 'block'
    var lx = e ? e.clientX + 12 : r.left, ly = e ? e.clientY + 16 : r.top - 22
    var vb = vbox()
    label.style.left = Math.max(vb.l, Math.min(lx, vb.r - label.offsetWidth - 8)) + 'px'
    label.style.top = Math.max(vb.t, Math.min(ly, vb.b - 30)) + 'px'
  }
  function clearHover () { var hv = shadow && shadow.querySelector('.hv'); if (hv) hv.remove(); if (label) label.style.display = 'none' }

  function onDown (e) {
    if (e.button !== 0) return
    down = { x: e.clientX, y: e.clientY, t: under(e.clientX, e.clientY) }
    W.addEventListener('mouseup', onUpCatch, true)
  }
  function onUpCatch (e) {
    W.removeEventListener('mouseup', onUpCatch, true)
    if (band) return endBand(e)
    var d = down; down = null
    if (!d || !d.t) return
    if (e.shiftKey) {
      var i = picked.indexOf(d.t)
      if (i > -1) picked.splice(i, 1); else picked.push(d.t)
      return render()
    }
    if (picked.length) { picked = []; render() }
    newNote(d.t, d.t.getBoundingClientRect())
  }
  function startBand () {
    band = el('div', 'bnd'); shadow.appendChild(band); clearHover()
  }
  function moveBand (e) {
    var x = Math.min(e.clientX, down.x), y = Math.min(e.clientY, down.y)
    band.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + Math.abs(e.clientX - down.x) + 'px;height:' + Math.abs(e.clientY - down.y) + 'px'
  }
  function endBand (e) {
    var r = { l: Math.min(e.clientX, down.x), t: Math.min(e.clientY, down.y), r: Math.max(e.clientX, down.x), b: Math.max(e.clientY, down.y) }
    band.remove(); band = null; down = null
    var found = []
    ;[].forEach.call(D.body.querySelectorAll('*'), function (n) {
      if (n === host || host.contains(n)) return
      if (n.children.length) return                        // leaf-ish elements only
      var b = n.getBoundingClientRect()
      if (!b.width && !b.height) return
      if (b.left >= r.l - 2 && b.top >= r.t - 2 && b.right <= r.r + 2 && b.bottom <= r.b + 2) found.push(n)
    })
    // A box that caught nothing is not a mistake — plenty of feedback is about a
    // stretch of the page rather than an element ("this whole strip is cramped").
    // Below a finger-sized box it is a slipped click, so leave that alone.
    if (!found.length) {
      if (r.r - r.l >= 24 && r.b - r.t >= 24) return regionNote(r)
      return render()
    }
    picked = found.slice(0, 30)
    render()
  }

  /** Deepest element that fully contains the box — what the region is "inside". */
  function boxHost (r) {
    var best = D.body, small = Infinity
    ;[].forEach.call(D.body.querySelectorAll('*'), function (n) {
      if (n === host || host.contains(n)) return
      var b = n.getBoundingClientRect()
      if (!b.width && !b.height) return
      if (b.left <= r.l && b.top <= r.t && b.right >= r.r && b.bottom >= r.b) {
        var a = b.width * b.height
        if (a < small) { best = n; small = a }
      }
    })
    return best
  }
  function boxOver (r) {
    var out = []
    ;[].forEach.call(D.body.querySelectorAll('*'), function (n) {
      if (n === host || host.contains(n) || n.children.length) return
      var b = n.getBoundingClientRect()
      if (!b.width && !b.height) return
      if (b.right > r.l && b.left < r.r && b.bottom > r.t && b.top < r.b) out.push(n)
    })
    return out.slice(0, 12)
  }
  /** Last heading that sits above the box on screen — where a reader would say it is. */
  function headAbove (r) {
    var hs = D.querySelectorAll('h1,h2,h3,h4,h5,h6'), best = ''
    for (var i = 0; i < hs.length; i++) {
      if (hs[i].getBoundingClientRect().top < r.t) best = rawtxt(hs[i]).slice(0, 80)
    }
    return best
  }
  /** The fields every note starts with, for the element it is about. */
  function mkNote (t, note) {
    return {
      id: nid(), path: path(), url: url(), title: D.title, ts: Date.now(),
      selector: sel(t), heading: heading(t), text: txt(t), note: note,
      tag: t.tagName.toLowerCase(), cls: cls(t), role: role(t),
      vw: vp().w, vh: vp().h
    }
  }
  /** Build a region note from a viewport-space box and the element that contains it. */
  function mkRegion (r, note, inside) {
    return {
      id: nid(), path: path(), url: url(), title: D.title, ts: Date.now(),
      selector: inside === D.body ? 'body' : sel(inside),
      // a region belongs to the section it sits under, not to whatever wraps it
      heading: headAbove(r) || heading(inside), text: '', note: note,
      tag: 'region', cls: '', role: '',
      // page coordinates, so the box lands in the right place after a reload
      region: { x: Math.round(r.l + W.scrollX), y: Math.round(r.t + W.scrollY),
                w: Math.round(r.r - r.l), h: Math.round(r.b - r.t) },
      over: boxOver(r).map(sel),
      vw: vp().w, vh: vp().h
    }
  }
  function regionNote (r) {
    popup({ left: r.l, top: r.t, right: r.r, bottom: r.b }, {
      label: 'область ' + Math.round(r.r - r.l) + '×' + Math.round(r.b - r.t),
      edits: [],
      onSave: function (note) { var inside = boxHost(r); keep(mkRegion(r, note, inside), inside) }
    })
  }

  function newNote (target, rect, extra) {
    popup(rect, {
      label: name(target),
      edits: edits(target),
      styleEl: target,
      onSave: function (note, edit, style) {
        var n = mkNote(target, note)
        if (edit) n.edit = edit
        if (style && style.length) n.style = style
        if (extra && extra.length) n.multi = extra.map(sel)
        keep(n, target)
      }
    })
  }

  // A saved note is stored first, then sent: after the source hint has answered, so that
  // `src` is in what the agent receives. flying[id] keeps flush() from sending it before.
  function keep (n, target) {
    notes.push(n); picked = []; save(); render()
    flying[n.id] = 1
    return withSrc(n, target).then(function () { delete flying[n.id]; save(); return flush() })
  }

  function onKey (e) {
    var tag = (e.target && e.target.tagName) || ''
    if (/INPUT|TEXTAREA|SELECT/.test(tag) || (e.target && e.target.isContentEditable)) return
    if (e.key === 'Escape') {
      // in pause Esc belongs to the page; while marking, the open popup, notes list,
      // multi-selection or arrow-key target goes first, and with none of them open Esc
      // ends markup
      if (paused) return
      if (picked.length || sticky || shadow.querySelector('.pop') || shadow.querySelector('.nl')) {
        picked = []; sticky = 0; closeAll(); render()
      } else end()
      return
    }
    if (paused || !hoverEl) return
    // A key from Tack's note popup reaches the document retargeted to the host (the shadow
    // root hides the field it was typed in): it is typing, not picking an element. Focus
    // left on a bar button does not count.
    var fa = e.target === host && shadow.activeElement
    if (fa && fa.closest('.pop')) return
    if (e.key === 'ArrowUp' && hoverEl.parentElement && hoverEl.parentElement !== D.body) {
      e.preventDefault(); sticky = 1; hoverEl = hoverEl.parentElement; paintHover(null)
    } else if (e.key === 'ArrowDown') {
      var k = [].find.call(hoverEl.children || [], c => !host.contains(c))
      if (k) { e.preventDefault(); sticky = 1; hoverEl = k; paintHover(null) }
    } else if (e.key === 'Enter' && sticky) {
      e.preventDefault(); sticky = 0
      newNote(hoverEl, hoverEl.getBoundingClientRect())
    }
  }

  // --- Note for the agent ---
  //
  // One note, as the markdown block the service stores. How the agent should read the
  // anchors is explained once, in the service's tool description, not in every note.
  function code (s) { return '`' + String(s == null ? '' : s).replace(/`/g, "'") + '`' }
  function quote (s) { return String(s).split('\n').map(l => '> ' + l).join('\n') }
  function md (n) {
    var m = '**Where:** ' + (n.heading ? 'section "' + n.heading + '" → ' : '') + code(n.tag || (n.selector || '').split(' > ').pop()) + '\n'
    m += '**Viewport:** ' + (n.vw || vp().w) + '×' + (n.vh || vp().h) + '\n'
    if (n.region) {
      m += '**Region:** ' + n.region.w + '×' + n.region.h + ' px at ' + n.region.x + ',' + n.region.y +
        ' on the page — the reviewer drew a box, so this note is about the area, not one element\n'
    }
    if (n.text) m += '**Text:** ' + code(n.text) + '\n'
    if (n.cls) m += '**Classes:** ' + code(n.cls) + '\n'
    if (n.role) m += '**Role/label:** ' + code(n.role) + '\n'
    if (n.src) m += '**Source' + (n.srcUp ? ' (nearest ancestor with one)' : '') + ':** ' + code(n.src) + '\n'
    m += (n.region ? '**Inside:** ' : '**Selector:** ') + code(n.selector) + '\n'
    if (n.over && n.over.length) {
      m += '**Covers:** ' + n.over.length + ' element' + (n.over.length !== 1 ? 's' : '') + '\n'
      n.over.forEach(s => { m += '  - ' + code(s) + '\n' })
    }
    if (n.multi && n.multi.length) {
      m += '**Also applies to:** ' + n.multi.length + ' more element' + (n.multi.length !== 1 ? 's' : '') + '\n'
      n.multi.forEach(s => { m += '  - ' + code(s) + '\n' })
    }
    if (n.edit) {
      m += '**Current' + (n.edit.a ? ' @' + n.edit.a : '') + ':** ' + code(n.edit.from) + '\n'
      m += '**Change to:** ' + code(n.edit.to) + '\n'
    }
    if (n.style && n.style.length) {
      m += '**Style:**\n'
      n.style.forEach(function (t2) {
        m += '  - `' + t2.p + '`: ' + code(t2.from) + ' → ' + code(t2.to) +
          (t2.tc ? ' (resolves to ' + code(t2.tc) + ')' : '') + '\n'
      })
    }
    if (n.note) m += '**Note:**\n' + quote(n.note) + '\n'
    return m
  }

  // --- Bridge to the Curator extension ---
  //
  // This script runs in the page's own world, which has no extension API. The extension
  // injects a relay next to it (src/tack-relay.js, isolated world) that takes these
  // requests off window.postMessage, hands them to its service worker and posts the
  // answer back under the same id. A relay that is gone (the extension was reloaded since
  // it was injected) never answers, so every request has a deadline. The relay also pushes
  // the dictated words (`tackVoice`), which carry no id.
  var asks = {}
  var NOANSWER = 'Расширение curator не отвечает — запустите разметку заново из меню расширения'
  function ask (type, payload, ms) {
    return new Promise(function (res) {
      var id = 'tack-' + nid()
      var timer = setTimeout(function () { delete asks[id]; res({ ok: false, error: NOANSWER, timeout: 1 }) }, ms)
      asks[id] = function (r) { clearTimeout(timer); res(r) }
      W.postMessage({ tack: type, id: id, payload: payload || null }, '*')
    })
  }
  W.addEventListener('message', function (e) {
    var d = e.data
    if (e.source !== W || !d) return
    if (d.tackVoice) return onVoice(d.tackVoice)
    if (!d.tackReply || !asks[d.id]) return
    var res = asks[d.id]; delete asks[d.id]; res(d.tackReply)
  })

  // Every unsent note goes out, one request per note and never two for the same one. A
  // note whose send failed stays unsent (red marker) and goes with the next save or on().
  function flush () {
    return Promise.all(notes.filter(n => !n.sid && !flying[n.id]).map(sendNote))
  }
  function sendNote (n) {
    flying[n.id] = 1
    return ask('send', { url: n.url, title: n.title, md: md(n), count: 1 }, 10000).then(function (r) {
      delete flying[n.id]
      var cur = byId(n.id)          // the notes may have been reloaded while the request ran
      if (!r.ok) {
        if (cur) toast('Не отправлено: ' + r.error + '. Заметка осталась и уйдёт со следующей')
        return
      }
      // deleted here while the send was in flight: the service has it now, so it goes at once
      if (!cur) {
        return ask('delete', { id: r.id }, 10000).then(function (d) {
          if (!d.ok) toast('Удалённая заметка всё же дошла до агента, удалить её не вышло: ' + d.error)
        })
      }
      cur.sid = r.id; save(); render()
      toast('Отправлено агенту')
    })
  }

  // --- Dictation ---
  //
  // 🎤 starts it in the extension; from then on the relay pushes the whole text said so far
  // and each push replaces only the dictated range of the comment (insertSaid, over the
  // text and caret as they were when it started). The same button, now «● Стоп», ends it and
  // the final text goes in the same way. The button is disabled while a request is in
  // flight. Closing the popup while dictating throws the dictation away (closePop); Save
  // while dictating waits for the final text (the popup's Save). voice() resolves true once
  // the text is in, false after a failure toast.
  var rec = 0                      // 0 idle, 1 dictating, 2 waiting for the final text
  var stopping = null              // that promise while rec is 2
  var dict = null                  // {b, ta, base, caret} of the dictation in progress
  /** `base` with `said` put in at `caret`, a space on each side where it would otherwise run
   *  into a word; and the caret after it. */
  function insertSaid (base, caret, said) {
    if (said === '') return { text: base, caret: caret }
    var before = base.slice(0, caret), after = base.slice(caret)
    var lead = before !== '' && !/\s$/.test(before) ? ' ' : ''
    var trail = after !== '' && !/^\s/.test(after) ? ' ' : ''
    return { text: before + lead + said + trail + after, caret: before.length + lead.length + said.length }
  }
  function putSaid (said) {
    var r = insertSaid(dict.base, dict.caret, said)
    dict.ta.value = r.text; dict.ta.setSelectionRange(r.caret, r.caret)
  }
  function dictOver () {
    var d = dict; rec = 0; stopping = null; dict = null
    d.b.disabled = false; d.b.textContent = '🎤'; d.b.className = 'cn'
    d.ta.readOnly = false; d.ta.focus()
  }
  // Words keep coming while the final text is awaited (a recognizer catching up shows its
  // progress); a failure after the stop is the stop's answer, not a push.
  function onVoice (v) {
    if (!rec) return
    if (v.error) { if (rec === 1) { dictOver(); toast('Диктовка не удалась: ' + v.error) } }
    else if (typeof v.said === 'string') putSaid(v.said)
  }
  function voice (b, ta) {
    if (!rec) {
      b.disabled = true
      return ask('voice-start', null, 10000).then(function (r) {
        b.disabled = false
        if (!r.ok) return toast(r.error)
        if (!b.isConnected) return ask('voice-cancel', null, 10000)  // closed while starting
        rec = 1; dict = { b: b, ta: ta, base: ta.value, caret: ta.selectionStart }
        ta.readOnly = true; b.textContent = '● Стоп'; b.className = 'dl'
      })
    }
    if (rec !== 1) return stopping
    rec = 2; b.disabled = true; b.textContent = '…'
    stopping = ask('voice-stop', null, 90000).then(function (r) {
      if (r.ok && r.text) putSaid(r.text)
      dictOver()
      if (!r.ok) toast(r.timeout ? r.error : 'Диктовка не удалась: ' + r.error)
      return !!r.ok
    })
    return stopping
  }

  // --- SPA navigation ---
  function nav () { if (!active) return; notes = load(); picked = []; render(); updBar() }
  function hookNav (add) {
    if (add && !oPush) {
      oPush = history.pushState; oRepl = history.replaceState
      history.pushState = function () { var r = oPush.apply(history, arguments); setTimeout(nav, 0); return r }
      history.replaceState = function () { var r = oRepl.apply(history, arguments); setTimeout(nav, 0); return r }
    } else if (!add && oPush) {
      history.pushState = oPush; history.replaceState = oRepl; oPush = oRepl = null
    }
  }
  function onStore (e) { if (e.key === 'tack_notes') nav() }

  // --- Activate / Deactivate ---
  //
  // on() is called after every page load of a tab in markup, and again while Tack is
  // active, so it applies its arguments to either state. `since` is when this markup
  // session began: the notes the service already has from before it are not shown any more.
  function on (o) {
    o = o || {}
    var fresh = !active
    if (fresh) { active = true; notes = load() }
    if (o.since) notes = notes.filter(n => !n.sid || n.ts >= o.since)
    if (fresh) {
      build()
      D.addEventListener('keydown', onKey, true)
      W.addEventListener('scroll', onScroll, true)
      W.addEventListener('resize', onScroll)
      W.addEventListener('popstate', nav)
      W.addEventListener('storage', onStore)
      // Pinch zoom and the software keyboard move the screen without moving the
      // page, so window scroll/resize alone would let the toolbar drift off it.
      if (W.visualViewport) {
        W.visualViewport.addEventListener('resize', onScroll)
        W.visualViewport.addEventListener('scroll', onScroll)
      }
      W.addEventListener('pageshow', onPageShow)
      hookNav(true)
    }
    paused = !!o.paused
    save(); applyPause()
    flush()
  }
  // A page restored from the back/forward cache comes back with the Tack it left with, even
  // if markup was ended on another page since: the extension says what the tab's state is
  // now. No answer leaves things as they are.
  function onPageShow (e) {
    if (!e.persisted) return
    ask('state', null, 10000).then(function (r) {
      if (!r || !r.ok || !active) return
      if (r.on) on({ paused: r.paused, since: r.since })
      else off()
    })
  }
  function off () {
    if (!active) return; active = false
    closePop(); clearPins()
    picked = []; hoverEl = null; sticky = 0; down = band = null
    W.removeEventListener('mouseup', onUpCatch, true)
    if (host) host.remove()
    host = shadow = catcher = label = null
    D.removeEventListener('keydown', onKey, true)
    W.removeEventListener('scroll', onScroll, true)
    W.removeEventListener('resize', onScroll)
    W.removeEventListener('popstate', nav)
    W.removeEventListener('storage', onStore)
    W.removeEventListener('pageshow', onPageShow)
    if (W.visualViewport) {
      W.visualViewport.removeEventListener('resize', onScroll)
      W.visualViewport.removeEventListener('scroll', onScroll)
    }
    hookNav(false)
  }

  // --- Programmatic API (the extension, tests) ---
  W.__tack = {
    on: on,
    off: off,
    list: function () { return notes.map(n => Object.assign({}, n)) },
    // style is {'font-size': '24px', ...} — before values are read off the browser
    add: function (elOrSel, note, edit, style) {
      var t = typeof elOrSel === 'string' ? (q(elOrSel) || D.querySelector(elOrSel)) : elOrSel
      if (!t || (!note && !edit && !style)) return null
      if (!active) notes = load()
      var n = mkNote(t, note || '')
      if (edit) n.edit = { a: edit.a || '', from: valOf(t, edit.a || ''), to: edit.to }
      if (style && W.getComputedStyle) {
        var cs4 = W.getComputedStyle(t)
        var arr = Object.keys(style)
          .map(k => ({ p: k, from: cs4.getPropertyValue(k), to: String(style[k]) }))
          .filter(x => x.to && x.to !== x.from)
        if (arr.length) {
          var got = applyPreview(t, arr)          // ask the browser what it resolves to
          arr.forEach(function (x) {
            if (got[x.p] && got[x.p] !== x.to && got[x.p] !== x.from) x.tc = got[x.p]
          })
          dropPreview()
          n.style = arr
        }
      }
      if (!note && !edit && !n.style) return null
      keep(n, t)
      return Object.assign({}, n)
    },
    open: function (elOrSel) {
      var t = typeof elOrSel === 'string' ? (q(elOrSel) || D.querySelector(elOrSel)) : elOrSel
      if (!t) return false
      newNote(t, t.getBoundingClientRect())
      return true
    }
  }
})()
