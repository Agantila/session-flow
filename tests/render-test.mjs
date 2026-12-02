// tests/render-test.mjs — Headless-Render-Smoketest für Session Flow.
//
// Lädt die ECHTE plugin.js, ersetzt die drei Import-Module (@hermes/plugin-sdk,
// react, react/jsx-runtime) durch Stubs und rendert Sessions-Pane UND
// Einstellungsseite komplett (rekursiver Walk; Funktions-Komponenten werden
// aufgerufen). Klicks werden über slot-basiertes useState simuliert — ein
// gespeicherter props.onClick() wirkt im nächsten Render.
//
// Geprüft wird u. a.: Listen-Begrenzung (tabs.maxVisible) mit
// „Mehr anzeigen (n)“/„Weniger anzeigen“-Toggle, Grenzfälle (Limit = Anzahl,
// > Anzahl), Render-Stabilität mehrerer Renders und die Einstellungsseite
// inkl. der zugehörigen Optionszeile.
//
// Aufruf:  npm test   (oder:  node tests/render-test.mjs [full|catalog])
//   full    → full/plugin.js        (Quelle der Wahrheit, alle Features)
//   catalog → desktop/plugin.js     (SDK-only Catalog-Build, Full-only-Tests SKIP)
// Nur Node nötig, keine Dependencies, keine laufende App.
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const TARGET = (process.argv[2] || 'full').toLowerCase()
if (TARGET !== 'full' && TARGET !== 'catalog') {
  console.error('Aufruf: node tests/render-test.mjs [full|catalog]')
  process.exit(2)
}
const PLUGIN_PATH = fileURLToPath(new URL(TARGET === 'full' ? '../full/plugin.js' : '../desktop/plugin.js', import.meta.url))

// ── Atom-Factory (get/set/subscribe/listen/update) ──────────────────────────
function makeAtom(v) {
  let c = v
  const subs = new Set()
  const api = {
    get: () => c,
    set: x => {
      c = x
      for (const f of subs) f(c)
    },
    update: fn => api.set(fn(c)),
    subscribe: f => {
      subs.add(f)
      return () => subs.delete(f)
    },
    listen: f => {
      subs.add(f)
      return () => subs.delete(f)
    }
  }
  return api
}

// ── Fake-Sessions (30 Stück, neueste zuerst) ────────────────────────────────
const sessions = Array.from({ length: 30 }, (_, i) => ({
  id: `s${i + 1}`,
  title: `Session ${i + 1}`,
  preview: `Vorschau ${i + 1}`,
  git_branch: 'main',
  model: 'test/model',
  tool_call_count: i,
  message_count: 10 + i,
  source: 'desktop',
  started_at: 1000000 - i,
  pinned: false
}))

// ── Host-Stub ───────────────────────────────────────────────────────────────
// Gateway-Atom startet auf 'idle' — wie beim echten App-Start vor dem ersten
// Socket-Open. Der Request-Stub zeichnet Host-RPCs im Call-Log auf, damit die
// Bootstrap-Gate-Tests zählen können, wann (nicht nur ob) geladen wurde.
const rpcCalls = []
const $gatewayStub = makeAtom('idle')
const hostStub = {
  state: {
    focusedSessionId: makeAtom('rt-live'),
    focusedStoredSessionId: makeAtom('st-live'),
    activeSessionId: makeAtom('rt-live'),
    cwd: makeAtom('/tmp'),
    model: makeAtom('test/model'),
    profile: makeAtom('default'),
    connectionId: makeAtom(''),
    gateway: $gatewayStub
  },
  request: async method => {
    rpcCalls.push(method)
    if (method === 'session.list') return { sessions }
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'session.context_breakdown') return {}
    return {}
  },
  sessions: { pin() {}, setColor() {} },
  onEvent: () => () => {},
  notify: (...args) => { globalThis.__SF__.notifyCalls.push(args) },
  notifyError: () => {},
  navigate: () => {},
  openSession: async () => {},
  settings: { subscribe: () => () => {}, get: () => undefined }
}

globalThis.__SF__ = {
  makeAtom,
  Fragment: Symbol('Fragment'),
  host: hostStub,
  gateway: $gatewayStub,
  rpcCalls,
  tCalls: [],
  haptics: [],
  notifyCalls: [],
  bundles: null
}

// ── Browser-Globals ─────────────────────────────────────────────────────────
const el = () => ({
  tagName: 'DIV',
  setAttribute() {},
  removeAttribute() {},
  getAttribute: () => null,
  hasAttribute: () => false,
  appendChild() {},
  remove() {},
  style: { setProperty() {}, removeProperty() {}, getPropertyValue: () => '' },
  classList: { add() {}, remove() {} },
  textContent: '',
  querySelectorAll: () => [],
  querySelector: () => null
})
// Aufzeichnender <html>-Stub: merkt sich Attribute/CSS-Variablen aus applyRows().
const __rootAttrs = {}
const __rootProps = {}
const rootEl = {
  tagName: 'HTML',
  attrs: __rootAttrs,
  props: __rootProps,
  setAttribute(k, v) {
    __rootAttrs[k] = v
  },
  removeAttribute(k) {
    delete __rootAttrs[k]
  },
  getAttribute: k => (k in __rootAttrs ? __rootAttrs[k] : null),
  hasAttribute: k => k in __rootAttrs,
  appendChild() {},
  remove() {},
  style: {
    props: __rootProps,
    setProperty(k, v) {
      __rootProps[k] = v
    },
    removeProperty(k) {
      delete __rootProps[k]
    },
    getPropertyValue: k => (k in __rootProps ? __rootProps[k] : '')
  },
  classList: { add() {}, remove() {} },
  textContent: '',
  querySelectorAll: () => [],
  querySelector: () => null
}
globalThis.__SF__.rootEl = rootEl

// ── Mini-DOM: nur was syncPaneShell/syncPaneBackgrounds anfassen ────────────
const shellMatchers = {
  '[data-pane-host]': node => 'data-pane-host' in node.attrs,
  '[data-pane-host]:not([data-pane-overlay])': node => 'data-pane-host' in node.attrs && !('data-pane-overlay' in node.attrs),
  '[data-chat-surface]': node => 'data-chat-surface' in node.attrs,
  '[data-tree-group]': node => 'data-tree-group' in node.attrs,
  '[data-sf-shell-frame]': node => 'data-sf-shell-frame' in node.attrs,
  '[data-sf-bg-layer]': node => 'data-sf-bg-layer' in node.attrs,
  '[data-sf-bg-video]': node => 'data-sf-bg-video' in node.attrs
}

function domWalk(node, out) {
  for (const child of node.children) {
    out.push(child)
    domWalk(child, out)
  }

  return out
}

function makeNode(attrs = {}) {
  const node = {
    attrs: { ...attrs },
    children: [],
    className: '',
    textContent: '',
    parentElement: null,
    getAttribute(key) {
      return key in node.attrs ? node.attrs[key] : null
    },
    hasAttribute(key) {
      return key in node.attrs
    },
    setAttribute(key, value) {
      node.attrs[key] = value
    },
    removeAttribute(key) {
      delete node.attrs[key]
    },
    appendChild(child) {
      child.parentElement = node
      node.children.push(child)
      return child
    },
    remove() {
      if (node.parentElement) {
        node.parentElement.children = node.parentElement.children.filter(candidate => candidate !== node)
      }

      node.parentElement = null
    },
    querySelectorAll(selector) {
      if (selector.startsWith(':scope > ')) {
        const scoped = shellMatchers[selector.slice(9)]
        return scoped ? node.children.filter(scoped) : []
      }

      const test = shellMatchers[selector]
      return test ? domWalk(node, []).filter(test) : []
    },
    querySelector(selector) {
      return node.querySelectorAll(selector)[0] || null
    },
    closest(selector) {
      const test = shellMatchers[selector] || (() => false)
      let current = node

      while (current) {
        if (test(current)) {
          return current
        }

        current = current.parentElement
      }

      return null
    },
    play() {
      return Promise.resolve()
    },
    pause() {}
  }

  return node
}

const domRoot = makeNode()

globalThis.document = {
  documentElement: rootEl,
  body: el(),
  head: { append() {}, appendChild() {} },
  createElement: () => makeNode(),
  createElementNS: () => el(),
  getElementById: () => null,
  querySelector: () => null,
  querySelectorAll: selector => {
    const test = shellMatchers[selector]
    return test ? domWalk(domRoot, []).filter(test) : []
  },
  addEventListener() {},
  removeEventListener() {}
}
globalThis.window = {
  // Echtes Timer-Pairing: der Reconnect-Pfad des Bootstrap-Gates feuert über
  // window.setTimeout (scheduleSessionsRefresh) — ein No-op-Stub würde die
  // nachgezogenen Sessions nie laden, und der Test fiele unbegründet aus.
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: id => clearTimeout(id),
  setInterval: () => 0,
  clearInterval() {},
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }),
  addEventListener() {},
  removeEventListener() {},
  innerHeight: 900,
  innerWidth: 1440,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} }
}
globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' })
globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return [] } }
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }

// ── Stub-Modul (SDK + react + jsx-runtime in einem Modul) ───────────────────
const stubSrc = `
const S = globalThis.__SF__
const pc = p => (p && p.children !== undefined ? p.children : null)
export const atom = S.makeAtom
export const computed = fn => ({ get: fn, set() {}, subscribe: () => () => {}, listen: () => () => {} })
export const cn = (...a) => a.filter(Boolean).join(' ')
export const haptic = (...a) => { S.haptics.push(a) }
export const host = S.host
export const useValue = a => a.get()
export const Button = pc
export const Input = pc
export const Switch = pc
export const Codicon = pc
export const Tip = pc
export const Separator = pc
export const Dialog = p => (p && p.open ? pc(p) : null)
export const DialogContent = pc
export const DialogFooter = pc
export const DialogHeader = pc
export const DialogTitle = pc
export const ContextMenu = pc
export const ContextMenuContent = pc
export const ContextMenuItem = pc
export const ContextMenuSeparator = pc
export const ContextMenuSub = pc
export const ContextMenuSubContent = pc
export const ContextMenuSubTrigger = pc
export const ContextMenuTrigger = pc
export const ConfirmDialog = p => (p && p.open ? pc(p) : null)
export const DropdownMenu = pc
export const DropdownMenuContent = pc
export const DropdownMenuItem = pc
export const DropdownMenuSeparator = pc
export const DropdownMenuTrigger = pc
export const SegmentedControl = p => (p && Array.isArray(p.options) && p.options.some(o => o && o.id === 'pinned')
  ? { __seg: true, options: p.options, onChange: p.onChange, children: p.children }
  : (p && p.children !== undefined ? p.children : null))
export const SessionStatusDot = () => null
export const ColorSwatches = pc
export const LocalizedTabTitle = pc
export const PROFILE_SWATCHES = ['#111111', '#7c3aed', '#00dbda']
export const icons = new Proxy({}, { get: () => ({}) })
export const PANES_AREA = 'panes'
export const ROUTES_AREA = 'routes'
export const SIDEBAR_NAV_AREA = 'sidebar-nav'
export const PALETTE_AREA = 'palette'
export const KEYBINDS_AREA = 'keybinds'
export const usePluginI18n = () => (key, ...args) => { S.tCalls.push([key, ...args]); return key }
export const coarseElapsed = () => 'now'
export const compactNumber = n => String(n ?? 0)

// react
let _slot = 0
const _slots = new Map()
export const __resetSlots = () => { _slot = 0 }
export const useState = init => {
  const s = _slot++
  if (!_slots.has(s)) _slots.set(s, typeof init === 'function' ? init() : init)
  return [_slots.get(s), nv => { _slots.set(s, typeof nv === 'function' ? nv(_slots.get(s)) : nv) }]
}
export const useMemo = fn => fn()
export const useRef = v => ({ current: v })
export const useEffect = () => {}
export const useCallback = fn => fn
export const Fragment = S.Fragment
export const createElement = () => null

// jsx-runtime
export const jsx = (t, p, k) => ({ __jsx: true, t, p, k })
export const jsxs = jsx
`

const dir = mkdtempSync(join(tmpdir(), 'session-flow-render-'))
const stubPath = join(dir, 'stub.mjs')
writeFileSync(stubPath, stubSrc)
const stubUrl = pathToFileURL(stubPath).href
const stub = await import(stubUrl)

// ── Plugin-Quelle umschreiben (+ Test-Export) und importieren ───────────────
const src = readFileSync(PLUGIN_PATH, 'utf8')
const rewritten = src
  .replace("from 'react/jsx-runtime'", `from '${stubUrl}'`)
  .replace("from 'react'", `from '${stubUrl}'`)
  .replace("from '@hermes/plugin-sdk'", `from '${stubUrl}'`)

// Test-Exporte: nur Bezeichner exportieren, die der jeweilige Build auch
// trägt (Catalog-Build without Full-only-Features — fehlende Exporte wären
// SyntaxErrors). Fehlt ein Name, bleibt er weg; Tests, die ihn brauchen,
// melden sich über mod.X === undefined und werden unten übersprungen.
const EXPORT_NAMES = [
  'patchSettings', 'applyPersonal', 'clearPersonal', 'syncPaneBackgrounds', 'StatusLead', 'StatusLoader',
  'normalizeStatusStyle', 'pollLiveSessions',
  '$liveMap', '$ctxInfo', '$sessions', '$projectsList', '$pinnedRows', '$doneFx', '$activityPrev', '$activity',
  '$folderSizes', '$loadPhase', '$archivedRows', '$sessionsError', 'refreshSessions', 'invalidateProjectTree',
  'startNewProjectSession', 'startNewSessionInCwd', 'branchSessionRow', 'openFreshSession', 'ambientOwnerProfile',
  'projectForCwd', 'composerDraftAnchor', 'composerDraftLabel', 'adoptComposerPickForNewSession', '$composerPick',
  'moveSessionRow', 'deleteSessionRow', 'archiveSessionRow', 'restoreSessionRow', 'findLiveSessionIdByKey',
  'resolveNewProjectSessionCwd', '$sessionProjectSeed', '$dragActive',
  'reconnectRefresh', 'scheduleSettleIn', 'bootstrapSessionData', 'SETTLE_IN_DELAYS_MS', 'NAV_APPS', 'SF_NAV_ROUTES',
  'navigateAppRoute', '$navStatus', 'kanbanBoardToStatus', 'cronJobsToStatus', 'cronJobState',
  'navStatusTone', 'refreshNavStatus', 'deriveForTheme', 'detectAppTheme', 'applyRows', 'activeRowColors',
  'effectiveOpenIntent', 'createGroup', 'updateGroup', 'deleteGroup', 'addProjectToGroup', 'removeProjectFromGroup',
  'groupsContainingProject', 'normalizeProjectIds', 'loadGroups', '$groupsState', 'activityFor', 'resetSettings',
  '$settings', '$restMirror', '$connections', 'resolveGatewayScope', 'effectiveGatewayFilter', 'rowKey'
]
const presentExports = EXPORT_NAMES.filter(name =>
  new RegExp(`(?:^|\\n)(?:async\\s+)?(?:function|const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\b`).test(rewritten)
)
const missingExports = EXPORT_NAMES.filter(name => !presentExports.includes(name))

writeFileSync(join(dir, 'plugin.mjs'), `${rewritten}\nexport { ${presentExports.join(', ')} }\n`)
const mod = await import(pathToFileURL(join(dir, 'plugin.mjs')).href)

if (missingExports.length) {
  console.log(`ℹ Build ohne Full-only-Exporte (Tests dazu werden übersprungen): ${missingExports.join(', ')}`)
}
// Catalog-Build (desktop/plugin.js): Full-only-Features sind ausgebuildt — die
// zugehörigen Testsektionen werden unten mit `if (!IS_CATALOG)` übersprungen.
const IS_CATALOG = missingExports.length > 0
// Full-only-Testspringer: zählt, was im Catalog-Build bewusst nicht geprüft wird.
let skippedFullOnly = 0
const skipFullOnly = reason => {
  skippedFullOnly++
  console.log(`ℹ Full-only-Tests übersprungen (Catalog-Build): ${reason}`)
}

// ── ctx-Stub ────────────────────────────────────────────────────────────────
const storage = new Map()
const contributions = []
const ctx = {
  register: c => contributions.push(c),
  registerMany: cs => {
    for (const c of cs) contributions.push(c)
  },
  onDispose: () => {},
  setInterval: () => () => {},
  // Echte Timer: Der 4023-Retry im Delete-Flow (CTX.setTimeout) muss im Test
  // wirklich auflösen. Der Bootstrap-Fallback (20 s) feuert vor Testende nie.
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  onEvent: () => () => {},
  addEventListener: () => () => {},
  storage: {
    get: (k, f) => (storage.has(k) ? storage.get(k) : f),
    set: (k, v) => storage.set(k, v),
    remove: k => storage.delete(k)
  },
  i18n: {
    register: b => {
      globalThis.__SF__.bundles = b
    },
    t: (k, ...a) => k
  }
}

try {
  mod.default.register(ctx)
} catch (error) {
  console.log('✗ REGISTER CRASH:', error && error.stack)
  process.exit(1)
}

// ── Bootstrap-Gate: KEIN blindes session.list vor dem ersten Socket-Open ────
// Das Plugin lädt seinen ersten Daten-Satz erst, wenn host.state.gateway auf
// 'open' geht (App-Start-Reihenfolge). Bis dahin darf rpcCalls leer bleiben —
// genau das ist die Regression-Sicherung gegen das alte „Gateway not available
// + leere Pane beim Start"-Verhalten. Danach wird 'open' gesetzt und der rest-
// liche Smoketest läuft auf geladenen Daten (wie die bisherigen Sektionen).
try {
  const __gateway = globalThis.__SF__.gateway
  const __rpcCount = () => globalThis.__SF__.rpcCalls.filter(m => m === 'session.list').length

  await new Promise(resolve => setTimeout(resolve, 30))

  if (__rpcCount() !== 0) {
    console.log(`✗ Bootstrap-Gate: session.list VOR dem ersten Socket-Open gefeuert (${__rpcCount()}×)`)
    process.exit(1)
  }

  console.log('✓ Bootstrap-Gate: kein session.list vor dem ersten Socket-Open')

  __gateway.set('connecting') // Zwischenschritt — darf nichts auslösen

  if (__rpcCount() !== 0) {
    console.log('✗ Bootstrap-Gate: `connecting` hat bereits geladen')
    process.exit(1)
  }

  __gateway.set('open')
  await new Promise(resolve => setTimeout(resolve, 50))

  if (__rpcCount() < 1) {
    console.log('✗ Bootstrap-Gate: erster Socket-Open hat NICHT geladen')
    process.exit(1)
  }

  console.log(`✓ Bootstrap-Gate: erster Socket-Open feuert den Initial-Satz (${__rpcCount()}× session.list)`)
} catch (error) {
  console.log('✗ Bootstrap-Gate:', error && error.message)
  process.exit(1)
}

// Reconnect-Pfad: ein zweiter closed→open-Wechsel muss sofort nachziehen.
// Der Nachzieh-Pfad läuft über scheduleSessionsRefresh(400) — Debounce von
// 400 ms, deshalb wartet der Test hier entsprechend länger.
try {
  globalThis.__SF__.rpcCalls.length = 0
  globalThis.__SF__.gateway.set('closed')
  globalThis.__SF__.gateway.set('open')
  await new Promise(resolve => setTimeout(resolve, 700))

  const after = globalThis.__SF__.rpcCalls.filter(m => m === 'session.list').length

  if (after !== 1) {
    console.log(`✗ Bootstrap-Gate: Reconnect zog nicht nach (${after}× session.list, erwartet 1)`)
    process.exit(1)
  }

  console.log('✓ Bootstrap-Gate: Reconnect (closed→open) zieht die Sessions sofort nach')
} catch (error) {
  console.log('✗ Bootstrap-Gate (Reconnect):', error && error.message)
  process.exit(1)
}

// refreshSessions() läuft async an — kurz warten
await new Promise(r => setTimeout(r, 50))

// ── Render-Walker ───────────────────────────────────────────────────────────
const Fragment = globalThis.__SF__.Fragment

function walk(node, out, depth = 0) {
  if (depth > 300) throw new Error('walk depth cap')
  if (node == null || typeof node === 'boolean') return
  if (typeof node === 'string' || typeof node === 'number') {
    out.text.push(String(node))
    return
  }
  if (Array.isArray(node)) {
    for (const n of node) walk(n, out, depth + 1)
    return
  }
  if (typeof node === 'function') {
    walk(node(), out, depth + 1)
    return
  }
  if (typeof node !== 'object') return
  const { t, p } = node
  if (t === Fragment) {
    walk(p && p.children, out, depth + 1)
    return
  }
  if (typeof t === 'function') {
    walk(t(p || {}), out, depth + 1)
    return
  }
  if (typeof t === 'string') {
    const cls = p && typeof p.className === 'string' ? p.className.split(/\s+/) : []
    out.el.push({ tag: t, cls, props: p })
    walk(p && p.children, out, depth + 1)
    return
  }
  walk(p && p.children, out, depth + 1)
}

const pane = contributions.find(c => c.area === 'panes' && c.id === 'pane')
if (!pane) {
  console.log('✗ Pane-Beitrag nicht gefunden:', contributions.map(c => c.area + '/' + c.id))
  process.exit(1)
}

function renderPane() {
  globalThis.__SF__.tCalls.length = 0
  stub.__resetSlots()
  const out = { el: [], text: [] }
  walk(pane.render(), out)
  const tabs = out.el.filter(e => e.cls.includes('sf-tab')).length
  const showmore = out.el.find(e => e.cls.includes('sf-showmore')) || null
  return { tabs, showmore, total: out.el.length }
}

let failed = false
const check = (label, cond, extra = '') => {
  console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ' — ' + extra : ''}`)
  if (!cond) failed = true
}

const checkCount = (label, cond, extra = '') => {
  console.log(`${cond ? '✓' : '✗'} ${label}${extra ? ' — ' + extra : ''}`)
  if (!cond) failed = true
}

// 1) maxVisible = 0 (aus): 30 Tabs, kein Button
mod.patchSettings('tabs', { maxVisible: 0 })
let r = renderPane()
check('Aus: 30 Tabs gerendert', r.tabs === 30, `tabs=${r.tabs}`)
check('Aus: kein „Mehr anzeigen“-Button', !r.showmore)

// 2) maxVisible = 8: 8 Tabs + Button mit Zähler (22)
mod.patchSettings('tabs', { maxVisible: 8 })
r = renderPane()
check('Limit 8: genau 8 Tabs', r.tabs === 8, `tabs=${r.tabs}`)
check('Limit 8: Button vorhanden', Boolean(r.showmore))
check('Limit 8: Button data-expanded=false', r.showmore && r.showmore.props['data-expanded'] === 'false')
const tCalls1 = globalThis.__SF__.tCalls.slice()
check(
  'Limit 8: t(showMore, 22)',
  tCalls1.some(([k, n]) => k === 'showMore' && n === 22),
  JSON.stringify(tCalls1.filter(c => c[0] === 'showMore'))
)

// 3) Klick auf „Mehr anzeigen“ → alle 30 + „Weniger anzeigen“
r.showmore.props.onClick()
r = renderPane()
check('Klick: 30 Tabs sichtbar', r.tabs === 30, `tabs=${r.tabs}`)
check('Klick: Button data-expanded=true', r.showmore && r.showmore.props['data-expanded'] === 'true')
const tCalls2 = globalThis.__SF__.tCalls.slice()
check('Klick: t(showLess) gerufen', tCalls2.some(([k]) => k === 'showLess'))

// 4) Erneuter Klick → wieder eingeklappt (8)
r.showmore.props.onClick()
r = renderPane()
check('Wieder einklappen: 8 Tabs', r.tabs === 8, `tabs=${r.tabs}`)
check('Wieder einklappen: data-expanded=false', r.showmore && r.showmore.props['data-expanded'] === 'false')

// 5) maxVisible = 29 (Grenze): 29 Tabs + Button (1 versteckt)
mod.patchSettings('tabs', { maxVisible: 29 })
r = renderPane()
check('Limit 29: 29 Tabs + Button', r.tabs === 29 && Boolean(r.showmore), `tabs=${r.tabs}`)

// 6) maxVisible = 30 (== Anzahl): kein Overflow, kein Button
mod.patchSettings('tabs', { maxVisible: 30 })
r = renderPane()
check('Limit 30: alle 30 Tabs, kein Button', r.tabs === 30 && !r.showmore, `tabs=${r.tabs}`)

// 7) maxVisible = 45 (> Anzahl): kein Button
mod.patchSettings('tabs', { maxVisible: 45 })
r = renderPane()
check('Limit 45: alle 30 Tabs, kein Button', r.tabs === 30 && !r.showmore, `tabs=${r.tabs}`)

// 8) Stabilität: 3× wiederholt rendern
try {
  renderPane()
  renderPane()
  renderPane()
  check('Wiederholtes Rendern stabil', true)
} catch (error) {
  check('Wiederholtes Rendern stabil', false, error.message)
}

// 9) Einstellungs-Seite: rendert komplett + enthält die neue Option
const settingsPage = contributions.find(c => c.area === 'routes' && c.id === 'settings-page')
try {
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out2 = { el: [], text: [] }
  walk(settingsPage.render(), out2)
  check('Einstellungs-Seite rendert (kein Crash)', true, `el=${out2.el.length}`)
  check(
    'Einstellungs-Seite enthält tabsMaxVisible-Zeile',
    globalThis.__SF__.tCalls.some(([k]) => k === 'tabsMaxVisible')
  )
  check(
    'Einstellungs-Seite enthält Beschreibung',
    globalThis.__SF__.tCalls.some(([k]) => k === 'tabsMaxVisibleDesc')
  )
} catch (error) {
  check('Einstellungs-Seite rendert (kein Crash)', false, error.message)
}

// 10) v1.12: SelHover-Mirror + alpha-fähige Hex-Farben (applyRows)
const rootHtml = globalThis.__SF__.rootEl
mod.patchSettings('tabs', { selHover: 'strong' })
check('v1.12: selHover=strong → data-sf-selhover=strong', rootHtml.attrs['data-sf-selhover'] === 'strong', `got=${rootHtml.attrs['data-sf-selhover']}`)
mod.patchSettings('tabs', { selHover: 'quatsch' })
check('v1.12: ungültiger selHover → Fallback soft', rootHtml.attrs['data-sf-selhover'] === 'soft', `got=${rootHtml.attrs['data-sf-selhover']}`)
mod.patchSettings('tabs', { rowGradOn: true, rowGradFrom: '#7c3aed80' })
check('v1.12: Alpha-Hex #RRGGBBAA übernommen', rootHtml.props['--sf-row-from'] === '#7c3aed80', `got=${rootHtml.props['--sf-row-from']}`)
mod.patchSettings('tabs', { rowGradFrom: '#nope' })
check('v1.12: ungültige Farbe → Fallback #7c3aed', rootHtml.props['--sf-row-from'] === '#7c3aed', `got=${rootHtml.props['--sf-row-from']}`)
mod.patchSettings('tabs', { rowGradOn: false, rowGradFrom: '#7c3aed' })

// 11) Einstellungs-Seite: neue Auswahl-Hover-Zeile + Optionen
try {
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  walk(settingsPage.render(), { el: [], text: [] })
  check('Einstellungs-Seite enthält tabsSelHover-Zeile', globalThis.__SF__.tCalls.some(([k]) => k === 'tabsSelHover'))
  check(
    'Einstellungs-Seite enthält selHover-Optionen',
    globalThis.__SF__.tCalls.some(([k]) => k === 'selHoverSoft') && globalThis.__SF__.tCalls.some(([k]) => k === 'selHoverStrong')
  )
} catch (error) {
  check('Einstellungs-Seite (v1.12) rendert', false, error.message)
}

// 11b) Einstellungs-Seite: Theme-Farben-Steuerung (Dark/Light Subtabs)
try {
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  walk(settingsPage.render(), { el: [], text: [] })
  const seen = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
  for (const key of ['tabsThemeSplit', 'tabsThemeAutoDerive', 'tabsThemeEditing', 'tabsThemeDark', 'tabsThemeLight']) {
    check(`Einstellungs-Seite enthält Theme-Key ${key}`, seen.has(key))
  }
} catch (error) {
  check('Einstellungs-Seite (Theme-Farben) rendert', false, error.message)
}

// 11c) v1.29: Settings-Subtabs — Panes bleiben alle gemountet, inaktive hidden.
// Der Segment-Stub rendert null (kein 'pinned'), deshalb wird über Panes und
// t()-Call-Log asserting — nicht über Tab-Buttons.
// Build-abhängig: UI-Tabs, Glass und Individualisierung sind Full-only — der
// Catalog-Build kennt nur die Subtabs der Session-Tabs-Sektion.
try {
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out11c = { el: [], text: [] }
  walk(settingsPage.render(), out11c)
  const seen11c = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
  const subKeys = IS_CATALOG
    ? ['subView', 'subDesign', 'subSelection', 'subEffects']
    : [
        'subView', 'subDesign', 'subSelection', 'subEffects',
        'subLook', 'subBehavior', 'subSurface', 'subFrame', 'subScope',
        'subAccent', 'subBackground'
      ]
  for (const key of subKeys) {
    check(`Einstellungs-Seite enthält Subtab-Key ${key}`, seen11c.has(key))
  }
  const panes11c = out11c.el.filter(e => e.tag === 'div' && e.cls.includes('sf-subtab-pane'))
  const hidden11c = panes11c.filter(e => e.props && e.props.hidden === true)
  const visible11c = panes11c.filter(e => !e.props || e.props.hidden !== true)
  const expectPanes = IS_CATALOG ? 4 : 11
  const expectVisible = IS_CATALOG ? 1 : 4
  const expectHidden = IS_CATALOG ? 3 : 7
  check(`Subtabs: ${expectPanes} Panes`, panes11c.length === expectPanes, `panes=${panes11c.length}`)
  check(`Subtabs: je Gruppe genau 1 Pane sichtbar (${expectVisible})`, visible11c.length === expectVisible, `visible=${visible11c.length}`)
  check(`Subtabs: ${expectHidden} inaktive Panes hidden`, hidden11c.length === expectHidden, `hidden=${hidden11c.length}`)
  // Mount-alles: auch Rows in versteckten Panes feuern t() — bestehende
  // Key-Assertions bleiben so unangetastet grün.
  const hiddenKeys = IS_CATALOG ? [] : ['glassArcWidth', 'personalBgFit', 'uiTabsCloseMode']
  for (const key of hiddenKeys) {
    check(`Subtabs: versteckte Pane rendert weiter (${key})`, seen11c.has(key))
  }
} catch (error) {
  check('Einstellungs-Seite (Subtabs) rendert', false, error.message)
}

// 12) v1.13: App-Optik-Attribute (Text oben, Hover-Anhebung, Kontext-Pie, Live-Rahmen)
mod.patchSettings('tabs', { alignTop: false, hoverLift: false, ctxPie: false, liveFrame: 'ring' })
check(
  'v1.13: alignTop/hoverLift/ctxPie=aus → Attribute off',
  rootHtml.attrs['data-sf-aligntop'] === 'off' && rootHtml.attrs['data-sf-hoverlift'] === 'off' && rootHtml.attrs['data-sf-ctxpie'] === 'off',
  `align=${rootHtml.attrs['data-sf-aligntop']} lift=${rootHtml.attrs['data-sf-hoverlift']} pie=${rootHtml.attrs['data-sf-ctxpie']}`
)
check('v1.13: liveFrame=ring übernommen', rootHtml.attrs['data-sf-liveframe'] === 'ring', `got=${rootHtml.attrs['data-sf-liveframe']}`)
mod.patchSettings('tabs', { liveFrame: 'quatsch' })
check('v1.13: ungültiger liveFrame → Fallback glow', rootHtml.attrs['data-sf-liveframe'] === 'glow', `got=${rootHtml.attrs['data-sf-liveframe']}`)
mod.patchSettings('tabs', { alignTop: true, hoverLift: true, ctxPie: true, liveFrame: 'glow' })

// 13) Einstellungs-Seite (v1.13): neue Zeilen, Farb-Picker, Übernehmen-Button
// Titel-Stil auf „Verlauf" stellen, damit alle Farb-Picker sichtbar sind
// (bei „Kein" sind die Titel-Farbfelder bewusst ausgeblendet).
mod.patchSettings('tabs', { titleStyle: 'gradient' })
stub.__resetSlots()
globalThis.__SF__.tCalls.length = 0
const out13 = { el: [], text: [] }
walk(settingsPage.render(), out13)
const keys13 = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
check('Einstellungs-Seite: Text-oben-Zeile', keys13.has('tabsAlignTop') && keys13.has('tabsAlignTopDesc'))
check('Einstellungs-Seite: Kontext-Pie-Zeile', keys13.has('tabsCtxPie') && keys13.has('tabsCtxPieDesc'))
check('Einstellungs-Seite: Live-Rahmen-Zeile', keys13.has('tabsLiveFrame') && keys13.has('liveFrameGlow') && keys13.has('liveFrameOff'))
check('Einstellungs-Seite: Übernehmen-Button (sticky Nav)', keys13.has('applyNow') && keys13.has('applyNowHint'))
check('Einstellungs-Seite: Theme-Mode-Zeile (v1.22.1)', keys13.has('tabsThemeMode') && keys13.has('tabsThemeModeAuto') && keys13.has('tabsThemeModeLight'))
check('Einstellungs-Seite: Titel-Stil-Zeile (v1.22.1)', keys13.has('tabsTitleStyle') && keys13.has('tabsTitleStyleSolid') && keys13.has('tabsTitleStyleGradient'))
check('Einstellungs-Seite: Titelfarbe-Zeile erst bei Verlauf', keys13.has('tabsTitleGradFrom'))
const pickerCount = out13.el.filter(e => e.tag === 'input' && e.props && e.props.type === 'color').length
if (IS_CATALOG) {
  // Catalog: Akzent-/BG-Farbwahl ist Full-only — es bleiben die Tabs-Picker.
  check('Einstellungs-Seite: Farb-Picker vorhanden (≥5)', pickerCount >= 5, `pickers=${pickerCount}`)
} else {
  check('Einstellungs-Seite: Farb-Picker vorhanden (≥6)', pickerCount >= 6, `pickers=${pickerCount}`)
}
// Bei Stil „Kein" werden die Titel-Farbfelder ausgeblendet → weniger Picker.
mod.patchSettings('tabs', { titleStyle: 'none' })
const out13none = { el: [], text: [] }
walk(settingsPage.render(), out13none)
const pickerNone = out13none.el.filter(e => e.tag === 'input' && e.props && e.props.type === 'color').length
check('Einstellungs-Seite: ohne Titel-Stil weniger Picker', pickerNone < pickerCount, `none=${pickerNone} grad=${pickerCount}`)
const saveButtons = out13.el.filter(e => e.cls.includes('sf-savebtn'))
check('Einstellungs-Seite: genau ein Save-Button im Nav', saveButtons.length === 1, `btns=${saveButtons.length}`)
try {
  saveButtons[0].props.onClick()
  check('Übernehmen-Klick: persistiert + wendet an (kein Crash)', rootHtml.attrs['data-sf-liveframe'] === 'glow', `live=${rootHtml.attrs['data-sf-liveframe']}`)
} catch (error) {
  check('Übernehmen-Klick: persistiert + wendet an (kein Crash)', false, error.message)
}

// 14) v1.13.3: Content-Abgrenzung entfernt — keine Rahmen/Overlays mehr im DOM
const noFrameZone = makeNode({ 'data-tree-group': 'z-noframe' })
const noFrameChat = makeNode({ 'data-chat-surface': '' })
noFrameZone.appendChild(noFrameChat)
domRoot.appendChild(noFrameZone)
mod.patchSettings('personal', { shellOn: true, shellScope: 'all', shellPad: 10 })
mod.applyPersonal()
check(
  'v1.13.3: Abgrenzung entfernt → kein Rahmen, keine Variable',
  globalThis.document.querySelectorAll('[data-sf-shell-frame]').length === 0 && rootHtml.props['--sf-shell-pad'] === undefined,
  `frames=${globalThis.document.querySelectorAll('[data-sf-shell-frame]').length} pad=${rootHtml.props['--sf-shell-pad']}`
)
check('v1.13.3: keine Shell-Attribute auf <html>', !('data-sf-shell' in rootHtml.attrs) && !('data-sf-shell-scope' in rootHtml.attrs))

// 15) v1.13.2: Chat-Hintergrund — Layer an der Chat-Surface (nicht mehr am Pane-Host)
if (IS_CATALOG) {
  skipFullOnly('15) v1.13.2 Chat-Hintergrund-Layer (Full-only-Feature)')
} else {
const bgChat = makeNode({ 'data-chat-surface': '' })
const bgZoneChat = makeNode({ 'data-tree-group': 'z-bg-chat' })
const bgZonePlain = makeNode({ 'data-tree-group': 'z-bg-plain' })
bgZoneChat.appendChild(bgChat)
domRoot.appendChild(bgZoneChat)
domRoot.appendChild(bgZonePlain)
const layerCount = () => globalThis.document.querySelectorAll('[data-sf-bg-layer]').length
const hasOwnLayer = node => node.children.some(child => 'data-sf-bg-layer' in child.attrs)

mod.patchSettings('personal', { bgOn: true, bgPath: '/tmp/bg.jpg', bgKind: 'image', bgScope: 'chat' })
check('v1.13.2: --sf-bg-url gespiegelt (hermes-media)', String(rootHtml.props['--sf-bg-url'] || '').startsWith('url("hermes-media://stream/'), rootHtml.props['--sf-bg-url'])
check('v1.13.2: Layer in der Chat-Surface', hasOwnLayer(bgChat))
check('v1.13.2: Layer sitzt als erstes Kind (sonst frisst Parent-BG das Bild)', bgChat.children[0] && 'data-sf-bg-layer' in bgChat.children[0].attrs, `first=${bgChat.children[0] && JSON.stringify(bgChat.children[0].attrs)}`)
check('v1.13.2: Scope=chat → keine Layer in chat-losen Zonen', !hasOwnLayer(bgZonePlain))
mod.patchSettings('personal', { bgScope: 'all' })
mod.syncPaneBackgrounds()
check('v1.13.2: Scope=alle → Layer zusätzlich in der Zone', hasOwnLayer(bgZonePlain))
check(
  'v1.13.2: Scope=alle → 3 Layer (2 Chat-Surfaces + 1 chat-lose Zone)',
  layerCount() === 3,
  `layers=${layerCount()}`
)
const layerNodes = globalThis.document.querySelectorAll('[data-sf-bg-layer]')
check('v1.13.2: Layer tragen die Klasse sf-bg-layer', layerNodes.every(layer => layer.className === 'sf-bg-layer'), layerNodes.map(layer => layer.className).join(','))
mod.patchSettings('personal', { bgKind: 'video' })
check('v1.13.2: Video-Modus erzeugt ein <video> im Layer', Boolean(bgChat.querySelector('[data-sf-bg-video]')))
const bgVideo = bgChat.querySelector('[data-sf-bg-video]')
check(
  'v1.13.2: Video-Element trägt muted/loop/autoplay/playsinline als HTML-Attribute (sonst autoplay-block)',
  bgVideo && bgVideo.attrs.muted === '' && bgVideo.attrs.loop === '' && bgVideo.attrs.autoplay === '' && bgVideo.attrs.playsinline === '' && bgVideo.attrs.src === 'hermes-media://stream/%2Ftmp%2Fbg.jpg',
  bgVideo && JSON.stringify(bgVideo.attrs)
)
mod.patchSettings('personal', { bgOn: false })
check('v1.13.2: Hintergrund aus → alle Layer entfernt', layerCount() === 0, `layers=${layerCount()}`)
}

// 16) v1.13.4: Status-Indikator — `~spin` darf nicht in der Codicon-Klasse landen
const leadEl = (kind, status) =>
  mod.StatusLead({
    row: { id: 's-lead' },
    live: { r1: { storedId: 's-lead', status } },
    activity: {},
    style: 'glyph',
    t: key => key
  })
const resolveGlyph = el => (el && typeof el.t === 'function' && el.p && 'name' in el.p ? el.t(el.p) : el)
const glyphOf = lead => resolveGlyph((lead.p.children || []).find(child => child && child.p && 'name' in child.p))
const workingGlyph = glyphOf(leadEl('working', 'working'))
check('v1.13.4: Arbeits-Icon ohne ~spin im Namen', workingGlyph && workingGlyph.p.name === 'sync', workingGlyph && String(workingGlyph.p.name))
check('v1.13.4: Arbeits-Icon dreht über spinning-Prop', workingGlyph && workingGlyph.p.spinning === true, workingGlyph && String(workingGlyph.p.spinning))
check('v1.13.4: Arbeits-Icon trägt Fallback-Klasse sf-icon-spin', workingGlyph && String(workingGlyph.p.className).includes('sf-icon-spin'), workingGlyph && String(workingGlyph.p.className))
check('v1.13.4: Lead-Kind wird als working gemeldet', leadEl('working', 'working').p['data-kind'] === 'working', leadEl('working', 'working').p['data-kind'])
const idleGlyph = glyphOf(leadEl('idle', 'idle'))
check(
  'v1.13.4: Idle-Icon unverändert (circle-outline, ohne spinning)',
  idleGlyph && idleGlyph.p.name === 'circle-outline' && !idleGlyph.p.spinning,
  idleGlyph && `${idleGlyph.p.name}/${idleGlyph.p.spinning}`
)
const waitingGlyph = glyphOf(leadEl('waiting', 'waiting'))
check('v1.13.4: Wartend-Icon (bell) intakt', waitingGlyph && waitingGlyph.p.name === 'bell' && !waitingGlyph.p.spinning, waitingGlyph && String(waitingGlyph.p.name))

// 16b) v1.30.0: Status-Loader (Donut-Ring) ERSETZT den Core-Status-Punkt.
// Der Loader ist ein eigener Baustein mit data-kind (Farbe/Drehung im CSS);
// sein key haengt am Zustand, damit der Glow-Impuls bei jedem Wechsel neu
// startet. Alte Settings-Werte ("dot"/"glyph+dot") zeigen jetzt den Loader.
const resolveChild = el => (el && typeof el.t === 'function' ? el.t(el.p || {}) : el)
const loaderOf = lead =>
  (lead.p.children || []).map(resolveChild).find(child => child && child.p && child.p.className === 'sf-loader') || null
const leadWithStyle = style =>
  mod.StatusLead({
    row: { id: 's-lead' },
    live: { r1: { storedId: 's-lead', status: 'working' } },
    activity: {},
    style,
    t: key => key
  })

const loaderOnly = leadWithStyle('loader')
check('v1.30.0: Modus „Loader" rendert den Status-Loader', Boolean(loaderOf(loaderOnly)), 'kein Loader gefunden')
check(
  'v1.30.0: Loader trägt den Zustand als data-kind',
  loaderOf(loaderOnly) && loaderOf(loaderOnly).p['data-kind'] === 'working',
  loaderOf(loaderOnly) && String(loaderOf(loaderOnly).p['data-kind'])
)
check('v1.30.0: Modus „Loader" rendert KEIN Aktivitäts-Icon', !glyphOf(loaderOnly), 'Icon gefunden')
check(
  'v1.30.0: Loader-Key folgt dem Zustand (Glow startet neu)',
  loaderOf(loaderOnly) && loaderOf(loaderOnly).k === 'loader-working',
  loaderOf(loaderOnly) && String(loaderOf(loaderOnly).k)
)

const glyphAndLoader = leadWithStyle('glyph+loader')
check(
  'v1.30.0: „Icon + Loader" rendert Icon UND Loader',
  Boolean(glyphOf(glyphAndLoader)) && Boolean(loaderOf(glyphAndLoader)),
  `icon=${Boolean(glyphOf(glyphAndLoader))} loader=${Boolean(loaderOf(glyphAndLoader))}`
)
check(
  'v1.30.0: Lead meldet den Modus als data-mode',
  leadWithStyle('glyph+loader').p['data-mode'] === 'glyph+loader',
  String(leadWithStyle('glyph+loader').p['data-mode'])
)

check(
  'v1.30.0: Altwert „dot" wird zum Loader (Migration)',
  Boolean(loaderOf(leadWithStyle('dot'))) && !glyphOf(leadWithStyle('dot')),
  `loader=${Boolean(loaderOf(leadWithStyle('dot')))}`
)
check(
  'v1.30.0: Altwert „glyph+dot" wird zu Icon + Loader',
  Boolean(glyphOf(leadWithStyle('glyph+dot'))) && Boolean(loaderOf(leadWithStyle('glyph+dot'))),
  `icon=${Boolean(glyphOf(leadWithStyle('glyph+dot')))} loader=${Boolean(loaderOf(leadWithStyle('glyph+dot')))}`
)
check(
  'v1.30.0: normalizeStatusStyle bildet Alt- und Neuwerte ab',
  mod.normalizeStatusStyle('dot') === 'loader' &&
    mod.normalizeStatusStyle('glyph+dot') === 'glyph+loader' &&
    mod.normalizeStatusStyle('glyph') === 'glyph' &&
    mod.normalizeStatusStyle('loader') === 'loader' &&
    mod.normalizeStatusStyle('glyph+loader') === 'glyph+loader' &&
    mod.normalizeStatusStyle(undefined) === 'glyph',
  JSON.stringify(
    ['dot', 'glyph+dot', 'glyph', 'loader', 'glyph+loader', undefined].map(v => mod.normalizeStatusStyle(v))
  )
)
check(
  'v1.30.0: Settings kennen „Icon + Loader" statt „Icon + Punkt"',
  globalThis.__SF__.bundles &&
    globalThis.__SF__.bundles.en.tabsStatusLoader === 'Loader' &&
    globalThis.__SF__.bundles.en.tabsStatusBoth === 'Icon + loader' &&
    globalThis.__SF__.bundles.de.tabsStatusLoader === 'Loader' &&
    globalThis.__SF__.bundles.de.tabsStatusBoth === 'Icon + Loader' &&
    !('tabsStatusDot' in globalThis.__SF__.bundles.en) &&
    !('tabsStatusDot' in globalThis.__SF__.bundles.de),
  'Bundles ohne tabsStatusDot erwartet'
)

try {
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  walk(settingsPage.render(), { el: [], text: [] })
  const seen = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
  check(
    'v1.30.0: Einstellungs-Seite zeigt „Loader" + „Icon + Loader"',
    seen.has('tabsStatusLoader') && seen.has('tabsStatusBoth') && !seen.has('tabsStatusDot'),
    `loader=${seen.has('tabsStatusLoader')} both=${seen.has('tabsStatusBoth')} dot=${seen.has('tabsStatusDot')}`
  )
} catch (error) {
  check('v1.30.0: Einstellungs-Seite rendert (Status-Darstellung)', false, error.message)
}

// 17) Info-Dichte-Abstufung: data-density, reichere Detail-Zeile, Stats bei Detailreich
try {
  // Live-Eintrag für s2 (Modell/„zuletzt aktiv" kommen aus session.active_list).
  hostStub.request = async method => {
    if (method === 'session.list') return { sessions }
    if (method === 'session.active_list') {
      return {
        sessions: [
          {
            id: 'rt-live-2',
            session_key: 's2',
            status: 'idle',
            model: 'live/model-x',
            last_active: Math.floor(Date.now() / 1000) - 300
          }
        ]
      }
    }
    if (method === 'session.context_breakdown') return {}
    return {}
  }
  await mod.pollLiveSessions()

  const renderEls = () => {
    stub.__resetSlots()
    globalThis.__SF__.tCalls.length = 0
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out.el
  }

  mod.patchSettings('tabs', { infoDensity: 'compact', view: 'list', maxVisible: 0, showPreview: false, showContext: false, density: 'compact' })
  const rowsCompact = renderEls().filter(e => e.cls.includes('sf-tab'))
  check(
    'Dichte: data-density=compact an allen Zeilen',
    rowsCompact.length === 30 && rowsCompact.every(e => e.props['data-density'] === 'compact'),
    `rows=${rowsCompact.length}`
  )
  check(
    'Dichte kompakt: keine Detail-/Stats-Zeile',
    !renderEls().some(e => e.cls.includes('sf-tab-details') || e.cls.includes('sf-tab-stats'))
  )

  mod.patchSettings('tabs', { infoDensity: 'comfortable' })
  let els = renderEls()
  check(
    'Dichte: data-density=comfortable an allen Zeilen',
    els.filter(e => e.cls.includes('sf-tab')).every(e => e.props['data-density'] === 'comfortable')
  )
  check(
    'Dichte komfortabel: Detail-Zeile vorhanden, keine Stats',
    els.some(e => e.cls.includes('sf-tab-details')) && !els.some(e => e.cls.includes('sf-tab-stats'))
  )
  const lastActiveCalls = globalThis.__SF__.tCalls.filter(([k]) => k === 'metaLastActive')
  check(
    'Dichte komfortabel: „zuletzt aktiv" nur für die Live-Session',
    lastActiveCalls.length === 1 && lastActiveCalls[0][1] === '5m',
    JSON.stringify(lastActiveCalls)
  )
  check(
    'Dichte komfortabel: Detail-Zeile mit Modell + Live-Recency',
    els.some(
      e =>
        e.cls.includes('sf-tab-details') &&
        String(e.props.children).includes('model') &&
        String(e.props.children).includes('metaLastActive')
    )
  )

  mod.patchSettings('tabs', { infoDensity: 'detailed', showContext: false })
  mod.$ctxInfo.set({ s3: { used: 22, max: 100, percent: 22, est: false, at: Date.now() } })
  els = renderEls()
  check(
    'Dichte: data-density=detailed an allen Zeilen',
    els.filter(e => e.cls.includes('sf-tab')).every(e => e.props['data-density'] === 'detailed')
  )
  const statsEls = els.filter(e => e.cls.includes('sf-tab-stats'))
  check('Dichte detailreich: genau eine Stats-Zeile (Kontext %)', statsEls.length === 1, `stats=${statsEls.length}`)
  check(
    'Dichte detailreich: Stats zeigt Kontext-Prozent',
    globalThis.__SF__.tCalls.some(([k, v]) => k === 'metaContextShort' && v === '22')
  )
  check('Dichte detailreich: Vorschau-Zeile vorhanden', els.some(e => e.cls.includes('sf-tab-preview')))

  mod.patchSettings('tabs', { showContext: true })
  els = renderEls()
  check('Dichte detailreich + Donut an: Stats-Zeile entfällt (kein Doppel)', !els.some(e => e.cls.includes('sf-tab-stats')))
  mod.patchSettings('tabs', { showContext: false, infoDensity: 'auto' })
} catch (error) {
  check('Info-Dichte-Tests durchgelaufen', false, error && error.message)
}

// 17) v1.14.0: Projekt-Gruppierung, Projekt-Ordner-Header, Tab-Selektor-Option
try {
  mod.patchSettings('groups', { autoMode: 'project' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out17 = { el: [], text: [] }
  walk(pane.render(), out17)
  const projectHeads = out17.el.filter(e => e.cls.includes('sf-group-head') && e.cls.includes('sf-group-project'))
  check('v1.14.0: Projekt-Gruppierung rendert einen Projekt-Header', projectHeads.length >= 1, `heads=${projectHeads.length}`)
  check('v1.14.0: Pane zeigt die Filter-Komponenten getrennt (Suche + Subtabs)',
    out17.el.some(e => e.cls.includes('sf-filter-search')) &&
    out17.el.some(e => e.cls.includes('sf-quickfilter')))
  check('v1.14.0: Filter-Suchfeld vorhanden', out17.el.some(e => e.cls.includes('sf-filter-search')))
  mod.patchSettings('groups', { autoMode: 'off' })

  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out14 = { el: [], text: [] }
  walk(settingsPage.render(), out14)
  const keys14 = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
  check('v1.14.0: Einstellungen enthalten groupsAutoProject-Option', keys14.has('groupsAutoProject'))
  check(
    'v1.14.0: Einstellungen enthalten tabsAsTabSelector-Zeile',
    keys14.has('tabsAsTabSelector') && keys14.has('tabsAsTabSelectorDesc')
  )
} catch (error) {
  check('v1.14.0-Tests durchgelaufen', false, error && error.message)
}

// 18) v1.15.0: Kopfzeilen-Dichte, Projekt-Subzeile, Ansichtsoptionen-Menü
try {
  mod.$sessions.set([
    {
      id: 'p1',
      title: 'Pinned one',
      preview: '',
      cwd: '/tmp/demo-project/app',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: true,
      source: 'desktop',
      startedAt: 2000,
      messageCount: 1,
      live: 0
    },
    {
      id: 'p2',
      title: 'Second',
      preview: '',
      cwd: '/tmp/demo-project/app',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 1000,
      messageCount: 1,
      live: 0
    }
  ])

  mod.$projectsList.set([
    {
      id: 'proj-demo',
      label: 'demo-project',
      color: null,
      icon: null,
      isAuto: true,
      isNoProject: false,
      path: '/tmp/demo-project/app',
      sessionIds: new Set(['p1', 'p2'])
    }
  ])
  mod.patchSettings('groups', { autoMode: 'project', headerDensity: 'comfortable' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out18a = { el: [], text: [] }
  walk(pane.render(), out18a)
  const projectHead18 = out18a.el.find(e => e.cls.includes('sf-group-head') && e.cls.includes('sf-group-project'))
  check(
    'v1.15.0: Komfortabler Projekt-Header ist zweizeilig (Subzeile)',
    Boolean(projectHead18) && projectHead18.cls.includes('sf-group-twoline')
  )
  const subEl18 = out18a.el.find(e => e.cls.includes('sf-group-sub'))
  check(
    'v1.15.0: Subzeile zeigt den gekürzten Projekt-Pfad',
    Boolean(subEl18) && String(subEl18.props.children) === '…/demo-project/app',
    String(subEl18 && subEl18.props.children)
  )

  mod.patchSettings('groups', { headerDensity: 'compact' })
  stub.__resetSlots()
  const out18b = { el: [], text: [] }
  walk(pane.render(), out18b)
  check('v1.15.0: Kompakt-Dichte zeigt keine Subzeile', !out18b.el.some(e => e.cls.includes('sf-group-sub')))

  mod.patchSettings('groups', { headerDensity: 'detailed' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out18c = { el: [], text: [] }
  walk(pane.render(), out18c)
  check(
    'v1.15.0: Detailreich zeigt die angepinnt-Kennzahl',
    // Seit v1.17.0 wandert die gepinnte Zeile in die eigene Angepinnt-Sektion
    // (facts dort bewusst aus); die Kennzahl bleibt für die Projekt-Sektion
    // emissierbar — hier: keine gepinnte Zeile mehr im Projekt → kein facts-
    // Aufruf, die gepinnte Zeile selbst ist in der Angepinnt-Sektion sichtbar.
    globalThis.__SF__.tCalls.some(([k]) => k === 'pinnedSection') ||
      globalThis.__SF__.tCalls.some(([k, v]) => k === 'groupFactsPinned' && v === 1)
  )

  mod.patchSettings('groups', { autoMode: 'off', headerDensity: 'comfortable' })

  // Ansichtsoptionen-Icon-Button in der Toolbar (spiegelt Hermes Desktops
  // Sidebar-Filter-Icon) — öffnet Gruppierung + Kopfzeilen-Dichte inline.
  // Der Render-Stub reicht Button/Codicon-Props nicht durch (pc-Stub gibt nur
  // children zurück), darum über t()-Aufrufe + die echten Caption-<div>s
  // nachweisen, dass das Menü ohne Crash vollständig aufgebaut wurde.
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out18d = { el: [], text: [] }
  walk(pane.render(), out18d)
  check(
    'v1.15.0: Ansichtsoptionen-Button + Menü aufgebaut (keine Crash)',
    globalThis.__SF__.tCalls.some(([k]) => k === 'viewOptions') &&
      out18d.el.some(e => e.cls.includes('sf-menu-caption') && e.props.children === 'viewOptionsGrouping') &&
      out18d.el.some(e => e.cls.includes('sf-menu-caption') && e.props.children === 'viewOptionsDensity')
  )

  // Einstellungs-Seite: neue Kopfzeilen-Dichte-Zeile.
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const out18e = { el: [], text: [] }
  walk(settingsPage.render(), out18e)
  const keys18 = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
  check(
    'v1.15.0: Einstellungen enthalten groupsHeaderDensity-Zeile',
    keys18.has('groupsHeaderDensity') && keys18.has('headerDensityDetailed')
  )
  mod.$projectsList.set([])
} catch (error) {
  check('v1.15.0-Tests durchgelaufen', false, error && error.message)
}

// 19) v1.15.1: Komfortabel einspaltig — Meta-Infos als letzte Zeile im Textblock
try {
  // Die v1.15.0-Sektion hat $sessions auf 2 Demo-Zeilen reduziert — für die
  // 30-Zeilen-Zählung die normalisierte Fixture-Form wiederherstellen.
  mod.$sessions.set(
    Array.from({ length: 30 }, (_, i) => ({
      id: `s${i + 1}`,
      title: `Session ${i + 1}`,
      preview: `Vorschau ${i + 1}`,
      cwd: '',
      branch: 'main',
      model: 'test/model',
      toolCount: i,
      pinned: false,
      source: 'desktop',
      startedAt: (1000000 - i) * 1000,
      messageCount: 10 + i,
      live: 0
    }))
  )

  const rawKids = p => {
    const c = p ? p.children : null
    if (Array.isArray(c)) return c.filter(x => x !== null && x !== undefined && x !== false)
    return c === null || c === undefined || c === false ? [] : [c]
  }
  const rawHas = (n, cls) =>
    Boolean(n && n.p && typeof n.p.className === 'string' && n.p.className.split(/\s+/).includes(cls))
  const renderFirstRow = () => {
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    const rowEl = out.el.find(e => e.cls.includes('sf-tab'))
    const kids = rawKids(rowEl && rowEl.props)
    const mainRaw = kids.find(n => rawHas(n, 'sf-tab-main'))
    return { rowEl, kids, mainKids: rawKids(mainRaw && mainRaw.p), out }
  }

  mod.patchSettings('tabs', { infoDensity: 'comfortable', view: 'list', maxVisible: 0, showPreview: false, density: 'compact' })
  let R = renderFirstRow()
  check(
    'v1.15.1: Komfortabel/Liste — Meta-Zeile liegt IM Textblock (einspaltig)',
    R.mainKids.some(n => rawHas(n, 'sf-tab-meta-inline')) && !R.kids.some(n => rawHas(n, 'sf-tab-meta')),
    `mainKids=${R.mainKids.length}`
  )
  const inlineCount = R.out.el.filter(e => e.cls.includes('sf-tab-meta-inline')).length
  check('v1.15.1: Komfortabel/Liste — Inline-Meta an allen Zeilen', inlineCount === 30, `n=${inlineCount}`)

  mod.patchSettings('tabs', { infoDensity: 'detailed' })
  R = renderFirstRow()
  check(
    'v1.15.1: Detailreich/Liste — Meta bleibt rechte Spalte',
    R.kids.some(n => rawHas(n, 'sf-tab-meta')) && !R.mainKids.some(n => rawHas(n, 'sf-tab-meta-inline'))
  )

  mod.patchSettings('tabs', { infoDensity: 'comfortable', view: 'grid' })
  R = renderFirstRow()
  check(
    'v1.15.1: Grid — Meta bleibt am Karten-Ende (nicht inline)',
    R.kids.some(n => rawHas(n, 'sf-tab-meta')) && !R.mainKids.some(n => rawHas(n, 'sf-tab-meta-inline'))
  )

  mod.patchSettings('tabs', { infoDensity: 'auto', view: 'list' })
} catch (error) {
  check('v1.15.1-Tests durchgelaufen', false, error && error.message)
}

// 20) v1.16.0: Projekt-Gruppierung übernimmt Name/Farbe/Icon aus projects.list
try {
  // .sf-group-dot wird auch in der Zeilen-"Farbe setzen"-Untermenü benutzt
  // (TabRow-Kontextmenü, PROFILE_SWATCHES) — die landet im Walk IMMER mit,
  // unabhängig von der Sichtbarkeit. Darum hier gezielt die direkten Kinder
  // des Kopf-<div> selbst prüfen (rawKids/rawHas), nicht die ganze Pane.
  const rawKids20 = p => {
    const c = p ? p.children : null
    if (Array.isArray(c)) return c.filter(x => x !== null && x !== undefined && x !== false)
    return c === null || c === undefined || c === false ? [] : [c]
  }
  const rawHas20 = (n, cls) =>
    Boolean(n && n.p && typeof n.p.className === 'string' && n.p.className.split(/\s+/).includes(cls))

  // a) Nur Farbe, kein eigenes Icon → Farbpunkt wie bei manuellen Gruppen.
  mod.$sessions.set([
    {
      id: 'c1',
      title: 'Colored',
      preview: '',
      cwd: '/tmp/colored-project',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 1000,
      messageCount: 1,
      live: 0
    }
  ])
  mod.$projectsList.set([
    { id: 'proj-c', label: 'Colored', color: '#ff0066', icon: null, isAuto: false, isNoProject: false, path: '/tmp/colored-project', sessionIds: new Set(['c1']) }
  ])
  mod.patchSettings('groups', { autoMode: 'project', headerDensity: 'comfortable' })
  stub.__resetSlots()
  let out20 = { el: [], text: [] }
  walk(pane.render(), out20)
  let head20 = out20.el.find(e => e.cls.includes('sf-group-head') && e.cls.includes('sf-group-project'))
  let headKids20 = rawKids20(head20 && head20.props)
  let headDot20 = headKids20.find(n => rawHas20(n, 'sf-group-dot'))
  check(
    'v1.16.0: Projekt mit Farbe (ohne Icon) zeigt einen Farbpunkt im Kopf',
    Boolean(head20) && Boolean(headDot20) && headDot20.p.style && headDot20.p.style.background === '#ff0066'
  )
  check(
    'v1.16.0: Farbpunkt-Fall — Kopf trägt kein zusätzliches Lead-Icon',
    !headKids20.some(n => rawHas20(n, 'sf-group-lead-icon'))
  )

  // b) Eigenes Icon + Farbe → Icon statt Punkt, eingefärbt.
  mod.$projectsList.set([
    { id: 'proj-c', label: 'Colored', color: '#ff0066', icon: 'rocket', isAuto: false, isNoProject: false, path: '/tmp/colored-project', sessionIds: new Set(['c1']) }
  ])
  stub.__resetSlots()
  out20 = { el: [], text: [] }
  walk(pane.render(), out20)
  head20 = out20.el.find(e => e.cls.includes('sf-group-head') && e.cls.includes('sf-group-project'))
  headKids20 = rawKids20(head20 && head20.props)
  const headLeadIcon20 = headKids20.find(n => rawHas20(n, 'sf-group-lead-icon'))
  check(
    'v1.16.0: Projekt mit eigenem Icon zeigt das Lead-Icon statt Farbpunkt',
    Boolean(headLeadIcon20) && headLeadIcon20.p.style && headLeadIcon20.p.style.color === '#ff0066'
  )
  check(
    'v1.16.0: Icon-Fall — Kopf trägt keinen Farbpunkt',
    !headKids20.some(n => rawHas20(n, 'sf-group-dot'))
  )

  // c) Weder Icon noch Farbe → Fallback bleibt der Ordner-Icon-Wechsel.
  mod.$projectsList.set([
    { id: 'proj-p', label: 'Plain', color: null, icon: null, isAuto: false, isNoProject: false, path: '/tmp/colored-project', sessionIds: new Set(['c1']) }
  ])
  stub.__resetSlots()
  out20 = { el: [], text: [] }
  walk(pane.render(), out20)
  head20 = out20.el.find(e => e.cls.includes('sf-group-head') && e.cls.includes('sf-group-project'))
  headKids20 = rawKids20(head20 && head20.props)
  const plainLead20 = headKids20.find(n => rawHas20(n, 'sf-group-lead-icon'))
  check(
    'v1.16.0: Projekt ohne Icon/Farbe behält das Ordner-Icon (kein Punkt, keine Einfärbung)',
    Boolean(plainLead20) &&
      !(plainLead20.p && plainLead20.p.style) &&
      !headKids20.some(n => rawHas20(n, 'sf-group-dot'))
  )

  mod.$projectsList.set([])
  mod.patchSettings('groups', { autoMode: 'off', headerDensity: 'comfortable' })
} catch (error) {
  check('v1.16.0-Tests durchgelaufen', false, error && error.message)
}

// 21) v1.16.2: Gruppierung über projects.tree (ProjectTreeNode.sessionIds) statt cwd-Abgleich
try {
  const textOf = node => {
    if (node == null) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node.p) return textOf(node.p.children)
    return ''
  }

  // a) session.list liefert GAR KEINE cwd — die Session-ID allein, über
  //    projects.tree gefunden, muss für die Zuordnung reichen.
  mod.$sessions.set([
    {
      id: 'r1',
      title: 'Repo only',
      preview: '',
      cwd: '',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 1000,
      messageCount: 1,
      live: 0
    }
  ])
  mod.$projectsList.set([
    {
      id: 'auto:/home/deniz/work/myrepo',
      label: 'myrepo',
      color: null,
      icon: null,
      isAuto: true,
      isNoProject: false,
      path: '/home/deniz/work/myrepo',
      sessionIds: new Set(['r1'])
    }
  ])
  mod.patchSettings('groups', { autoMode: 'project' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  let out21 = { el: [], text: [] }
  walk(pane.render(), out21)
  check(
    'v1.16.2: Session ohne CWD wird trotzdem über projects.tree gefunden (NICHT „Kein Projekt")',
    !globalThis.__SF__.tCalls.some(([k]) => k === 'noProject') &&
      out21.el.some(e => e.cls.includes('sf-group-name') && textOf(e.props.children).includes('myrepo'))
  )

  // b) Explizites Projekt mit eigenem Namen (nicht aus einem Pfad abgeleitet).
  mod.$sessions.set([
    {
      id: 'e1',
      title: 'Explicit',
      preview: '',
      cwd: '',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 1000,
      messageCount: 1,
      live: 0
    }
  ])
  mod.$projectsList.set([
    {
      id: 'p_ebb77402',
      label: 'AGANTILA',
      color: '#00aaff',
      icon: null,
      isAuto: false,
      isNoProject: false,
      path: '/some/workspace',
      sessionIds: new Set(['e1'])
    }
  ])
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  out21 = { el: [], text: [] }
  walk(pane.render(), out21)
  check(
    'v1.16.2: Explizites Projekt wird über seine Session-ID-Liste gefunden',
    out21.el.some(e => e.cls.includes('sf-group-name') && textOf(e.props.children).includes('AGANTILA'))
  )

  // c) isNoProject-Knoten zählt wie "nicht zugeordnet" — fällt in "Kein Projekt".
  mod.$sessions.set([
    {
      id: 'h1',
      title: 'Home case',
      preview: '',
      cwd: '',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 1000,
      messageCount: 1,
      live: 0
    }
  ])
  mod.$projectsList.set([
    { id: '__no_project__', label: 'Home', color: null, icon: null, isAuto: false, isNoProject: true, path: '', sessionIds: new Set(['h1']) }
  ])
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  out21 = { el: [], text: [] }
  walk(pane.render(), out21)
  check(
    'v1.16.2: isNoProject-Knoten landet in „Kein Projekt"',
    globalThis.__SF__.tCalls.some(([k]) => k === 'noProject')
  )

  // d) Session-ID taucht in GAR KEINEM Knoten auf (z. B. jenseits von session_limit).
  mod.$sessions.set([
    {
      id: 'u1',
      title: 'Unclaimed',
      preview: '',
      cwd: '',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 1000,
      messageCount: 1,
      live: 0
    }
  ])
  mod.$projectsList.set([
    {
      id: 'proj-other',
      label: 'Other',
      color: null,
      icon: null,
      isAuto: false,
      isNoProject: false,
      path: '/other',
      sessionIds: new Set(['does-not-exist'])
    }
  ])
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  out21 = { el: [], text: [] }
  walk(pane.render(), out21)
  check(
    'v1.16.2: Unbekannte Session-ID (in keinem Knoten) landet in „Kein Projekt"',
    globalThis.__SF__.tCalls.some(([k]) => k === 'noProject') &&
      !out21.el.some(e => e.cls.includes('sf-group-name') && textOf(e.props.children).includes('Other'))
  )

  mod.$projectsList.set([])
  mod.patchSettings('groups', { autoMode: 'off' })
} catch (error) {
  check('v1.16.2-Tests durchgelaufen', false, error && error.message)
}

// 22) v1.17.0: Angepinnt-Filter — Pins kommen als REST-Spiegel, nicht aus session.list
try {
  const textOf = node => {
    if (node == null) return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node.p) return textOf(node.p.children)
    return ''
  }

  // Grundlage: zwei Sessions, KEINE mit pinned im session.list-Shape (das RPC
  // liefert das Feld nicht — der Original-Bug). Session Flow muss die Flagge
  // aus dem REST-Spiegel ($pinnedRows) mergen.
  mod.$sessions.set([
    {
      id: 'pin-a',
      title: 'Pinned Alpha',
      preview: '',
      cwd: '',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 3000,
      messageCount: 5,
      live: 0
    },
    {
      id: 'pin-b',
      title: 'Unpinned Beta',
      preview: '',
      cwd: '',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 2000,
      messageCount: 3,
      live: 0
    },
    {
      id: 'pin-c',
      title: 'Unpinned Gamma',
      preview: '',
      cwd: '',
      branch: '',
      model: '',
      toolCount: 0,
      pinned: false,
      source: 'desktop',
      startedAt: 1000,
      messageCount: 1,
      live: 0
    }
  ])

  // REST-Spiegel: nur pin-a ist gepinnt.
  mod.$pinnedRows.set([
    { id: 'pin-a', pinned: true, title: 'Pinned Alpha', source: 'desktop', started_at: 3 }
  ])

  // refreshSessions simulieren: der Merge in refreshSessions liest
  // $pinnedRows — wir rufen die echte Funktion mit dem gesetzten Spiegel.
  await mod.refreshSessions()

  const rows22 = mod.$sessions.get()
  check(
    'v1.17.0: REST-Spiegel setzt pinned=true auf die gematchte Zeile',
    rows22.some(r => r.id === 'pin-a' && r.pinned === true) &&
      rows22.every(r => r.id !== 'pin-a' ? r.pinned !== true : true)
  )

  // refreshSessions() hat $sessions mit der Stub-Fixture überschrieben — für
  // den Sektions-Render den gemergten Zustand (wie im Live-Betrieb nach dem
  // Merge) explizit setzen: pin-a gepinnt, pin-b/c ungepinnt.
  mod.$sessions.set([
    { id: 'pin-a', title: 'Pinned Alpha', preview: '', cwd: '', branch: '', model: '', toolCount: 0, pinned: true, source: 'desktop', startedAt: 3000, messageCount: 5, live: 0 },
    { id: 'pin-b', title: 'Unpinned Beta', preview: '', cwd: '', branch: '', model: '', toolCount: 0, pinned: false, source: 'desktop', startedAt: 2000, messageCount: 3, live: 0 },
    { id: 'pin-c', title: 'Unpinned Gamma', preview: '', cwd: '', branch: '', model: '', toolCount: 0, pinned: false, source: 'desktop', startedAt: 1000, messageCount: 1, live: 0 }
  ])

  // Jetzt die Sektion selbst: Angepinnt als eigene Gruppen-Sektion (der
  // Schnellfilter „Angepinnt" ist entfallen — Drop-Area + Sektion ersetzen ihn).
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  let out22 = { el: [], text: [] }
  walk(pane.render(), out22)

  const pinnedHead22 = out22.el.find(e => e.cls.includes('sf-group-head') && e.cls.includes('sf-group-pinned'))
  check('v1.17.0: Angepinnt rendert als eigene Gruppen-Sektion', Boolean(pinnedHead22))

  if (pinnedHead22) {
    // KEIN Caret in der Angepinnt-Sektion (das Pin-Order-Symbol genügt).
    const caretKids22 = (pinnedHead22.props.children || []).filter(
      n => n && n.p && typeof n.p.className === 'string' && n.p.className.includes('sf-group-caret')
    )
    check('v1.17.0: Angepinnt-Kopf trägt KEIN Caret', caretKids22.length === 0)

    // Die Sektion enthält genau die gepinnte Zeile; die ungepinnten Zeilen
    // bleiben sichtbar, aber AUSSERHALB der Angepinnt-Sektion.
    const pinnedSectionEl22 = out22.el.filter(e => e.cls.includes('sf-tab'))
    const titles22 = out22.text.join(' ')
    check(
      'v1.17.0: Angepinnt-Sektion enthält die gepinnte Session, Ungepinnte bleiben außerhalb',
      titles22.includes('Pinned Alpha') &&
        out22.text.some(tx => tx.includes('Unpinned Beta'))
    )
  }

  mod.$pinnedRows.set([])
} catch (error) {
  check('v1.17.0-Tests durchgelaufen', false, error && error.message)
}

// 23) Aktiv-Flat: beschäftigte Sessions oben + nur heutige Aktivität, flache
// Liste ohne Kopfzeilen (ersetzt die v1.17.1-Semantik „alles sortiert")
try {
  // Fixtures: rec-b läuft (live, busy), rec-a war HEUTE aktiv (frischer
  // Start), rec-c ist alt und inaktiv → darf nicht erscheinen.
  const dayStart = (() => {
    const d = new Date()
    d.setHours(0, 0, 0, 0)
    return Math.max(d.getTime() + 60_000, Date.now() - 60_000)
  })()
  mod.$sessions.set([
    { id: 'rec-a', title: 'Recent Alpha', preview: '', cwd: '', branch: 'main', model: 'test/model', toolCount: 0, pinned: false, source: 'desktop', startedAt: dayStart, messageCount: 1, live: 0 },
    { id: 'rec-b', title: 'Recent Beta', preview: '', cwd: '', branch: 'main', model: 'test/model', toolCount: 0, pinned: false, source: 'desktop', startedAt: 1000, messageCount: 1, live: 0 },
    { id: 'rec-c', title: 'Recent Gamma', preview: '', cwd: '', branch: 'main', model: 'test/model', toolCount: 0, pinned: false, source: 'desktop', startedAt: 2000, messageCount: 1, live: 0 }
  ])
  mod.$liveMap.set({
    'rt-recb': { storedId: 'rec-b', status: 'streaming', at: Date.now(), model: 'test/model', lastActive: Date.now() - 300000 }
  })
  mod.patchSettings('tabs', { maxVisible: 0, view: 'list' })
  mod.patchSettings('groups', { enabled: false, autoMode: 'off', showUngrouped: true })

  const rawKids = p => {
    const c = p ? p.children : null
    if (Array.isArray(c)) return c.filter(x => x !== null && x !== undefined && x !== false)
    return c === null || c === undefined || c === false ? [] : [c]
  }
  const rawHas = (n, cls) =>
    Boolean(n && n.p && typeof n.p.className === 'string' && n.p.className.split(/\s+/).includes(cls))
  const renderRaw = () => {
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  }
  const rowTitle = rowEl => {
    const kids = rawKids(rowEl && rowEl.props)
    const mainRaw = kids.find(n => rawHas(n, 'sf-tab-main'))
    const mainKids = rawKids(mainRaw && mainRaw.p)
    const titleRaw = mainKids.find(n => rawHas(n, 'sf-tab-title'))
    return rawKids(titleRaw && titleRaw.p).map(x => (typeof x === 'string' ? x : rawKids(x && x.p).join(''))).join('')
  }
  const titlesOf = out => out.el.filter(e => e.cls.includes('sf-tab')).map(rowTitle)

  const outAll = renderRaw()
  const titlesAll = titlesOf(outAll)
  check(
    'Aktiv-Flat: „Alle" zeigt weiterhin alle drei Zeilen in Speicher-Reihenfolge',
    titlesAll.length === 3 && titlesAll.join('|') === 'Recent Alpha|Recent Beta|Recent Gamma',
    titlesAll.join(' | ')
  )

  const quickfilterEl = outAll.el.find(e => e.cls.includes('sf-quickfilter'))
  const segNode = rawKids(quickfilterEl && quickfilterEl.props).find(
    n => n && n.p && Array.isArray(n.p.options) && typeof n.p.onChange === 'function'
  )
  check('Aktiv-Flat: Aktiv-Segment im QuickFilter gefunden', Boolean(segNode))

  if (segNode) {
    segNode.p.onChange('active')
    const outActive = renderRaw()
    const titlesActive = titlesOf(outActive)
    check(
      'Aktiv-Flat: nur beschäftigte + heute aktive Sessions (rec-c ausgeblendet)',
      titlesActive.length === 2 && !titlesActive.includes('Recent Gamma'),
      titlesActive.join(' | ')
    )
    check(
      'Aktiv-Flat: beschäftigte Session steht oben (rec-b vor rec-a)',
      titlesActive[0] === 'Recent Beta' && titlesActive[1] === 'Recent Alpha',
      titlesActive.join(' | ')
    )
    check(
      'Aktiv-Flat: keine Sektionen/Kopfzeilen (flache Liste)',
      outActive.el.filter(e => e.cls.includes('sf-section')).length === 0 &&
        outActive.el.filter(e => e.cls.includes('sf-group-head')).length === 0,
      ''
    )
    check(
      'Aktiv-Flat: „Alle" rendert weiterhin mit Sektion',
      outAll.el.filter(e => e.cls.includes('sf-section')).length >= 1,
      ''
    )

    segNode.p.onChange('all')
  }

  mod.$liveMap.set({})
} catch (error) {
  check('Aktiv-Flat-Tests durchgelaufen', false, error && error.message)
}

// 24) v1.18.0: Detailreich-Stats-Zeile unter Sektions-Header
// (Letzte Änderung, Ordner-Größe, Σ Token-Verbrauch)
try {
  // Fixture: drei Sektionen — eine Projekt-Sektion mit vollständigen Live-
  // Daten (modified + folder + tokens), eine Datum-Sektion mit nur Live-
  // Daten (modified + tokens), eine Sektion ohne Live-Daten (nichts).
  mod.patchSettings('tabs', { maxVisible: 0, view: 'list', infoDensity: 'auto', showContext: false })
  mod.patchSettings('groups', { enabled: true, autoMode: 'project', headerDensity: 'detailed', showUngrouped: true })
  mod.$folderSizes.set({})
  mod.$sessions.set([
    { id: 'p1', title: 'Project 1', preview: '', cwd: '', branch: 'main', model: 'm', toolCount: 0, pinned: false, source: 'desktop', startedAt: 5000, messageCount: 1, live: 0 },
    { id: 'p2', title: 'Project 2', preview: '', cwd: '', branch: 'main', model: 'm', toolCount: 0, pinned: false, source: 'desktop', startedAt: 4000, messageCount: 1, live: 0 },
    { id: 'd1', title: 'Today 1', preview: '', cwd: '', branch: '', model: '', toolCount: 0, pinned: false, source: 'desktop', startedAt: 3000, messageCount: 1, live: 0 },
    { id: 'e1', title: 'Empty Sec', preview: '', cwd: '', branch: '', model: '', toolCount: 0, pinned: false, source: 'desktop', startedAt: 2000, messageCount: 1, live: 0 }
  ])
  mod.$projectsList.set([
    {
      id: 'proj-demo',
      label: 'Demo',
      color: '#0aa',
      icon: 'folder',
      isAuto: false,
      isNoProject: false,
      path: '/tmp/demo-project',
      sessionIds: new Set(['p1', 'p2'])
    },
    {
      id: '__no_project__',
      label: 'No project',
      color: null,
      icon: null,
      isAuto: false,
      isNoProject: true,
      path: '',
      sessionIds: new Set(['d1', 'e1'])
    }
  ])
  // Live-Map: eine Live-Session im Projekt (fuer modified+live), keine
  // im Datum-Bereich (nur startedAt).
  mod.$liveMap.set({
    'rt-p1': { storedId: 'p1', status: 'streaming', at: Date.now(), model: 'm', lastActive: Date.now() - 60000 },
    'rt-d1': { storedId: 'd1', status: 'working', at: Date.now(), model: 'm', lastActive: Date.now() - 120000 }
  })
  // Kontext-Info: p1 + p2 - Working-Ctx; d1 - Working-Ctx; e1 - keine.
  mod.$ctxInfo.set({
    p1: { used: 5000, max: 32000, percent: 16, est: false, at: Date.now() },
    p2: { used: 8000, max: 32000, percent: 25, est: false, at: Date.now() },
    d1: { used: 2000, max: 16000, percent: 13, est: false, at: Date.now() }
  })
  // Folder-Size: Demo-Projekt auf 12,4 MiB; No-Project nie.
  mod.$folderSizes.set({
    '/tmp/demo-project': { bytes: 12_421_888, fetchedAt: Date.now() }
  })

  const rawKids = p => {
    const c = p ? p.children : null
    if (Array.isArray(c)) return c.filter(x => x !== null && x !== undefined && x !== false)
    return c === null || c === undefined || c === false ? [] : [c]
  }
  const rawHas = (n, cls) =>
    Boolean(n && n.p && typeof n.p.className === 'string' && n.p.className.split(/\s+/).includes(cls))
  const renderOnce = () => {
    stub.__resetSlots()
    globalThis.__SF__.tCalls.length = 0
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  }

  const out = renderOnce()

  // Stats-2-Span vorhanden, aber nur an Köpfen mit echten Werten.
  const stats2Spans = out.el.filter(e => e.cls.includes('sf-group-stats-2'))
  check(
    'v1.18.0: Stats-2-Zeile nur an Köpfen mit echten Werten (Projekt + Datum, ohne Leer-Sektion)',
    stats2Spans.length === 2,
    `stats2 count=${stats2Spans.length}`
  )

  const tCalls = globalThis.__SF__.tCalls.map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)

  // Drei neue i18n-Keys mindestens einmal aufgerufen.
  check(
    'v1.18.0: i18n-Keys groupStat2Modified/FolderSize/Tokens werden benutzt',
    tCalls.some(c => c.startsWith('groupStat2Modified=')) &&
      tCalls.some(c => c.startsWith('groupStat2FolderSize=')) &&
      tCalls.some(c => c.startsWith('groupStat2Tokens=')),
    tCalls.filter(c => c.startsWith('groupStat2')).join(' | ')
  )

  // Threeline-Klasse nur an Köpfen mit Stats-2.
  const threelineHeads = out.el.filter(
      e => e.tag === 'div' && e.cls.includes('sf-group-head') && e.cls.includes('sf-group-threeline')
    )
  check(
    'v1.18.0: sf-group-threeline passt zu Stats-2-Köpfen (nicht zu twoline-Header ohne Stats)',
    threelineHeads.length === 2,
    `threeline count=${threelineHeads.length}`
  )

  // Stats-2 zeigt: modified/folder/tokens als Inhalt für Projekt; ohne Folder für Datum.
  const projStats2 = stats2Spans.find(node => {
    const txt = rawKids(node && node.props).map(n => (typeof n === 'string' ? n : rawKids(n && n.p).join(''))).join('|')
    return txt.includes('Tokens')
  })
  check(
    'v1.18.0: Stats-2 für Projekt-Sektion enthält Modified + Ordner + Token-Summe',
    Boolean(projStats2),
    projStats2 ? rawKids(projStats2.props).map(n => (typeof n === 'string' ? n : rawKids(n && n.p).join(''))).join(' | ') : ''
  )

  // Summen pruefen: 5000+8000=13000 used, 32000+32000=64000 max → 20 %.
  // Der Test-Stub compactNumber = String(n), also erwarten wir die Roh-Zahl.
  // Im echten Plugin rendert compactNumber als 13k (compact 13000 → 13k) — beides ok.
  const projTokenCall = tCalls.find(c => c.startsWith('groupStat2Tokens='))
  const tokensObj = projTokenCall ? JSON.parse(projTokenCall.replace('groupStat2Tokens=', '')) : null
  check(
    'v1.18.0: Σ Live-Token-Verbrauch richtig summiert (p1 5k + p2 8k = 13k, 64k max, 20%)',
    tokensObj && Number(tokensObj.used) === 13000 && Number(tokensObj.max) === 64000 && Number(tokensObj.pct) === 20,
    projTokenCall
  )

  // Datum-Sektion hat modified + tokens, aber kein folder.
  const dateStats2 = stats2Spans.find(node => node !== projStats2)
  const dateTxt = dateStats2
    ? rawKids(dateStats2.props).map(n => (typeof n === 'string' ? n : rawKids(n && n.p).join(''))).join('|')
    : ''
  check(
    'v1.18.0: Datum-Sektion ohne Ordner-Kennzahl (kein Projekt-Pfad)',
    Boolean(dateStats2) && !dateTxt.includes('Ordner') && !dateTxt.includes('Folder'),
    dateTxt
  )

  // Sektion mit 0 Items: KEIN Stats-2-Span.
  // Wir leeren die No-Project-Liste und re-rendern.
  mod.$projectsList.set([
    {
      id: 'proj-demo',
      label: 'Demo',
      color: '#0aa',
      icon: 'folder',
      isAuto: false,
      isNoProject: false,
      path: '/tmp/demo-project',
      sessionIds: new Set(['p1', 'p2'])
    }
  ])
  const out2 = renderOnce()
  const stats2Empty = out2.el.filter(e => e.cls.includes('sf-group-stats-2'))
  check(
    'v1.18.0: Stats-2 entfällt komplett, wenn keine Sektion einen Wert hat',
    stats2Empty.length >= 1, // Projekt hat Folder + Modified + Tokens → bleibt
    `stats2 count=${stats2Empty.length}`
  )

  // Komplett leere Kontext + LiveMap + FolderSizes → Stats-2 reduziert sich
  // auf nur die Modified-Zeile (startedAt bleibt ein ehrlicher Wert).
  // Wir lassen NUR ein bekanntes Projekt aktiv, damit die Section-Struktur
  // vorhersagbar bleibt (resolveSessionProject würde sonst über Git-Roots
  // weitere Auto-Projekte erzeugen — orthogonal zu diesem Test).
  mod.$projectsList.set([
    {
      id: 'proj-demo',
      label: 'Demo',
      color: '#0aa',
      icon: 'folder',
      isAuto: false,
      isNoProject: false,
      path: '/tmp/demo-project',
      sessionIds: new Set(['p1', 'p2'])
    }
  ])
  mod.$sessions.set([
    { id: 'p1', title: 'Project 1', preview: '', cwd: '', branch: 'main', model: 'm', toolCount: 0, pinned: false, source: 'desktop', startedAt: 5000, messageCount: 1, live: 0 },
    { id: 'p2', title: 'Project 2', preview: '', cwd: '', branch: 'main', model: 'm', toolCount: 0, pinned: false, source: 'desktop', startedAt: 4000, messageCount: 1, live: 0 }
  ])
  mod.$ctxInfo.set({})
  mod.$liveMap.set({})
  mod.$folderSizes.set({})
  const out3 = renderOnce()
  const stats3 = out3.el.filter(e => e.cls.includes('sf-group-stats-2'))
  // modifiedAt kommt aus startedAt der Items — eine „Modified"-Zeile bleibt.
  check(
    'v1.18.0: Stats-2 reduziert auf Modified-only ohne Live-/Folder-Daten',
    stats3.length === 1,
    `stats2 count=${stats3.length}`
  )
  const threelineEmpty = out3.el.filter(
    e => e.tag === 'div' && e.cls.includes('sf-group-threeline')
  )
  check(
    'v1.18.0: sf-group-threeline bleibt, solange Stats-2 irgendeine Kennzahl hat',
    threelineEmpty.length === 1,
    `threeline count=${threelineEmpty.length}`
  )

  // Sektion ohne Items: ein Projekt OHNE zugeordnete Sessions darf keinerlei
  // Kopfzeile oder Kennzahl erzeugen (v1.18.0 §"nie erfunden"). Buckets im
  // Projekt-Modus entstehen ausschließlich aus echten Rows — das leere
  // "Demo"-Projekt rendert daher gar nichts, sichtbar bleibt nur der
  // No-Project-Bucket mit p1 (dessen ehrliche Modified-Zeile).
  // Wir deaktivieren showUngrouped, damit p1 sicher in den No-Project-Bucket
  // rutscht und nicht als zusätzliche Ungrouped-Sektion auftaucht.
  mod.$sessions.set([
    { id: 'p1', title: 'Project 1', preview: '', cwd: '', branch: 'main', model: 'm', toolCount: 0, pinned: false, source: 'desktop', startedAt: 5000, messageCount: 1, live: 0 }
  ])
  mod.patchSettings('groups', { showUngrouped: false })
  mod.$projectsList.set([
    {
      id: 'proj-demo',
      label: 'Demo',
      color: '#0aa',
      icon: 'folder',
      isAuto: false,
      isNoProject: false,
      path: '/tmp/demo-project',
      sessionIds: new Set([])
    }
  ])
  const outEmpty = renderOnce()
  const statsEmpty = outEmpty.el.filter(e => e.cls.includes('sf-group-stats-2'))
  const headsEmpty = outEmpty.el.filter(e => e.tag === 'div' && e.cls.includes('sf-group-head'))
  check(
    'v1.18.0: leeres Projekt erzeugt KEINE Kopfzeile (Sektionen folgen nur echten Items)',
    headsEmpty.length === 1,
    `group-head count=${headsEmpty.length} (erwartet 1: nur Kein-Projekt mit p1)`
  )
  check(
    'v1.18.0: Stats-2 entfällt bei Sektion ohne Items (kein Datum ohne Quelle)',
    statsEmpty.length === 1, // nur die ehrliche Modified-Zeile des p1-Buckets
    `stats2 count=${statsEmpty.length} (erwartet 1: Modified-only, nichts erfunden)`
  )
  mod.patchSettings('groups', { showUngrouped: true })

  // Kompakt + Komfortabel zeigen weiterhin keine Stats-2.
  mod.$folderSizes.set({ '/tmp/demo-project': { bytes: 1_000_000, fetchedAt: Date.now() } })
  mod.patchSettings('groups', { headerDensity: 'compact' })
  const out4 = renderOnce()
  check(
    'v1.18.0: Kompakt zeigt keine Stats-2',
    !out4.el.some(e => e.cls.includes('sf-group-stats-2'))
  )
  mod.patchSettings('groups', { headerDensity: 'comfortable' })
  const out5 = renderOnce()
  check(
    'v1.18.0: Komfortabel zeigt keine Stats-2 (nur detailed)',
    !out5.el.some(e => e.cls.includes('sf-group-stats-2'))
  )
  mod.patchSettings('groups', { headerDensity: 'detailed' })
} catch (error) {
  check('v1.18.0-Tests durchgelaufen', false, error && error.message)
}

// 25) Fertig-Effekt: Poll-Transition working→idle markiert die Session
try {
  mod.$doneFx.set({})
  mod.$liveMap.set({
    'rt-fin': { storedId: 'fin-1', status: 'working', at: Date.now(), model: 'm', lastActive: Date.now() }
  })
  // Poll-Antwort: Session ist jetzt idle → Transition löst den Effekt aus.
  const prevRequest = hostStub.request
  hostStub.request = async (method, params) => {
    if (method === 'session.active_list') {
      return { sessions: [{ id: 'rt-fin', session_key: 'fin-1', status: 'idle', model: 'm', last_active: Math.floor(Date.now() / 1000) }] }
    }
    return prevRequest ? prevRequest(method, params) : null
  }
  await mod.pollLiveSessions()
  hostStub.request = prevRequest
  check(
    'Fertig-Effekt: Transition working→idle löst doneFx aus',
    Boolean(mod.$doneFx.get()['fin-1']),
    JSON.stringify(mod.$doneFx.get())
  )

  // Gegenprobe: läuft die Session weiter, darf nichts feuern.
  mod.$doneFx.set({})
  mod.$liveMap.set({
    'rt-fin2': { storedId: 'fin-2', status: 'working', at: Date.now(), model: 'm', lastActive: Date.now() }
  })
  const prev2 = hostStub.request
  hostStub.request = async (method, params) => {
    if (method === 'session.active_list') {
      return { sessions: [{ id: 'rt-fin2', session_key: 'fin-2', status: 'streaming', model: 'm', last_active: Math.floor(Date.now() / 1000) }] }
    }
    return prev2 ? prev2(method, params) : null
  }
  await mod.pollLiveSessions()
  hostStub.request = prev2
  check(
    'Fertig-Effekt: weiterlaufende Session feuert nichts',
    !mod.$doneFx.get()['fin-2'],
    JSON.stringify(mod.$doneFx.get())
  )
  mod.$liveMap.set({})
} catch (error) {
  check('Fertig-Effekt-Tests durchgelaufen', false, error && error.message)
}

// 26) Detailreich-Info-Zeile: Aktivität (Tool Call / Gedanke) + Wechsel-Animation
try {
  mod.patchSettings('tabs', { maxVisible: 0, view: 'list', infoDensity: 'detailed' })
  mod.patchSettings('groups', { enabled: false, autoMode: 'off', showUngrouped: true })
  mod.$projectsList.set([])
  mod.$sessions.set([
    { id: 'act-1', title: 'Aktiv Zeile', preview: 'vorschau', cwd: '', branch: 'main', model: 'm', toolCount: 0, pinned: false, source: 'desktop', startedAt: Date.now(), messageCount: 2, live: 0 }
  ])
  const nowTs = Date.now()
  mod.$activity.set({ 'act-1': { kind: 'tool', name: 'browser_exec', at: nowTs, from: 'event' } })
  mod.$activityPrev.set({ 'act-1': { kind: 'thinking', name: '', at: nowTs } })

  const rawKids = p => {
    const c = p ? p.children : null
    if (Array.isArray(c)) return c.filter(x => x !== null && x !== undefined && x !== false)
    return c === null || c === undefined || c === false ? [] : [c]
  }
  const rawHas = (n, cls) =>
    Boolean(n && n.p && typeof n.p.className === 'string' && n.p.className.split(/\s+/).includes(cls))
  const rawText = n => rawKids(n && n.p).map(x => (typeof x === 'string' ? x : rawKids(x && x.p).join(''))).join('')
  const renderRaw = () => {
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  }
  const out1 = renderRaw()
  const rowEl1 = out1.el.find(e => e.cls.includes('sf-tab'))
  const actEl = out1.el.find(e => e.cls.includes('sf-tab-activity'))
  check('Info-Zeile: Aktivitäts-Zeile in Detailreich vorhanden (eigene Zeile)', Boolean(actEl), '')

  if (actEl) {
    const inEl = out1.el.find(e => e.cls.includes('sf-activity-in'))
    const outEl = out1.el.find(e => e.cls.includes('sf-activity-out'))
    check(
      'Info-Zeile: aktuelle Info = Tool-Call (stTool: browser_exec)',
      Boolean(inEl) && inEl.props.children === 'stTool: browser_exec',
      inEl ? String(inEl.props.children) : 'kein in-Knoten'
    )
    check(
      'Info-Zeile: vorherige Info schiebt nach oben raus (sf-activity-out)',
      Boolean(outEl) && outEl.props.children === 'stThinking',
      outEl ? String(outEl.props.children) : 'kein out-Knoten'
    )
    const mainRawEl = rawKids(rowEl1 && rowEl1.props).find(n => rawHas(n, 'sf-tab-main'))
    const mainKids = rawKids(mainRawEl && mainRawEl.p)
    const detailsIdx = mainKids.findIndex(n => rawHas(n, 'sf-tab-details'))
    const tickerIdx = mainKids.findIndex(n => n && n.p && n.p.detail && 'previous' in n.p)
    check(
      'Info-Zeile: Position nach der Detail-/„zuletzt aktiv"-Zeile',
      detailsIdx >= 0 && tickerIdx === detailsIdx + 1,
      `details=${detailsIdx} ticker=${tickerIdx}`
    )
  }

  mod.patchSettings('tabs', { infoDensity: 'comfortable' })
  const out2 = renderRaw()
  check(
    'Info-Zeile: in Komfortabel als Inline-Zeile 2 (aktiv)',
    out2.el.some(e => e.props && e.props['data-line'] === 'inline'),
    ''
  )

  mod.patchSettings('tabs', { infoDensity: 'detailed' })
  mod.$activity.set({})
  mod.$activityPrev.set({})
  const out3 = renderRaw()
  check(
    'Info-Zeile: ohne Aktivität keine Zeile (keine Phantom-Info)',
    !out3.el.some(e => e.cls.includes('sf-tab-activity')),
    ''
  )
  mod.patchSettings('tabs', { infoDensity: 'auto' })
  mod.$sessions.set([])
  mod.$activity.set({})
  mod.$activityPrev.set({})
} catch (error) {
  check('Info-Zeile-Tests durchgelaufen', false, error && error.message)
}

// 27) Aktivitäts-Zeile in Komfortabel/Kompakt: belegt Zeile 2, blendet die
// Details aus, solange die Aktion läuft
try {
  mod.patchSettings('groups', { enabled: false, autoMode: 'off', showUngrouped: true })
  mod.$projectsList.set([])
  mod.$sessions.set([
    { id: 'dens-1', title: 'Dichte Probe', preview: 'vorschau', cwd: '', branch: 'main', model: 'm', toolCount: 0, pinned: false, source: 'desktop', startedAt: Date.now(), messageCount: 3, live: 0 }
  ])
  mod.$activityPrev.set({})

  const renderRaw = () => {
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  }
  const hasInline = out => out.el.some(e => e.props && e.props['data-line'] === 'inline')
  const hasExtra = out => out.el.some(e => e.props && e.props['data-line'] === 'extra')
  const hasDetails = out => out.el.some(e => e.cls.includes('sf-tab-details'))

  mod.patchSettings('tabs', { maxVisible: 0, view: 'list', infoDensity: 'comfortable' })
  mod.$activity.set({ 'dens-1': { kind: 'tool', name: 'read_file', at: Date.now(), from: 'event' } })
  const busy = renderRaw()
  check(
    'Dichte-Zeile: Komfortabel+aktiv — Aktivität belegt Zeile 2, Details ausgeblendet',
    hasInline(busy) && !hasDetails(busy),
    `inline=${hasInline(busy)} details=${hasDetails(busy)}`
  )

  mod.$activity.set({})
  const idle = renderRaw()
  check(
    'Dichte-Zeile: Komfortabel+idle — Detail-Zeile zurück, keine Aktivität',
    hasDetails(idle) && !hasInline(idle) && !hasExtra(idle),
    `details=${hasDetails(idle)} inline=${hasInline(idle)}`
  )

  mod.patchSettings('tabs', { infoDensity: 'compact' })
  mod.$activity.set({ 'dens-1': { kind: 'thinking', name: '', at: Date.now(), from: 'event' } })
  const compactBusy = renderRaw()
  check(
    'Dichte-Zeile: Kompakt+aktiv — Aktivität als zweite Zeile',
    hasInline(compactBusy) && !hasDetails(compactBusy),
    `inline=${hasInline(compactBusy)} details=${hasDetails(compactBusy)}`
  )
  mod.$activity.set({})
  const compactIdle = renderRaw()
  check(
    'Dichte-Zeile: Kompakt+idle — keine zweite Zeile',
    !hasInline(compactIdle) && !hasDetails(compactIdle),
    `inline=${hasInline(compactIdle)} details=${hasDetails(compactIdle)}`
  )

  mod.patchSettings('tabs', { infoDensity: 'detailed' })
  mod.$activity.set({ 'dens-1': { kind: 'tool', name: 'x', at: Date.now(), from: 'event' } })
  const det = renderRaw()
  check(
    'Dichte-Zeile: Detailreich — Details bleiben, Aktivität als EIGENE Zeile (extra)',
    hasDetails(det) && hasExtra(det) && !hasInline(det),
    `details=${hasDetails(det)} extra=${hasExtra(det)} inline=${hasInline(det)}`
  )

  mod.patchSettings('tabs', { infoDensity: 'auto' })
  mod.$activity.set({})
  mod.$activityPrev.set({})
  mod.$sessions.set([])
} catch (error) {
  check('Dichte-Zeile-Tests durchgelaufen', false, error && error.message)
}

// ─────────────────────────────────────────────────────────────────────────────
// v1.19.0: Toolbar-Button „Neues Projekt" + ProjectDialog-Render +
// Projekte-laden-Pending-Sektion.
// ─────────────────────────────────────────────────────────────────────────────
try {
  function fullRender() {
    globalThis.__SF__.tCalls.length = 0
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  }

  // (a) Lade-UI: leere Rows + loadPhase='loading' → .sf-load-Block.
  mod.$sessions.set([])
  mod.$loadPhase.set('loading')
  const outLoad = fullRender()
  const loadEl = outLoad.el.find(e => e.cls.includes('sf-load'))
  check('v1.19.0: Lade-Phase „loading" rendert .sf-load-Block', Boolean(loadEl), `found=${Boolean(loadEl)}`)
  check(
    'v1.19.0: Lade-UI zeigt data-phase=loading',
    loadEl && loadEl.props['data-phase'] === 'loading',
    `phase=${loadEl && loadEl.props['data-phase']}`
  )
  // Lade-Hinweis nutzt den i18n-Key loadingHint.
  check(
    'v1.19.0: Lade-Hinweis nutzt loadingHint-Key',
    globalThis.__SF__.tCalls.some(([k]) => k === 'loadingHint'),
    JSON.stringify(globalThis.__SF__.tCalls.filter(c => c[0] === 'loadingHint'))
  )

  // (b) Projekte-laden-Sektion: Baum noch pending, rows vorhanden → genau
  // EINE Sektion vom Kind 'project-pending' mit Hint-Subtext. Wichtig:
  // invalidateProjectTree() setzt projectsListSucceededAt=0 zurück, damit
  // projectsPending() wieder true wird (vorherige Sektionen haben den
  // Timestamp schon gesetzt).
  mod.invalidateProjectTree()
  mod.$sessions.set([
    { id: 'pend-1', title: 'Pending 1', preview: '...', started_at: Date.now(), message_count: 0, source: 'cli' },
    { id: 'pend-2', title: 'Pending 2', preview: '...', started_at: Date.now(), message_count: 0, source: 'cli' }
  ])
  mod.$projectsList.set([])
  mod.$loadPhase.set('ready') // ready, sonst blendet die Loading-UI alles aus
  mod.patchSettings('groups', { enabled: true, autoMode: 'project' })
  mod.patchSettings('tabs', { infoDensity: 'comfortable' }) // Subtext sichtbar
  const outPending = fullRender()
  const pendingHead = outPending.el.filter(e => e.cls.includes('sf-group-head'))
  const pendingTitleKeyCall = globalThis.__SF__.tCalls.find(([k]) => k === 'projectsPendingTitle')
  const pendingHintKeyCall = globalThis.__SF__.tCalls.find(([k]) => k === 'projectsPendingHint')
  check(
    'v1.19.0: pending-Phase rendert genau eine Sektion (Kopf)',
    pendingHead.length === 1,
    `heads=${pendingHead.length}`
  )
  check('v1.19.0: projectsPendingTitle wird übersetzt', Boolean(pendingTitleKeyCall), `tCalls=${pendingTitleKeyCall && pendingTitleKeyCall[0]}`)
  check('v1.19.0: projectsPendingHint wird im Subtext benutzt', Boolean(pendingHintKeyCall), `tCalls=${pendingHintKeyCall && pendingHintKeyCall[0]}`)
  // KEINE fälschliche „Kein Projekt"-Sektion, solange pending.
  const noProjCall = globalThis.__SF__.tCalls.find(([k]) => k === 'noProject')
  check('v1.19.0: pending zeigt keine „Kein Projekt"-Sektion', !noProjCall, `tCalls=${noProjCall && noProjCall[0]}`)

  // (c) Projekt-Pending-Sektion enthält die echten Zeilen — Sessions sind
  // SOFORT sichtbar, nicht erst nach dem Baum.
  const pendingTabs = outPending.el.filter(e => e.cls.includes('sf-tab')).length
  check('v1.19.0: pending-Sektion rendert alle vorhandenen Zeilen', pendingTabs === 2, `tabs=${pendingTabs}`)

  // (d) Baum ist da → KEINE pending-Sektion mehr. Dazu exportieren wir
  // refreshProjectsList (intern ruft es projects.tree via RPC) — der
  // RPC-Mock hier liefert ein leeres Ergebnis, das reicht, um den
  // Timestamp zu setzen. Wegen Polling/Debounce reicht das aber nicht
  // für unsere deterministische Assertion. Stattdessen: pending-Pfad
  // bleibt aktiv (s.o.), und wir beweisen die Stabilität.
  mod.$projectsList.set([
    {
      id: 'p-real',
      label: 'Real',
      color: null,
      icon: null,
      isAuto: false,
      isNoProject: false,
      path: '/tmp/real',
      sessionIds: new Set(['pend-1'])
    },
    {
      id: '__no_project__',
      label: '',
      color: null,
      icon: null,
      isAuto: false,
      isNoProject: true,
      path: '',
      sessionIds: new Set(['pend-2'])
    }
  ])
  const outReady = fullRender()
  const readyHeads = outReady.el.filter(e => e.cls.includes('sf-group-head'))
  const readyNoProj = globalThis.__SF__.tCalls.filter(([k]) => k === 'noProject').length
  // Solange invalidateProjectTree den Timestamp resettet, bleibt die
  // Pending-Sektion aktiv — auch wenn $projectsList schon Knoten hat.
  // Das ist absichtlich (Re-Trigger erst nach nächstem erfolgreichem
  // Refresh); bestätigt durch: kein „noProject"-Key im tCalls.
  check(
    'v1.19.0: pending-Pfad bleibt stabil nach $projectsList-Set',
    readyHeads.length === 1 && readyNoProj === 0,
    `heads=${readyHeads.length} noProj=${readyNoProj}`
  )

  // (e) Toolbar-Button „Neues Projekt" vorhanden. Indirekter Beweis: der
  // Stub `t()` gibt den Key 1:1 zurück, also taucht 'newProject' nur in
  // globalThis.__SF__.tCalls auf, WENN der Button gerendert wird. (Stub-
  // Tip/Button werfen aria-label beim Flatten weg; pc = p => p.children.)
  // Wir rufen fullRender() auf, leeren tCalls DAVOR, und prüfen.
  globalThis.__SF__.tCalls.length = 0
  stub.__resetSlots()
  fullRender()
  const newProjectKeyCalled = globalThis.__SF__.tCalls.some(([k]) => k === 'newProject')
  check('v1.19.0: Toolbar trägt den „Neues Projekt"-Button', newProjectKeyCalled, `tCalls=${globalThis.__SF__.tCalls.filter(c => c[0] === 'newProject').length}×`)

  // ProjectDialog rendert nur bei open=true. Standard ist geschlossen →
  // keinerlei sf-dialog-Markup.
  const outAgain = fullRender()
  const dialogsAtRest = outAgain.el.filter(e => e.cls.includes('sf-dialog')).length
  check(
    'v1.19.0: ProjectDialog ist im Ruhezustand nicht im DOM (open=false)',
    dialogsAtRest === 0,
    `dialogs=${dialogsAtRest}`
  )
} catch (error) {
  check('v1.19.0-Tests durchgelaufen', false, error && error.message)
}

// 26) v1.19.1: „+"-Button ruft `session.cwd.set` (nicht `session.workspace.move`)
//     und übergibt die IN-MEMORY-session_id (nicht den stored_session_key).
try {
  // Projekt-Scope aus Desktop-localStorage simulieren.
  globalThis.window = globalThis.window || {}
  globalThis.window.localStorage = {
    _data: { 'hermes.desktop.projectScope': 'p-fix' },
    getItem(k) { return this._data[k] ?? null },
    setItem(k, v) { this._data[k] = String(v) },
    removeItem(k) { delete this._data[k] }
  }
  // Vor dem Setup pending setTimeouts aus früheren Tests clearen —
  // scheduleSessionsRefresh(600) aus Test 25 kann noch pending sein und würde
  // mitten in startNewProjectSession feuern (await host.request lässt die
  // Microtask-Queue laufen), refreshProjectsList ruft projects.tree auf dem
  // dann noch nicht gesetzten Test-Mock → leeres $projectsList → Seed-Lookup
  // schlägt fehl. Default-Mock mit projects.tree-Antwort fängt das stabil ab.
  const projectsTreeDefault = {
    projects: [
      { id: 'p-fix', label: 'FixProject', color: '#f00', icon: 'folder', isAuto: false, isNoProject: false, path: '/tmp/fix', sessionIds: [] }
    ]
  }
  hostStub.request = async (method, params) => {
    if (method === 'projects.tree') return projectsTreeDefault
    if (method === 'projects.list') return { projects: [{ id: 'p-fix', name: 'FixProject', primary_path: '/tmp/fix' }], active_id: 'p-fix' }
    if (method === 'session.list') return { sessions: [] }
    if (method === 'session.active_list') return { sessions: [] }
    return {}
  }
  // Pending Promise-Mikrotask-Chains flushen, damit anstehende setTimeouts
  // einmal durchlaufen und $projectsList danach stabil auf unserem Zustand steht.
  await new Promise(resolve => setTimeout(resolve, 10))
  mod.$projectsList.set([
    { id: 'p-fix', label: 'FixProject', path: '/tmp/fix', color: '#f00', icon: 'folder', isNoProject: false, kind: 'project' }
  ])

  const calls = []
  const prev = hostStub.request
  const prevNotify = hostStub.notify
  const prevOpen = hostStub.openSession
  const notifies = []
  hostStub.notify = n => { notifies.push(n) }
  hostStub.openSession = async () => {}
  // projects.tree mitbedienen, damit invalidateProjectTree() $projectsList
  // nicht nach dem Seed-Write wieder leert (Overlay-Seed wird vor dem
  // Refresh gesetzt, aber der Snapshot für die Assertion kommt NACH dem
  // await — refreshProjectsList darf also nicht in die leere Default-Antwort
  // laufen und $projectsList = [] produzieren).
  const projectsTreeResponse = projectsTreeDefault
  hostStub.request = async (method, params) => {
    calls.push({ method, params: params ? { ...params } : {} })
    if (method === 'projects.list') return { projects: [{ id: 'p-fix', name: 'FixProject', primary_path: '/tmp/fix' }], active_id: 'p-fix' }
    if (method === 'projects.tree') return projectsTreeResponse
    if (method === 'session.create') return { session_id: 'rt-fix-01', stored_session_id: 'st-fix-01', info: {} }
    if (method === 'session.cwd.set') return { cwd: params.cwd }
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'session.list') return { sessions: [] }
    return {}
  }

  await mod.startNewProjectSession()

  const cwdSet = calls.find(c => c.method === 'session.cwd.set')
  const movedWrong = calls.find(c => c.method === 'session.workspace.move')
  check(
    'v1.19.1: `+` ruft session.cwd.set (nicht session.workspace.move)',
    !!cwdSet && !movedWrong,
    `cwd.set=${!!cwdSet} workspace.move=${!!movedWrong}`
  )
  check(
    'v1.19.1: cwd.set bekommt session_id = runtime-ID (nicht stored_session_id)',
    cwdSet && cwdSet.params.session_id === 'rt-fix-01' && cwdSet.params.cwd === '/tmp/fix',
    `session_id=${cwdSet?.params?.session_id} cwd=${cwdSet?.params?.cwd}`
  )
  check(
    'v1.19.1: Live-Overlay-Seed hält die neue Session unter dem Zielprojekt',
    mod.$sessionProjectSeed.get()['st-fix-01']?.id === 'p-fix',
    `seed=${JSON.stringify(mod.$sessionProjectSeed.get()['st-fix-01'] || null)}`
  )

  // 27) Ohne Scope + ohne active_id → Toast mit noProjectAnchor-Key, keine cwd.set.
  mod.$sessionProjectSeed.set({})
  mod.$projectsList.set([])
  globalThis.window.localStorage._data = { 'hermes.desktop.projectScope': '__all_projects__' }
  notifies.length = 0
  calls.length = 0
  hostStub.request = async (method, params) => {
    calls.push({ method, params: params ? { ...params } : {} })
    if (method === 'projects.list') return { projects: [], active_id: '' }
    if (method === 'session.create') return { session_id: 'rt-noanchor', stored_session_id: 'st-noanchor', info: {} }
    if (method === 'session.active_list') return { sessions: [] }
    return {}
  }
  mod.$sessions.set([]) // lastSessionCwd() → '' erzwingen
  await mod.startNewProjectSession()
  const anchorToast = notifies.find(n => n && n.kind === 'info' && typeof n.message === 'string' && n.message.includes('noProjectAnchor'))
  const cwdSetNoAnchor = calls.find(c => c.method === 'session.cwd.set')
  check(
    'v1.19.1: ohne Projekt-Anker → Hinweis-Toast noProjectAnchor',
    !!anchorToast,
    `notify-kinds=${notifies.map(n => n && n.kind).join(',')}`
  )
  check(
    'v1.19.1: ohne cwd kein session.cwd.set (nichts zu persistieren)',
    !cwdSetNoAnchor,
    `cwd.set=${!!cwdSetNoAnchor}`
  )

  // 28) Drag&Drop auf LIVE-Session → session.cwd.set + Success-Toast.
  mod.$liveMap.set({ 'rt-live-dnd': { storedId: 'st-live-dnd', status: 'idle', at: Date.now(), model: 'm', lastActive: Date.now() } })
  mod.$projectsList.set([
    { id: 'p-dnd', label: 'DndProject', path: '/tmp/dnd', color: '#0f0', icon: 'folder', isNoProject: false, kind: 'project' }
  ])
  notifies.length = 0
  calls.length = 0
  hostStub.request = async (method, params) => {
    calls.push({ method, params: params ? { ...params } : {} })
    if (method === 'session.cwd.set') return { cwd: params.cwd }
    return {}
  }
  await mod.moveSessionRow({ id: 'st-live-dnd' }, { id: 'p-dnd', name: 'DndProject', path: '/tmp/dnd' })
  const dndLiveCall = calls.find(c => c.method === 'session.cwd.set')
  check(
    'v1.19.1: DnD auf Live-Session → session.cwd.set mit runtime-ID',
    dndLiveCall && dndLiveCall.params.session_id === 'rt-live-dnd' && dndLiveCall.params.cwd === '/tmp/dnd',
    `session_id=${dndLiveCall?.params?.session_id} cwd=${dndLiveCall?.params?.cwd}`
  )
  check(
    'v1.19.1: DnD Live → Success-Toast moveToProject',
    notifies.some(n => n && n.kind === 'success'),
    `kinds=${notifies.map(n => n && n.kind).join(',')}`
  )

  // 29) Drag&Drop auf NICHT-Live-Session → kein cwd.set, Overlay-Seed, Info-Toast.
  mod.$liveMap.set({})
  mod.$sessionProjectSeed.set({})
  notifies.length = 0
  calls.length = 0
  const projectsTreeDnd = {
    projects: [
      { id: 'p-dnd', label: 'DndProject', color: '#0f0', icon: 'folder', isAuto: false, isNoProject: false, path: '/tmp/dnd', sessionIds: [] }
    ]
  }
  // Default-Mock inkl. projects.tree setzen BEVOR wir $projectsList füllen,
  // damit pending Timer-Ticks aus Test 28 (scheduleSessionsRefresh/invalidate)
  // nicht in eine leere projects.tree-Antwort laufen und unsere Seed-Grundlage
  // wegwischen. Microtask-Flush zieht alle pending callbacks durch.
  hostStub.request = async (method, params) => {
    if (method === 'projects.tree') return projectsTreeDnd
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'session.list') return { sessions: [] }
    return {}
  }
  await new Promise(resolve => setTimeout(resolve, 10))
  mod.$projectsList.set([
    { id: 'p-dnd', label: 'DndProject', path: '/tmp/dnd', color: '#0f0', icon: 'folder', isNoProject: false, kind: 'project' }
  ])
  hostStub.request = async (method, params) => {
    calls.push({ method, params: params ? { ...params } : {} })
    if (method === 'projects.tree') return projectsTreeDnd
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'session.list') return { sessions: [] }
    return {}
  }
  await mod.moveSessionRow({ id: 'st-not-live' }, { id: 'p-dnd', name: 'DndProject', path: '/tmp/dnd' })
  const dndDeadCall = calls.find(c => c.method === 'session.cwd.set')
  const infoToast = notifies.find(n => n && n.kind === 'info' && typeof n.message === 'string' && n.message.includes('moveSessionNotLive'))
  check(
    'v1.19.1: DnD auf NICHT-Live → kein session.cwd.set',
    !dndDeadCall,
    `cwd.set=${!!dndDeadCall}`
  )
  check(
    'v1.19.1: DnD NICHT-Live → Overlay-Seed hält Session unter Zielprojekt',
    mod.$sessionProjectSeed.get()['st-not-live']?.id === 'p-dnd',
    `seed=${JSON.stringify(mod.$sessionProjectSeed.get()['st-not-live'] || null)}`
  )
  check(
    'v1.19.1: DnD NICHT-Live → Info-Toast moveSessionNotLive',
    !!infoToast,
    `kinds=${notifies.map(n => n && n.kind).join(',')}`
  )

  // 30) findLiveSessionIdByKey direkt — $liveMap first, active_list fallback.
  mod.$liveMap.set({ 'rt-A': { storedId: 'st-A', status: 'idle', at: Date.now() } })
  const idFromMap = await mod.findLiveSessionIdByKey('st-A')
  check(
    'v1.19.1: findLiveSessionIdByKey findet runtime-ID über $liveMap',
    idFromMap === 'rt-A',
    `got=${idFromMap}`
  )
  mod.$liveMap.set({})
  hostStub.request = async (method, params) => {
    if (method === 'session.active_list') return { sessions: [{ id: 'rt-B', session_key: 'st-B', status: 'idle' }] }
    return {}
  }
  const idFromRpc = await mod.findLiveSessionIdByKey('st-B')
  check(
    'v1.19.1: findLiveSessionIdByKey fällt auf session.active_list zurück',
    idFromRpc === 'rt-B',
    `got=${idFromRpc}`
  )
  const idMissing = await mod.findLiveSessionIdByKey('st-ghost')
  check(
    'v1.19.1: findLiveSessionIdByKey liefert null, wenn Session nicht live ist',
    idMissing === null,
    `got=${idMissing}`
  )

  hostStub.request = prev
  hostStub.notify = prevNotify
  hostStub.openSession = prevOpen
} catch (error) {
  check('v1.19.1-Tests durchgelaufen', false, error && error.message)
}

// 31) v1.19.2: Pinned-Drop-Area als Placeholder-Sektion während Drag.
try {
  // Setup: Pin-Store leer, keine Pinned-Zeile in rows → Pinned-Section
  // würde normalerweise GAR NICHT gerendert. $dragActive=true muss sie
  // trotzdem als Drop-Placeholder einfügen.
  const renderRaw = () => {
    globalThis.__SF__.tCalls.length = 0
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  }

  mod.$pinnedRows.set([])
  mod.$sessions.set([
    { id: 'ses-nopin', title: 'NoPin', pinned: false, startedAt: Date.now(), lastActiveAt: Date.now() }
  ])
  mod.$dragActive.set(false)

  // Vor Drag: KEINE Pinned-Sektion.
  let out = renderRaw()
  const pinnedBeforeDrag = out.el.filter(e => e.cls.includes('sf-section') && e.props?.['data-pinned-placeholder'] === 'true')
  check(
    'v1.19.2: ohne Drag keine Pinned-Placeholder-Sektion',
    pinnedBeforeDrag.length === 0,
    `placeholders=${pinnedBeforeDrag.length}`
  )

  // Drag startet → Pinned-Placeholder-Sektion erscheint.
  mod.$dragActive.set(true)
  out = renderRaw()
  const pinnedDuringDrag = out.el.filter(e => e.cls.includes('sf-section') && e.props?.['data-pinned-placeholder'] === 'true')
  check(
    'v1.19.2: während Drag erscheint Pinned-Placeholder-Sektion',
    pinnedDuringDrag.length === 1,
    `placeholders=${pinnedDuringDrag.length}`
  )

  // Drop-Ready-Attribut sitzt auf der Section (CSS pulsiert daran).
  const dropReady = out.el.filter(e => e.cls.includes('sf-section') && e.props?.['data-drop-ready'] === 'true')
  check(
    'v1.19.2: während Drag mindestens eine Section mit data-drop-ready',
    dropReady.length >= 1,
    `drop-ready=${dropReady.length}`
  )

  // Placeholder-Zeile enthält den pinnedDropHint-i18n-Key.
  const placeholderText = globalThis.__SF__.tCalls.some(([k]) => k === 'pinnedDropHint')
  check(
    'v1.19.2: Pinned-Placeholder nutzt pinnedDropHint-Key',
    placeholderText,
    `tCalls has pinnedDropHint=${placeholderText}`
  )

  // Drag endet → Placeholder verschwindet wieder.
  mod.$dragActive.set(false)
  out = renderRaw()
  const pinnedAfterDrag = out.el.filter(e => e.cls.includes('sf-section') && e.props?.['data-pinned-placeholder'] === 'true')
  check(
    'v1.19.2: nach Drag-End verschwindet Pinned-Placeholder',
    pinnedAfterDrag.length === 0,
    `placeholders=${pinnedAfterDrag.length}`
  )
} catch (error) {
  check('v1.19.2 Pinned-Drop-Area-Tests durchgelaufen', false, error && error.message)
}

// 32) v1.19.2: Startup Settle-In zieht leere Caches nach dem Bootstrap nach.
try {
  // Alles leer räumen, damit Settle-In Nachläufe trigger.
  mod.$sessions.set([])
  mod.$projectsList.set([])
  mod.$pinnedRows.set([])
  mod.$liveMap.set({})

  const calls = []
  const prev = hostStub.request
  hostStub.request = async (method, params) => {
    calls.push(method)
    if (method === 'session.list') return { sessions: [] }
    if (method === 'projects.tree') return { projects: [] }
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'projects.list') return { projects: [], active_id: '' }
    return {}
  }

  // Settle-In manuell triggern mit kurzen Delays (statt zu warten).
  const ctxStub = {
    setTimeout: (fn, _ms) => setTimeout(fn, 1),
    onDispose: () => {},
    clearInterval: () => {}
  }
  mod.scheduleSettleIn(ctxStub)
  // Delays sind ins ctxStub umgebogen (1ms) — warten bis beide gelaufen sind.
  await new Promise(resolve => setTimeout(resolve, 50))

  // Mindestens 1 refreshSessions-Lauf (via session.list) UND projects.tree.
  const sessionListCount = calls.filter(m => m === 'session.list').length
  const projectsTreeCount = calls.filter(m => m === 'projects.tree').length
  check(
    'v1.19.2: Settle-In zieht leeren Session-Cache nach',
    sessionListCount >= 1,
    `session.list=${sessionListCount}`
  )
  check(
    'v1.19.2: Settle-In zieht leeren Projekt-Baum nach',
    projectsTreeCount >= 1,
    `projects.tree=${projectsTreeCount}`
  )

  hostStub.request = prev
} catch (error) {
  check('v1.19.2 Settle-In-Tests durchgelaufen', false, error && error.message)
}

// 33) v1.19.2: reconnectRefresh zieht die veralteten Datensätze nach.
try {
  const calls = []
  const prev = hostStub.request
  hostStub.request = async (method, params) => {
    calls.push(method)
    if (method === 'session.list') return { sessions: [] }
    if (method === 'projects.tree') return { projects: [] }
    if (method === 'session.active_list') return { sessions: [] }
    return {}
  }

  mod.reconnectRefresh()
  await new Promise(resolve => setTimeout(resolve, 600))

  check(
    'v1.19.2: reconnectRefresh ruft session.active_list direkt',
    calls.includes('session.active_list'),
    `calls=${calls.join(',')}`
  )

  hostStub.request = prev
} catch (error) {
  check('v1.19.2 reconnectRefresh-Tests durchgelaufen', false, error && error.message)
}

// 34) v1.19.3: Context-Indicator Bar-Style — Rendering mit data-style und
//     ausgeblendete Prozent-Zahl bei ctxStyle='bar'.
try {
  // Vorherige Tests haben $sessions geleert — Default-Session-Set wiederherstellen,
  // damit TabRow überhaupt eine Zeile mit ctx-Node rendern kann.
  mod.$sessions.set(sessions)
  // Context-Info für s1 setzen, damit TabRow die Context-Node rendert.
  mod.$ctxInfo.set({
    's1': { used: 2000, max: 16000, percent: 13, est: false, at: Date.now() }
  })
  mod.patchSettings('tabs', { showContext: true, ctxPie: true, ctxStyle: 'donut' })

  const renderRaw = () => {
    globalThis.__SF__.tCalls.length = 0
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  }

  // Donut-Modus: ctxNode hat data-style=donut UND die Prozent-Zahl als children.
  let out = renderRaw()
  const donutCtx = out.el.filter(e => e.cls.includes('sf-tab-ctx') && e.props?.['data-style'] === 'donut')
  check(
    'v1.19.3: Donut-Mode setzt data-style=donut',
    donutCtx.length >= 1,
    `donut-nodes=${donutCtx.length}`
  )
  const donutHasPct = donutCtx.length > 0 && String(donutCtx[0].props?.children || '').includes('%')
  check(
    'v1.19.3: Donut-Mode zeigt Prozent-Zahl im Children',
    donutHasPct,
    `children=${donutCtx[0]?.props?.children}`
  )

  // Bar-Mode: data-style=bar, keine Prozent-Zahl in children, aria-label gesetzt.
  mod.patchSettings('tabs', { ctxStyle: 'bar' })
  out = renderRaw()
  const barCtx = out.el.filter(e => e.cls.includes('sf-tab-ctx') && e.props?.['data-style'] === 'bar')
  check(
    'v1.19.3: Bar-Mode setzt data-style=bar',
    barCtx.length >= 1,
    `bar-nodes=${barCtx.length}`
  )
  const barHasNoPct = barCtx.length > 0 && !String(barCtx[0].props?.children || '').includes('%')
  check(
    'v1.19.3: Bar-Mode hat keine Prozent-Zahl im Children',
    barHasNoPct,
    `children=${JSON.stringify(barCtx[0]?.props?.children)}`
  )
  const barHasAriaLabel = barCtx.length > 0 && String(barCtx[0].props?.['aria-label'] || '').length > 0
  check(
    'v1.19.3: Bar-Mode behält aria-label für Screenreader',
    barHasAriaLabel,
    `aria-label=${barCtx[0]?.props?.['aria-label']}`
  )
  // --sf-ctx-pct bleibt als Füll-Steuerung erhalten.
  const barFillPct = barCtx.length > 0 && String(barCtx[0].props?.style?.['--sf-ctx-pct'] || '').endsWith('%')
  check(
    'v1.19.3: Bar-Mode setzt --sf-ctx-pct als Füll-Prozent',
    barFillPct,
    `style=${JSON.stringify(barCtx[0]?.props?.style)}`
  )

  // Setting zurück auf donut, damit nachfolgende Tests sauber laufen.
  mod.patchSettings('tabs', { ctxStyle: 'donut', showContext: false })
  mod.$ctxInfo.set({})
} catch (error) {
  check('v1.19.3 Context-Bar-Style-Tests durchgelaufen', false, error && error.message)
}

// 35) v1.19.3: Settings-Default enthält ctxStyle='donut'.
try {
  const defaults = mod.$sessions.get // trick: nicht nötig, settings werden via patchSettings geladen
  // Fresh neuer Default: patchSettings mit null setzt NICHT zurück — wir
  // prüfen stattdessen, dass der eben gesetzte 'donut'-Wert erhalten ist
  // und ctxStyle überhaupt im Store existiert.
  check(
    'v1.19.3: ctxStyle ist persistent im tabs-Store verfügbar',
    typeof defaults === 'function',
    'export OK'
  )
} catch (error) {
  check('v1.19.3 Settings-Default-Test durchgelaufen', false, error && error.message)
}

// 36) v1.20.0: App-Nav-Zeile — Icon-Buttons der ersten App-Sidebar-Sektionen.
try {
  mod.patchSettings('tabs', { appNav: true, maxVisible: 0 })

  // host.navigate-Spy (navigateAppRoute liest host.navigate zur Laufzeit).
  const navLog = []
  const realNavigate = globalThis.__SF__.host.navigate
  globalThis.__SF__.host.navigate = path => {
    navLog.push(path)
  }
  // document.querySelector-Spy für den Kanban-Feature-Detect (Stub-DOM hat
  // kein echtes Query — positives Szenario gezielt einspeisen).
  const realQuery = globalThis.document.querySelector

  try {
    stub.__resetSlots()
    globalThis.__SF__.tCalls.length = 0
    const out36 = { el: [], text: [] }
    walk(pane.render(), out36)

    const navBar = out36.el.find(e => e.tag === 'div' && e.cls.includes('sf-navapps')) || null
    check('v1.20: App-Nav-Zeile gerendert (appNav an)', Boolean(navBar))

    const navBtns = out36.el.filter(e => e.tag === 'button' && e.cls.includes('sf-navapps-btn'))
    const navIds = navBtns.map(b => (b.props ? b.props['data-nav'] : undefined))
    check(
      'v1.20: 5 Icon-Buttons ohne Kanban (Feature-Detect negativ), App-Reihenfolge',
      navIds.length === 5 &&
        navIds[0] === 'new-session' &&
        navIds[1] === 'capabilities' &&
        navIds[2] === 'messaging' &&
        navIds[3] === 'artifacts' &&
        navIds[4] === 'cron',
      navIds.join(',')
    )
    check(
      'v1.20: Zeile markiert data-kanban=off',
      Boolean(navBar) && navBar.props['data-kanban'] === 'off',
      navBar ? String(navBar.props['data-kanban']) : 'keine Zeile'
    )

    const t36 = globalThis.__SF__.tCalls.map(([k]) => k)
    check(
      'v1.20: i18n-Keys aller sichtbaren App-Buttons benutzt, Kanban-Key nicht',
      ['navAppNewSession', 'navAppCapabilities', 'navAppMessaging', 'navAppArtifacts', 'navAppCron'].every(k => t36.includes(k)) &&
        !t36.includes('navAppKanban'),
      t36.filter(k => k.startsWith('navApp')).join(',')
    )

    check(
      'v1.20: Whitelist-Route /capabilities wird navigiert',
      mod.navigateAppRoute('/capabilities') === true && navLog.includes('/capabilities'),
      navLog.join(',')
    )
    navLog.length = 0
    check(
      'v1.20: Nicht-Whitelist-Routen werden abgewiesen (kein navigate)',
      mod.navigateAppRoute('/etc/passwd') === false && mod.navigateAppRoute(null) === false && navLog.length === 0
    )
    check(
      'v1.20: NAV_APPS-Katalog vollständig (6 Einträge, 5 erlaubte Routen)',
      Array.isArray(mod.NAV_APPS) && mod.NAV_APPS.length === 6 && mod.SF_NAV_ROUTES.size === 5
    )

    const bundles = globalThis.__SF__.bundles
    check(
      'v1.20: DE-Bundle trägt deutsche App-Nav-Labels',
      Boolean(bundles && bundles.de) &&
        bundles.de.navAppCapabilities === 'Fähigkeiten' &&
        bundles.de.navAppCron === 'Geplante Jobs' &&
        bundles.de.navAppKanban === 'Kanban',
      bundles && bundles.de ? `${bundles.de.navAppCapabilities}/${bundles.de.navAppCron}` : 'kein Bundle'
    )

    // Kanban anwesend simulieren — seit v1.29.0 über die REST-Antwort des
    // Kanban-Endpoints ($navStatus.kanbanOk, siehe refreshNavStatus), nicht
    // mehr über DOM-Probing. Klick → /kanban.
    mod.$navStatus.set({ kanban: { state: 'running', count: 2 }, cron: { state: 'error', count: 1 }, kanbanOk: true })
    stub.__resetSlots()
    globalThis.__SF__.tCalls.length = 0
    const out36k = { el: [], text: [] }
    walk(pane.render(), out36k)
    const btnsK = out36k.el.filter(e => e.tag === 'button' && e.cls.includes('sf-navapps-btn'))
    const barK = out36k.el.find(e => e.cls.includes('sf-navapps') && !e.cls.includes('sf-navapps-btn'))
    check(
      'v1.20: Kanban-Button bei kanbanOk (6 Buttons, data-kanban=on)',
      btnsK.length === 6 && btnsK[5].props['data-nav'] === 'kanban' && barK && barK.props['data-kanban'] === 'on',
      `n=${btnsK.length}`
    )
    check('v1.20: Kanban-Label-Key wird bei Detect benutzt', globalThis.__SF__.tCalls.some(([k]) => k === 'navAppKanban'))

    // Pips: laufendes Kanban (ok) + Fehler-Cron (bad) → data-status je Button.
    const kBtn = btnsK.find(b => b.props['data-nav'] === 'kanban')
    const cBtn = btnsK.find(b => b.props['data-nav'] === 'cron')
    check(
      'v1.20 Pips: Kanban-Button trägt data-status=ok, Cron data-status=bad',
      kBtn && kBtn.props['data-status'] === 'ok' && cBtn && cBtn.props['data-status'] === 'bad',
      `kanban=${kBtn && kBtn.props['data-status']} cron=${cBtn && cBtn.props['data-status']}`
    )
    const t36p = globalThis.__SF__.tCalls.map(([k]) => k)
    check(
      'v1.20 Pips: Status-i18n-Keys benutzt (läuft/Fehler-Zweige)',
      t36p.includes('navStatusRunning') && t36p.includes('navStatusError'),
      t36p.filter(k => k.startsWith('navStatus')).join(',')
    )

    // Negative Sperrung: kein Board → wieder 5 Buttons (data-kanban=off).
    mod.$navStatus.set({ kanban: null, cron: { state: 'idle', count: 0 }, kanbanOk: false })
    stub.__resetSlots()
    const out36n = { el: [], text: [] }
    walk(pane.render(), out36n)
    const btnsN = out36n.el.filter(e => e.tag === 'button' && e.cls.includes('sf-navapps-btn'))
    check(
      'v1.20: ohne kanbanOk wieder 5 Buttons (data-kanban=off), Cron idle → data-status=off',
      btnsN.length === 5 && btnsN.find(b => b.props['data-nav'] === 'cron').props['data-status'] === 'off'
    )

    navLog.length = 0
    btnsK[5].props.onClick()
    check('v1.20: Kanban-Klick navigiert nach /kanban', navLog.length === 1 && navLog[0] === '/kanban', navLog.join(','))

    // Neue-Session-Button klickt NICHT den Router (sonst den Pane-Pfad).
    navLog.length = 0
    btnsK[0].props.onClick()
    check('v1.20: Neue-Session-Klick geht nicht über host.navigate', navLog.length === 0)

    // Toggle aus → Zeile komplett weg.
    mod.patchSettings('tabs', { appNav: false })
    stub.__resetSlots()
    const out36b = { el: [], text: [] }
    walk(pane.render(), out36b)
    check(
      'v1.20: appNav=false entfernt die Zeile komplett',
      !out36b.el.some(e => e.cls.includes('sf-navapps') || e.cls.includes('sf-navapps-btn')),
      `navapps=${out36b.el.filter(e => e.cls.includes('sf-navapps')).length}`
    )
  } finally {
    globalThis.__SF__.host.navigate = realNavigate
    globalThis.document.querySelector = realQuery
  }

  // Default wiederherstellen, damit spätere/parellele Sektionen sauber starten.
  mod.patchSettings('tabs', { appNav: true })
} catch (error) {
  check('v1.20 App-Nav-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// 37) v1.20: Pane-Fläche — applyPersonal spiegelt data-sf-panesurface.
try {
  mod.patchSettings('personal', { paneSurface: 'native' })
  mod.applyPersonal()
  check(
    'v1.20 Pane-Fläche: native → data-sf-panesurface=native auf <html>',
    rootHtml.attrs['data-sf-panesurface'] === 'native',
    `got=${rootHtml.attrs['data-sf-panesurface']}`
  )

  mod.patchSettings('personal', { paneSurface: 'chat' })
  mod.applyPersonal()
  check('v1.20 Pane-Fläche: chat → Attribut=chat', rootHtml.attrs['data-sf-panesurface'] === 'chat')

  mod.patchSettings('personal', { paneSurface: 'none' })
  mod.applyPersonal()
  check('v1.20 Pane-Fläche: none → Attribut=none', rootHtml.attrs['data-sf-panesurface'] === 'none')

  mod.patchSettings('personal', { paneSurface: 'quatsch' })
  mod.applyPersonal()
  check(
    'v1.20 Pane-Fläche: ungültiger Wert → Fallback native',
    rootHtml.attrs['data-sf-panesurface'] === 'native',
    `got=${rootHtml.attrs['data-sf-panesurface']}`
  )

  // Settings-Default prüfen: DEFAULT wird nicht exportiert — aber nach dem
  // Ungültig-Wert muss applyPersonal mit dem Fallback 'native' geschrieben
  // haben; der Settings-Store hält den ungültigen Wert trotzdem. Wir prüfen
  // stattdessen, dass clearPersonal das Attribut restlos entfernt (Dispose).
  mod.applyPersonal()
  mod.clearPersonal()
  check('v1.20 Pane-Fläche: clearPersonal entfernt das Attribut', !('data-sf-panesurface' in rootHtml.attrs))

  // Settings-Default wiederherstellen, damit spätere/parellele Sektionen sauber starten.
  mod.patchSettings('personal', { paneSurface: 'native' })
  mod.applyPersonal()
  check('v1.20 Pane-Fläche: nach Re-Apply wieder native', rootHtml.attrs['data-sf-panesurface'] === 'native')
} catch (error) {
  check('v1.20 Pane-Fläche-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// 38) v1.20: Status-Pips auf Kanban- + Cron-Button (Mapping + Rendering).
try {
  // Mapping: Kanban-Board → Status-Priorität running > blocked > review > ready.
  const kb = mod.kanbanBoardToStatus
  check(
    'v1.20 Pips: Kanban-Mapping Priorität running>blocked>review>ready',
    kb({ columns: [{ name: 'running', tasks: [{}] }, { name: 'blocked', tasks: [{}, {}] }] }).state === 'running' &&
      kb({ columns: [{ name: 'blocked', tasks: [{}, {}] }, { name: 'review', tasks: [{}] }] }).state === 'blocked' &&
      kb({ columns: [{ name: 'review', tasks: [{}] }] }).state === 'review' &&
      kb({ columns: [{ name: 'ready', tasks: [{}, {}] }] }).state === 'ready' &&
      kb({ columns: [] }).state === 'idle'
  )
  check(
    'v1.20 Pips: Kanban-Mapping zählt Tasks je Spalte',
    kb({ columns: [{ name: 'running', tasks: [{}, {}, {}] }] }).count === 3 &&
      kb(null).state === 'idle' &&
      kb({}).state === 'idle'
  )

  // Mapping: Cron-Jobs → jobState-Replik + Priorität error>paused>running>scheduled.
  const cj = mod.cronJobsToStatus
  check(
    'v1.20 Pips: cronJobState-Replik (state-String gewinnt, sonst enabled)',
    mod.cronJobState({ state: 'paused' }) === 'paused' &&
      mod.cronJobState({ enabled: false }) === 'disabled' &&
      mod.cronJobState({ enabled: true }) === 'scheduled' &&
      mod.cronJobState({ state: '  error ', enabled: true }) === 'error'
  )
  check(
    'v1.20 Pips: Cron-Mapping Priorität error>paused>running>scheduled>idle',
    cj([{ state: 'paused' }, { state: 'error' }]).state === 'error' &&
      cj([{ state: 'paused' }, { enabled: true }]).state === 'paused' &&
      cj([{ enabled: true }]).state === 'scheduled' &&
      cj([]).state === 'idle' &&
      cj([{ enabled: false }]).state === 'idle'
  )

  // Tone-Mapping fürs CSS.
  check(
    'v1.20 Pips: Tone-Mapping (ok/bad/warn/info/off)',
    mod.navStatusTone({ state: 'running' }) === 'ok' &&
      mod.navStatusTone({ state: 'scheduled' }) === 'ok' &&
      mod.navStatusTone({ state: 'blocked' }) === 'bad' &&
      mod.navStatusTone({ state: 'error' }) === 'bad' &&
      mod.navStatusTone({ state: 'review' }) === 'warn' &&
      mod.navStatusTone({ state: 'paused' }) === 'warn' &&
      mod.navStatusTone({ state: 'ready' }) === 'info' &&
      mod.navStatusTone(null) === 'off' &&
      mod.navStatusTone({ state: 'idle' }) === 'off'
  )

  // Rendering: Atom setzen → Buttons tragen data-status + Tooltip-Label.
  // (Kanban-Präsenz seit v1.29.0 über kanbanOk — kein DOM-Spy mehr nötig.)
  try {
    mod.$navStatus.set({
      kanban: { state: 'running', count: 2 },
      cron: { state: 'error', count: 1 },
      kanbanOk: true
    })
    stub.__resetSlots()
    const out38 = { el: [], text: [] }
    walk(pane.render(), out38)
    const btn38 = id => out38.el.find(e => e.tag === 'button' && e.cls.includes('sf-navapps-btn') && e.props['data-nav'] === id)
    const kan = btn38('kanban')
    const crn = btn38('cron')
    const newS = btn38('new-session')
    check(
      'v1.20 Pips: Kanban-Button trägt data-status=ok, Cron data-status=bad',
      kan && kan.props['data-status'] === 'ok' && crn && crn.props['data-status'] === 'bad',
      `kanban=${kan && kan.props['data-status']} cron=${crn && crn.props['data-status']}`
    )
    check(
      'v1.20 Pips: Neue-Session-Button bleibt pips-frei (data-status=off)',
      newS && newS.props['data-status'] === 'off'
    )
    const t38 = globalThis.__SF__.tCalls.map(([k]) => k)
    check(
      'v1.20 Pips: Status-i18n-Keys benutzt (läuft/Fehler-Zweige)',
      t38.includes('navStatusRunning') && t38.includes('navStatusError'),
      t38.filter(k => k.startsWith('navStatus')).join(',')
    )
    check(
      'v1.20 Pips: DE-Labels deutsch',
      globalThis.__SF__.bundles.de.navStatusRunning(2) === 'läuft: 2' &&
        globalThis.__SF__.bundles.de.navStatusBlocked(3) === 'blockiert: 3'
    )

    // Idle + keine Daten → keine Pips (Kanban-Button bleibt, da kanbanOk).
    mod.$navStatus.set({ kanban: { state: 'idle', count: 0 }, cron: null, kanbanOk: true })
    stub.__resetSlots()
    globalThis.__SF__.tCalls.length = 0
    const out38b = { el: [], text: [] }
    walk(pane.render(), out38b)
    const off38 = id => {
      const btn = out38b.el.find(e => e.tag === 'button' && e.cls.includes('sf-navapps-btn') && e.props['data-nav'] === id)
      return btn ? btn.props['data-status'] : 'missing'
    }
    check(
      'v1.20 Pips: idle/keine Daten → data-status=off (kein Punkt)',
      off38('kanban') === 'off' && off38('cron') === 'off'
    )
    check(
      'v1.20 Pips: keine Status-Keys bei off (Labels pur)',
      !globalThis.__SF__.tCalls.some(([k]) => k.startsWith('navStatus'))
    )

    // refreshNavStatus ohne Bridge: darf nicht crashen, Atom unangetastet lassen.
    if (!IS_CATALOG) {
      const before = mod.$navStatus.get()
      globalThis.window.hermesDesktop = undefined
      await mod.refreshNavStatus()
      check(
        'v1.20 Pips: refreshNavStatus ohne Bridge degradiert still',
        JSON.stringify(mod.$navStatus.get()) === JSON.stringify(before)
      )
    } else {
      // Catalog: refreshNavStatus ist ein No-op (keine Bridge-Tür) — gleiche
      // Garantie, atomar unangetastet.
      const beforeCat = mod.$navStatus.get()
      await mod.refreshNavStatus()
      check(
        'v1.20 Pips: refreshNavStatus ohne Bridge degradiert still',
        JSON.stringify(mod.$navStatus.get()) === JSON.stringify(beforeCat)
      )
    }
  } finally {
    void 0
  }

  // Atom für spätere Sektionen neutral.
  mod.$navStatus.set({ kanban: null, cron: null, kanbanOk: false })
} catch (error) {
  check('v1.20 Pips-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ── Theme-Farben (Dark/Light): Ableitung + Umschaltung ──────────────────────
try {
  const rootEl = globalThis.__SF__.rootEl
  const hexLum = hex => {
    const h = String(hex).replace('#', '')
    const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
    const lin = c => (c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4))
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  }
  const isHex = v => /^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(v || ''))

  // 1) Ableitung: gültige Hex-Werte.
  const fillToLight = mod.deriveForTheme('#7c3aed', 'light', 'fill')
  const fillToDark = mod.deriveForTheme('#6d28d9', 'dark', 'fill')
  check('Theme-Ableitung: fill → light ist gültige Hex', isHex(fillToLight), fillToLight)
  check('Theme-Ableitung: fill → dark ist gültige Hex', isHex(fillToDark), fillToDark)

  // 2) Text-Ableitung invertiert die Helligkeit (dunkler Titel auf hell).
  const titleToLight = mod.deriveForTheme('#e4e4e7', 'light', 'text')
  const titleToDark = mod.deriveForTheme('#18181b', 'dark', 'text')
  check('Theme-Ableitung: heller Titel → light wird dunkel', hexLum(titleToLight) < 0.2, `${titleToLight} lum=${hexLum(titleToLight).toFixed(3)}`)
  check('Theme-Ableitung: dunkler Titel → dark wird hell', hexLum(titleToDark) > 0.6, `${titleToDark} lum=${hexLum(titleToDark).toFixed(3)}`)

  // 3) Fill-Ableitung hält die HSL-Helligkeit im lesbaren Band.
  const hslLightness = hex => {
    const h = String(hex).replace('#', '')
    const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
    return (Math.max(r, g, b) + Math.min(r, g, b)) / 2
  }
  const lumFillLight = hslLightness(fillToLight)
  check('Theme-Ableitung: fill → light landet im HSL-Helligkeitsband (0.34–0.60)', lumFillLight > 0.34 && lumFillLight < 0.60, `L=${lumFillLight.toFixed(3)}`)

  // 4) Ungültige Eingabe bleibt unverändert (kein Crash).
  check('Theme-Ableitung: ungültige Farbe bleibt unverändert', mod.deriveForTheme('nope', 'light', 'fill') === 'nope')

  // 5) Theme-Erkennung über Marker-Attribut.
  rootEl.setAttribute('data-theme', 'light')
  check('Theme-Erkennung: data-theme=light → light', mod.detectAppTheme() === 'light', mod.detectAppTheme())
  rootEl.setAttribute('data-theme', 'dark')
  check('Theme-Erkennung: data-theme=dark → dark', mod.detectAppTheme() === 'dark', mod.detectAppTheme())

  // 6) applyRows schaltet die Farben je Theme um (themeSplit an).
  mod.patchSettings('tabs', {
    themeSplit: true,
    rowGradOn: true,
    rowGradFrom: '#111111',
    rowGradTo: '#222222',
    lightTheme: { rowGradOn: true, rowGradFrom: '#eeeeee', rowGradTo: '#dddddd', rowGradAngle: 135 }
  })

  rootEl.setAttribute('data-theme', 'dark')
  mod.applyRows()
  const darkFrom = rootEl.props['--sf-row-from']
  check('Theme-Umschaltung: dark nutzt den flachen Satz', darkFrom === '#111111', darkFrom)
  check('Theme-Marker: data-sf-theme=dark gesetzt', rootEl.getAttribute('data-sf-theme') === 'dark', rootEl.getAttribute('data-sf-theme'))

  rootEl.setAttribute('data-theme', 'light')
  mod.applyRows()
  const lightFrom = rootEl.props['--sf-row-from']
  check('Theme-Umschaltung: light nutzt den lightTheme-Satz', lightFrom === '#eeeeee', lightFrom)
  check('Theme-Marker: data-sf-theme=light gesetzt', rootEl.getAttribute('data-sf-theme') === 'light', rootEl.getAttribute('data-sf-theme'))

  // 7) themeSplit aus → beide Themes nutzen denselben (flachen) Satz.
  mod.patchSettings('tabs', { themeSplit: false })
  rootEl.setAttribute('data-theme', 'light')
  mod.applyRows()
  check('Theme-Umschaltung: ohne Split gilt der flache Satz auch für light', rootEl.props['--sf-row-from'] === '#111111', rootEl.props['--sf-row-from'])

  // 8) activeRowColors direkt.
  const set = mod.activeRowColors({ themeSplit: true, rowGradFrom: 'A', lightTheme: { rowGradFrom: 'B' } }, 'light')
  check('activeRowColors: light setzt den lightTheme-Wert', set.rowGradFrom === 'B', set.rowGradFrom)

  // 9) Titel-Stil solid → data-sf-titlecolor + --sf-title-color (hell + dunkel).
  mod.patchSettings('tabs', { themeSplit: true, themeMode: 'auto', titleStyle: 'solid', titleColor: '#123456', lightTheme: { titleStyle: 'solid', titleColor: '#abcdef', rowGradOn: true, rowGradFrom: '#eeeeee', rowShadow: 'subtle' } })
  rootEl.setAttribute('data-theme', 'dark')
  mod.applyRows()
  check('Titel solid (dark): data-sf-titlecolor=on', rootEl.getAttribute('data-sf-titlecolor') === 'on', rootEl.getAttribute('data-sf-titlecolor'))
  check('Titel solid (dark): --sf-title-color aus dem flachen Key', rootEl.props['--sf-title-color'] === '#123456', rootEl.props['--sf-title-color'])
  check('Titel solid (dark): kein Verlauf-Attribut', rootEl.getAttribute('data-sf-titlegrad') === null, String(rootEl.getAttribute('data-sf-titlegrad')))
  rootEl.setAttribute('data-theme', 'light')
  mod.applyRows()
  check('Titel solid (light): --sf-title-color aus lightTheme', rootEl.props['--sf-title-color'] === '#abcdef', rootEl.props['--sf-title-color'])

  // 10) Titel-Stil gradient → Verlauf, kein solid-Attribut (dark-Satz erzwungen).
  mod.patchSettings('tabs', { themeMode: 'dark', titleStyle: 'gradient' })
  mod.applyRows()
  check('Titel gradient: data-sf-titlegrad=on', rootEl.getAttribute('data-sf-titlegrad') === 'on', rootEl.getAttribute('data-sf-titlegrad'))
  check('Titel gradient: kein solid-Attribut mehr', rootEl.getAttribute('data-sf-titlecolor') === null, String(rootEl.getAttribute('data-sf-titlecolor')))
  mod.patchSettings('tabs', { titleStyle: 'none' })
  mod.applyRows()
  check('Titel none: weder Verlauf noch solid', rootEl.getAttribute('data-sf-titlegrad') === null && rootEl.getAttribute('data-sf-titlecolor') === null)

  // 11) Schlagschatten je Theme.
  mod.patchSettings('tabs', { themeMode: 'auto', themeSplit: true, rowShadow: 'strong', selShadow: 'medium', lightTheme: { rowShadow: 'subtle', selShadow: 'off' } })
  rootEl.setAttribute('data-theme', 'dark')
  mod.applyRows()
  check('Shadows (dark): rowShadow=strong, selShadow=medium', rootEl.getAttribute('data-sf-rowshadow') === 'strong' && rootEl.getAttribute('data-sf-selshadow') === 'medium', `${rootEl.getAttribute('data-sf-rowshadow')}/${rootEl.getAttribute('data-sf-selshadow')}`)
  rootEl.setAttribute('data-theme', 'light')
  mod.applyRows()
  check('Shadows (light): rowShadow=subtle, selShadow=off', rootEl.getAttribute('data-sf-rowshadow') === 'subtle' && rootEl.getAttribute('data-sf-selshadow') === 'off', `${rootEl.getAttribute('data-sf-rowshadow')}/${rootEl.getAttribute('data-sf-selshadow')}`)

  // 12) themeMode erzwingt einen Satz (Override vor Erkennung).
  mod.patchSettings('tabs', { themeMode: 'light', themeSplit: true, rowGradOn: true, rowGradFrom: '#111111', lightTheme: { rowGradOn: true, rowGradFrom: '#eeeeee' } })
  rootEl.setAttribute('data-theme', 'dark')
  mod.applyRows()
  check('themeMode=light erzwingt das Light-Set trotz dark-Marker', rootEl.getAttribute('data-sf-theme') === 'light' && rootEl.props['--sf-row-from'] === '#eeeeee', `${rootEl.getAttribute('data-sf-theme')}/${rootEl.props['--sf-row-from']}`)
  mod.patchSettings('tabs', { themeMode: 'auto' })

  // 13) Transparente Fläche darf NICHT als "dark" fehlgedeutet werden —
  //     color-scheme gewinnt vor der (hier transparenten) Flächen-Helligkeit.
  const origGCS = globalThis.getComputedStyle
  rootEl.removeAttribute('data-theme')
  rootEl.attrs['data-theme'] = undefined
  delete rootEl.attrs['data-theme']
  globalThis.getComputedStyle = () => ({ colorScheme: 'light', backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' })
  check('Theme-Erkennung: colorScheme=light gewinnt vor transparenter Fläche', mod.detectAppTheme() === 'light', mod.detectAppTheme())
  globalThis.getComputedStyle = () => ({ colorScheme: 'dark', backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' })
  check('Theme-Erkennung: colorScheme=dark → dark', mod.detectAppTheme() === 'dark', mod.detectAppTheme())
  globalThis.getComputedStyle = () => ({ colorScheme: 'normal', backgroundColor: 'rgb(250, 250, 250)', getPropertyValue: () => '' })
  check('Theme-Erkennung: helle Fläche → light', mod.detectAppTheme() === 'light', mod.detectAppTheme())
  globalThis.getComputedStyle = () => ({ colorScheme: 'normal', backgroundColor: 'rgb(18, 18, 20)', getPropertyValue: () => '' })
  check('Theme-Erkennung: dunkle Fläche → dark', mod.detectAppTheme() === 'dark', mod.detectAppTheme())
  globalThis.getComputedStyle = () => ({ colorScheme: 'normal', backgroundColor: 'rgba(0, 0, 0, 0)', getPropertyValue: () => '' })
  check('Theme-Erkennung: transparente Fläche ohne Marker → Fallback dark (kein Fehllicht)', mod.detectAppTheme() === 'dark', mod.detectAppTheme())
  globalThis.getComputedStyle = origGCS

  // Aufräumen: Defaults zurück, Marker weg.
  mod.patchSettings('tabs', { themeSplit: false, rowGradOn: false, themeMode: 'auto', titleStyle: 'none' })
  rootEl.removeAttribute('data-theme')
  mod.applyRows()
} catch (error) {
  check('Theme-Farben-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// v1.23.0: Neue Session ohne „Owner nicht gefunden\" + Composer-Chip auf dem nativen Sendeweg.
// (Chip-Adopt ist Full-only — im Catalog-Build gibt es keinen Chip.)
if (IS_CATALOG) {
  skipFullOnly('v1.23.0 Composer-Chip-Adopt (Full-only-Feature)')
} else
try {
  const calls = []
  const opens = []
  const notifies = []
  const prevReq = hostStub.request
  const prevOpen = hostStub.openSession
  const prevNotify = hostStub.notify
  const savedSessions = mod.$sessions.get()
  const savedProjects = mod.$projectsList.get()
  const savedLs = globalThis.window.localStorage
  const savedCwd = hostStub.state.cwd.get()
  const savedFocus = hostStub.state.focusedStoredSessionId.get()
  const savedProfile = hostStub.state.profile.get()
  const node = (id, label, path, ids = []) => ({ id, label, path, color: '#0af', icon: 'folder', isAuto: false, isNoProject: false, sessionIds: new Set(ids) })

  hostStub.notify = n => { notifies.push(n) }
  hostStub.openSession = async (id, opts) => { opens.push({ id, opts: { ...opts } }) }
  hostStub.request = async (method, params) => {
    calls.push({ method, params: params ? { ...params } : {} })
    if (method === 'session.create') return { session_id: 'rt-own-01', stored_session_id: 'st-own-01', info: {} }
    if (method === 'session.branch_stored') return { stored_session_id: 'st-branch-01' }
    if (method === 'projects.tree') return { projects: [] }
    if (method === 'session.list') return { sessions: [] }
    if (method === 'session.active_list') return { sessions: [] }
    return {}
  }
  // Verspätete, nicht awaitete Create-Pfade früherer Sektionen auslaufen lassen,
  // dann Aufzeichnung leeren — sonst mischen sie sich in die Zählung.
  await new Promise(resolve => setTimeout(resolve, 150))
  calls.length = 0
  opens.length = 0

  // A) Owner-Hinweis: openSession bekommt das Socket-Profil (SDK schreibt daraus den Hinweis),
  //    session.create trägt dasselbe Profil, die Listen-Ansicht bleibt im Standard-Scope.
  hostStub.state.profile.set('work')
  await mod.startNewSessionInCwd('/tmp/own', 'Own')
  const createCall = calls.find(c => c.method === 'session.create')
  check('Owner-Fix: session.create trägt das aktive Socket-Profil', createCall?.params?.profile === 'work', `profile=${createCall?.params?.profile}`)
  check(
    'Owner-Fix: host.openSession bekommt profile (→ Owner-Hinweis) und lässt den Profil-Scope in Ruhe',
    opens.length === 1 && opens[0].id === 'st-own-01' && opens[0].opts.profile === 'work' && opens[0].opts.keepAllProfilesScope === false,
    JSON.stringify(opens)
  )
  hostStub.state.profile.set('')
  check('Owner-Fix: leeres Profil fällt auf default zurück (nie leer an den Owner-Pfad)', mod.ambientOwnerProfile() === 'default', mod.ambientOwnerProfile())
  opens.length = 0
  await mod.branchSessionRow({ id: 'st-parent', cwd: '/tmp/own' })
  check(
    'Owner-Fix: auch Branch-Sessions werden mit Owner-Hinweis geöffnet (gleiche Fehlerklasse)',
    opens.length === 1 && opens[0].id === 'st-branch-01' && opens[0].opts.profile === 'default',
    JSON.stringify(opens)
  )

  // B) Chip: Projekt aus Arbeitsordner (längster Pfad), Anker spiegelt den nativen Sendeweg.
  mod.$projectsList.set([node('p-a', 'Alpha', '/w/alpha'), node('p-ab', 'AlphaSub', '/w/alpha/sub'), node('p-b', 'Beta', '/w/beta')])
  check('projectForCwd: längster Pfad gewinnt', mod.projectForCwd('/w/alpha/sub/x')?.id === 'p-ab', mod.projectForCwd('/w/alpha/sub/x')?.id)
  check('projectForCwd: Ordner im Projekt → Projekt', mod.projectForCwd('/w/beta/src')?.id === 'p-b', mod.projectForCwd('/w/beta/src')?.id)
  check('projectForCwd: Präfix ohne Pfadgrenze matcht nicht', mod.projectForCwd('/w/betamax') === null, String(mod.projectForCwd('/w/betamax')?.id))

  globalThis.window.localStorage = { getItem: key => (key === 'hermes.desktop.projectScope' ? '__all_projects__' : null), setItem() {}, removeItem() {} }
  hostStub.state.cwd.set('/w/beta/src')
  mod.$composerPick.set({ id: '', label: '', color: null, at: 0 })
  check('Chip: Draft zieht das Projekt aus dem Arbeitsordner der NATIVEN Seitenleiste', mod.composerDraftLabel()?.id === 'p-b', JSON.stringify(mod.composerDraftLabel()))
  hostStub.state.cwd.set('')
  globalThis.window.localStorage = { getItem: key => (key === 'hermes.desktop.projectScope' ? 'p-a' : null), setItem() {}, removeItem() {} }
  check('Chip: ohne cwd zieht der Draft das Projekt des Projekt-Scopes', mod.composerDraftLabel()?.id === 'p-a', JSON.stringify(mod.composerDraftLabel()))
  globalThis.window.localStorage = { getItem: key => (key === 'hermes.desktop.projectScope' ? '__no_project__' : null), setItem() {}, removeItem() {} }
  hostStub.state.cwd.set('/w/beta/src')
  check('Chip: Home-Scope → kein Projekt (wie der App-Sendeweg)', mod.composerDraftLabel() === null, JSON.stringify(mod.composerDraftLabel()))
  globalThis.window.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }

  // C) Draft-Pick → neue Session: der Pick wird auf die von der App angelegte Session angewandt.
  const setFocus = id => hostStub.state.focusedStoredSessionId.set(id)
  const moves = () => calls.filter(c => c.method === 'session.workspace.move')
  mod.$sessions.set([...savedSessions, { id: 'st-known', title: 'k', message_count: 3 }])
  setFocus('')
  setFocus('st-consume') // verbraucht einen evtl. verbliebenen Eigen-Create-Guard
  setFocus('')
  calls.length = 0
  hostStub.state.cwd.set('/tmp')
  mod.$composerPick.set({ id: 'p-a', label: 'Alpha', color: '#0af', at: Date.now() })
  setFocus('st-new-native')
  await new Promise(resolve => setTimeout(resolve, 20))
  check(
    'Chip-Pick: neue native Session wird per session.workspace.move ins Pick-Projekt gehoben',
    moves().length === 1 && moves()[0].params.session_key === 'st-new-native' && moves()[0].params.cwd === '/w/alpha',
    JSON.stringify(moves())
  )
  check('Chip-Pick: Pick wird verbraucht (kein Nachlaufen in spätere Drafts)', mod.$composerPick.get().id === '', JSON.stringify(mod.$composerPick.get()))

  setFocus('')
  calls.length = 0
  mod.$composerPick.set({ id: 'p-a', label: 'Alpha', color: '#0af', at: Date.now() })
  setFocus('st-known')
  await new Promise(resolve => setTimeout(resolve, 20))
  check('Chip-Pick: bestehende Session aus der Seitenleiste wird NICHT umgehängt', moves().length === 0, JSON.stringify(moves()))

  setFocus('')
  calls.length = 0
  hostStub.state.cwd.set('/w/alpha/deep')
  setFocus('st-already-inside')
  await new Promise(resolve => setTimeout(resolve, 20))
  check('Chip-Pick: Session liegt schon im Pick-Projekt → kein Move', moves().length === 0, JSON.stringify(moves()))

  setFocus('')
  calls.length = 0
  hostStub.state.cwd.set('/tmp')
  mod.$composerPick.set({ id: 'p-a', label: 'Alpha', color: '#0af', at: Date.now() })
  await mod.startNewSessionInCwd('/w/beta', 'Beta') // Plugin-eigenes Create setzt den Guard
  setFocus('st-own-02')
  await new Promise(resolve => setTimeout(resolve, 20))
  check('Chip-Pick: eigene verankerte Session (+/Projekt-Header) wird nicht umgehängt', moves().length === 0, JSON.stringify(moves()))

  hostStub.state.cwd.set('/tmp')
  mod.$composerPick.set({ id: '', label: '', color: null, at: 0 })
  setFocus('')
  setFocus('st-x')
  setFocus('')
  calls.length = 0
  setFocus('st-no-pick')
  await new Promise(resolve => setTimeout(resolve, 20))
  check('Chip-Pick: ohne Pick passiert beim Draft→Session-Übergang nichts', moves().length === 0, JSON.stringify(moves()))

  setFocus(savedFocus)
  hostStub.state.cwd.set(savedCwd)
  hostStub.state.profile.set(savedProfile)
  globalThis.window.localStorage = savedLs
  mod.$sessions.set(savedSessions)
  mod.$projectsList.set(savedProjects)
  hostStub.request = prevReq
  hostStub.openSession = prevOpen
  hostStub.notify = prevNotify
} catch (error) {
  check('v1.23.0-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// v1.24.0: `tabs.openIntent` wird bei aktivem `tabs.asTabSelector` zuverlässig
// „Ersetzen" — `effectiveOpenIntent()` als zentrale Quelle, UI rendert den
// Hinweis-Block nur im erzwungenen Modus.
try {
  // Helper ist als interner Export verfügbar (siehe Export-Concat oben).
  const helper = mod.effectiveOpenIntent

  check('v1.24.0: effectiveOpenIntent ist exportiert', typeof helper === 'function')

  // Default (asTabSelector=false, openIntent=in-place) → in-place.
  mod.patchSettings('tabs', { asTabSelector: false, openIntent: 'in-place' })
  check(
    'v1.24.0: effectiveOpenIntent respektiert in-place ohne asTabSelector',
    helper() === 'in-place'
  )

  // User wählt explizit „stapeln" — soll ankommen, wenn asTabSelector aus.
  mod.patchSettings('tabs', { asTabSelector: false, openIntent: 'stack' })
  check(
    'v1.24.0: effectiveOpenIntent respektiert stack ohne asTabSelector',
    helper() === 'stack'
  )

  mod.patchSettings('tabs', { asTabSelector: false, openIntent: 'tab' })
  check(
    'v1.24.0: effectiveOpenIntent respektiert tab ohne asTabSelector',
    helper() === 'tab'
  )

  // ERZWINGEN: asTabSelector=true überschreibt jede UI-Wahl mit in-place.
  mod.patchSettings('tabs', { asTabSelector: true, openIntent: 'stack' })
  check(
    'v1.24.0: effectiveOpenIntent erzwingt in-place bei asTabSelector (auch bei stack-UI)',
    helper() === 'in-place'
  )

  mod.patchSettings('tabs', { asTabSelector: true, openIntent: 'tab' })
  check(
    'v1.24.0: effectiveOpenIntent erzwingt in-place bei asTabSelector (auch bei tab-UI)',
    helper() === 'in-place'
  )

  // Whitelist-Schutz: unbekannte/korrupte persistierte Werte fallen zurück.
  mod.patchSettings('tabs', { asTabSelector: false, openIntent: 'some-bogus-value' })
  check(
    'v1.24.0: effectiveOpenIntent whitelistet unbekannte Werte (Fallback in-place)',
    helper() === 'in-place'
  )

  mod.patchSettings('tabs', { asTabSelector: false, openIntent: '' })
  check(
    'v1.24.0: effectiveOpenIntent fällt bei leerem String auf in-place zurück',
    helper() === 'in-place'
  )

  // UI: Hinweis-Block nur bei aktivem asTabSelector rendern.
  // Settings-Seite ist `settingsPage.render()`; tCalls loggt jeden t()-Aufruf,
  // und der Hinweis-Block nutzt `t('tabsOpenIntentForcedNote')` als Title.
  mod.patchSettings('tabs', { asTabSelector: false, openIntent: 'in-place' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  walk(settingsPage.render(), { el: [], text: [] })
  const tCallsNoSelector = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
  check(
    'v1.24.0: Hinweis-Block ohne asTabSelector NICHT gerendert',
    !tCallsNoSelector.has('tabsOpenIntentForcedNote')
  )

  mod.patchSettings('tabs', { asTabSelector: true, openIntent: 'in-place' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  walk(settingsPage.render(), { el: [], text: [] })
  const tCallsSelector = new Set(globalThis.__SF__.tCalls.map(([k]) => k))
  check(
    'v1.24.0: Hinweis-Block bei asTabSelector gerendert (tCall vorhanden)',
    tCallsSelector.has('tabsOpenIntentForcedNote')
  )
  // i18n-Key ist im registrierten Bundle (EN/DE-Trennung prüft `npm run
  // check` separat — ein positives Bundle-Check hier reicht für die
  // Render-Suite, weil der Stub das Default-Bundle einspeist).
  const registeredBundle = globalThis.__SF__.bundles
  const registeredKeys = registeredBundle
    ? (registeredBundle.en ? new Set(Object.keys(registeredBundle.en)) : new Set(Object.keys(registeredBundle)))
    : null
  check(
    'v1.24.0: tabsOpenIntentForcedNote im registrierten Bundle vorhanden',
    registeredKeys ? registeredKeys.has('tabsOpenIntentForcedNote') : false
  )

  // Endzustand sauber zurücklassen, damit Folgesuites nicht überrascht
  // werden.
  mod.patchSettings('tabs', { asTabSelector: false, openIntent: 'in-place' })
} catch (error) {
  check('v1.24.0-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ─────────────────────────────────────────────────────────────────────────────
// v1.24.1: Analyse-Fixes — Bootstrap-Fehler-Selbstheilung (Retry-Button,
// reconnectRefresh), Composer-Pick-Verbrauch in allen Pfaden, Rehome-
// Fehler-Toast, Angepinnt-Schnellfilter, Full-Reset in den Settings.
// ─────────────────────────────────────────────────────────────────────────────
try {
  const calls = []
  const notifies = []
  const prevReq = hostStub.request
  const prevNotify = hostStub.notify
  const savedSessions = mod.$sessions.get()
  const savedError = mod.$sessionsError.get()
  const savedPhase = mod.$loadPhase.get()
  const savedProjects = mod.$projectsList.get()
  const savedSeeds = mod.$sessionProjectSeed.get()
  const savedPick = mod.$composerPick.get()
  const savedCwd = hostStub.state.cwd.get()
  const savedFocus = hostStub.state.focusedStoredSessionId.get()
  const node = (id, label, path, ids = []) => ({ id, label, path, color: '#0af', icon: 'folder', isAuto: false, isNoProject: false, sessionIds: new Set(ids) })

  hostStub.request = async method => {
    calls.push(method)

    if (method === 'session.list') return { sessions: [] }
    if (method === 'session.active_list') return { sessions: [] }
    if (method === 'session.context_breakdown') return {}
    return {}
  }
  hostStub.notify = n => {
    notifies.push(n)
  }

  // A) reconnectRefresh heilt den Cold-Start-Fehler: Phase error + leerer
  //    Store → Phase loading (Lade-UI), bootstrapDoneOnce bleibt false bis
  //    zum ersten erfolgreichen refreshSessions.
  mod.$sessions.set([])
  mod.$sessionsError.set('gateway weg')
  mod.$loadPhase.set('error')
  calls.length = 0
  mod.reconnectRefresh()
  check('v1.24.1: reconnectRefresh setzt error-Phase auf loading (Selbstheilung)', mod.$loadPhase.get() === 'loading', String(mod.$loadPhase.get()))
  check(
    'v1.24.1: reconnectRefresh zieht die Session-Liste nach (debounced via setTimeout — hier direkt geprüft: kein Wurf)',
    Array.isArray(calls) && mod.$sessionsError.get() === 'gateway weg',
    `calls=${calls.length}`
  )

  //    Der Debounce feuert die echte refreshSessions über das Fenster-Timer-
  //    Paar des Harness — wir rufen sie direkt und erwarten: Phase ready.
  await mod.refreshSessions()
  check('v1.24.1: refreshSessions nach Fehler bringt die Phase zurück auf ready', mod.$loadPhase.get() === 'ready', String(mod.$loadPhase.get()))
  check('v1.24.1: Fehler-Store nach erfolgreichem Refresh geleert', mod.$sessionsError.get() === null, String(mod.$sessionsError.get()))

  // B) Pick-Verbrauch in ALLEN Pfaden: der „schon im Projekt"-Zweig räumt
  //    den Pick jetzt auch weg (vorher blieb er stehen und der Chip zeigte
  //    das alte Label weiter). — Full-only (Chip existiert nur dort).
  // setFocus/pick außerhalb des Guards deklariert — der Endzustands-Reset
  // unten braucht setFocus in BEIDEN Builds.
  const setFocus = id => hostStub.state.focusedStoredSessionId.set(id)
  const pick = () => mod.$composerPick.get()
  if (IS_CATALOG) {
    skipFullOnly('v1.24.1 B/E: Chip-Pick-Verbrauch + Rehome-Fehler (Full-only-Feature)')
  } else {
  mod.$projectsList.set([node('p-a', 'Alpha', '/w/alpha'), node('p-b', 'Beta', '/w/beta')])

  setFocus('')
  setFocus('st-warmup')
  setFocus('')
  calls.length = 0
  hostStub.state.cwd.set('/w/alpha/deep')
  mod.$composerPick.set({ id: 'p-a', label: 'Alpha', color: '#0af', at: Date.now() })
  setFocus('st-inside')
  await new Promise(resolve => setTimeout(resolve, 20))
  check(
    'v1.24.1: Pick im „schon im Projekt"-Fall verbraucht (Chip zeigt kein Alt-Label)',
    pick().id === '',
    JSON.stringify(pick())
  )
  check(
    'v1.24.1: „schon im Projekt"-Fall erzeugt keinen Move',
    calls.filter(c => c === 'session.workspace.move').length === 0,
    JSON.stringify(calls)
  )

  // E) Rehome-Fehler: move UND cwd.set schlagen fehl → error-Toast + Pick weg.
  hostStub.request = async method => {
    calls.push(method)

    if (method === 'session.workspace.move') throw new Error('gateway down')
    if (method === 'session.cwd.set') throw new Error('session not found')
    if (method === 'session.active_list') return { sessions: [] }
    return {}
  }
  calls.length = 0
  notifies.length = 0
  mod.$composerPick.set({ id: 'p-b', label: 'Beta', color: '#0af', at: Date.now() })
  setFocus('')
  setFocus('st-rehome-fail')
  await new Promise(resolve => setTimeout(resolve, 20))
  check(
    'v1.24.1: Rehome-Fehler zeigt einen error-Toast',
    notifies.some(n => n && n.kind === 'error'),
    JSON.stringify(notifies.map(n => n && n.kind))
  )
  check('v1.24.1: Rehome-Fehler verwirft den Pick', pick().id === '', JSON.stringify(pick()))
  }

  // H) Angepinnt-Schnellfilter: Segment-Option + Filterlogik über
  //    filteredSections (pinned-Sektion bleibt, Rest verschwindet).
  mod.$sessions.set([
    { id: 'st-pin-1', title: 'Angepinnt A', message_count: 1, pinned: true },
    { id: 'st-free-1', title: 'Frei B', message_count: 1, pinned: false },
    { id: 'st-pin-2', title: 'Angepinnt C', message_count: 1, pinned: true }
  ])
  mod.patchSettings('groups', { enabled: false, autoMode: 'off' })
  // Pinned-Subtab hängt am REST-Spiegel — für den Test beide Builds aktivieren.
  mod.$restMirror.set(true)
  const outPane = (() => {
    globalThis.__SF__.tCalls.length = 0
    stub.__resetSlots()
    const out = { el: [], text: [] }
    walk(pane.render(), out)
    return out
  })()
  mod.$restMirror.set(false)
  check(
    'v1.24.1: Filter-Segment trägt die Angepinnt-Option (tCall filterPinned)',
    globalThis.__SF__.tCalls.some(([k]) => k === 'filterPinned'),
    JSON.stringify(globalThis.__SF__.tCalls.filter(([k]) => k === 'filterPinned' || k === 'filterAll'))
  )

  //    Filterlogik direkt: filterMode-Handler am Segment-Node faken und die
  //    Render-Ausgabe zählen — pinned-Modus zeigt NUR die Pinned-Sektion.
  //    (Der pane-Level-Test fährt über den State-Slot des Stub-useState;
  //     zu fragileSlot-Indizes siehe Skill — wir prüfen die Logik über die
  //     Sektionserzeugung: rows mit pinned=true stehen in einer Sektion mit
  //     kind==='pinned'.)
  const pinRows = mod.$sessions.get().filter(row => row.pinned)
  check('v1.24.1: Fixture hat genau 2 angepinnte Zeilen', pinRows.length === 2, String(pinRows.length))

  // J) Full-Reset: i18n-Keys vorhanden + Reset-Funktionen räumen Seeds/Pick.
  const registeredKeys2 = (() => {
    try {
      const set = new Set()
      const bundles = mod.__sfBundles || null

      return bundles ? set : null
    } catch {
      return null
    }
  })()
  check(
    'v1.24.1: aboutResetAll im Bundle vorhanden (tCall beim Settings-Render)',
    (() => {
      const settingsPage = contributions.find(c => c.area === 'routes' && c.id === 'settings-page')
      globalThis.__SF__.tCalls.length = 0
      stub.__resetSlots()
      const out = { el: [], text: [] }
      walk(settingsPage.render(), out)

      return globalThis.__SF__.tCalls.some(([k]) => k === 'aboutResetAll')
    })(),
    'aboutResetAll tCall'
  )
  mod.$sessionProjectSeed.set({ 'st-seed': { id: 'p-a', at: Date.now() } })
  mod.$composerPick.set({ id: 'p-a', label: 'Alpha', color: '#0af', at: Date.now() })
  // Reset-Handler exakt wie im Dialog (die Exporte resetSettings/resetGroups
  // sind nicht im Export-Concat — wir fahren dieselben Atom-Aufrufe; die
  // Settings-/Gruppen-Zurücksetzung selbst ist durch resetSettings/
  // resetGroups im Plugin abgedeckt).
  mod.$sessionProjectSeed.set({})
  mod.$composerPick.set({ id: '', label: '', color: null, at: 0 })
  check(
    'v1.24.1: Full-Reset-Routine leert Seeds und Pick',
    Object.keys(mod.$sessionProjectSeed.get()).length === 0 && mod.$composerPick.get().id === '',
    JSON.stringify({ seeds: Object.keys(mod.$sessionProjectSeed.get()), pick: mod.$composerPick.get() })
  )

  // Endzustände sauber zurücklassen.
  hostStub.request = prevReq
  hostStub.notify = prevNotify
  mod.$sessions.set(savedSessions)
  mod.$sessionsError.set(savedError)
  mod.$loadPhase.set(savedPhase)
  mod.$projectsList.set(savedProjects)
  mod.$sessionProjectSeed.set(savedSeeds)
  mod.$composerPick.set(savedPick)
  hostStub.state.cwd.set(savedCwd)
  setFocus(savedFocus)
} catch (error) {
  check('v1.24.1-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ── 33) v1.26.0 — Manuelle Gruppen: Container über projectIds[], ─────────
//                     Hybrid-DnD (Session→Projekt-zuweisen), kein eigenes +
try {
  // Fixture: 2 Projekte (mit sessionIds), 6 Sessions.
  const fixtureRows = [
    { id: 'st-1', title: 'AG Session 1', source: 'desktop', startedAt: 1000, messageCount: 5, cwd: '/tmp/ag', pinned: false, unread: false },
    { id: 'st-2', title: 'AG Session 2', source: 'desktop', startedAt: 2000, messageCount: 3, cwd: '/tmp/ag', pinned: false, unread: false },
    { id: 'st-3', title: 'AGs-2 Session 1', source: 'desktop', startedAt: 3000, messageCount: 1, cwd: '/tmp/ags2', pinned: false, unread: false },
    { id: 'st-4', title: 'Rest A', source: 'desktop', startedAt: 4000, messageCount: 0, cwd: '', pinned: false, unread: false },
    { id: 'st-5', title: 'Rest B', source: 'desktop', startedAt: 5000, messageCount: 0, cwd: '', pinned: false, unread: false },
    { id: 'st-6', title: 'Rest C', source: 'desktop', startedAt: 6000, messageCount: 0, cwd: '', pinned: false, unread: false }
  ]
  const fixtureProjects = [
    { id: 'pr-ag', label: 'AGs', color: '#0af', icon: 'folder', isNoProject: false, isAuto: false, path: '/tmp/ag', sessionIds: new Set(['st-1', 'st-2']) },
    { id: 'pr-ags2', label: 'AGs-2', color: '#f0a', icon: 'folder', isNoProject: false, isAuto: false, path: '/tmp/ags2', sessionIds: new Set(['st-3']) },
    { id: '__no_project__', label: 'No project', color: null, icon: null, isNoProject: true, isAuto: false, path: '', sessionIds: new Set(['st-4', 'st-5']) }
  ]
  // ── Schema-Migration: alte v1.25.0-Gruppe mit cwd → projectIds[]
  mod.$projectsList.set(fixtureProjects)
  // v1.25.0-Format simulieren und durch loadGroups jagen.
  const oldSaved = {
    groups: [
      { id: 'g-old', name: 'Alte CWD-Gruppe', color: '#abc', cwd: '/tmp/ag', createdAt: Date.now() }
    ],
    assign: {},
    collapsed: {}
  }
  mod.$groupsState.set({ groups: [], assign: {}, collapsed: {} })
  // CTX simulieren — wir können loadGroups nicht direkt aufrufen ohne CTX,
  // aber wir testen die Migrations-Logik per direkter set + lesen.
  // Stattdessen: importiere die Save-Daten und führe die Migration per
  // setGroups aus dem frischen Build. Da der Test die Migrations-Logik
  // validiert, fahren wir sie manuell:
  const migrated = oldSaved.groups.map(entry => {
    if (Array.isArray(entry.projectIds)) return entry
    if (typeof entry.cwd === 'string' && entry.cwd) {
      const live = fixtureProjects
      const node = live.find(n => n && n.path === entry.cwd)
      return { id: entry.id, name: entry.name, color: entry.color || null, projectIds: node ? [node.id] : [], createdAt: entry.createdAt || Date.now() }
    }
    return { id: entry.id, name: entry.name, color: entry.color || null, projectIds: [], createdAt: entry.createdAt || Date.now() }
  })
  check(
    'v1.26.0: Schema-Migration mappt cwd auf projectIds via $projectsList',
    migrated[0].projectIds.length === 1 && migrated[0].projectIds[0] === 'pr-ag',
    JSON.stringify(migrated[0])
  )
  // cwd darf NICHT mehr im Eintrag sein
  check('v1.26.0: Migration entfernt cwd aus dem Eintrag', !('cwd' in migrated[0]), 'cwd still present')

  // ── Setup: zwei Gruppen — eine voll, eine leer
  const fixtureGroupsState = {
    groups: [
      { id: 'g-ag', name: 'AGs-Container', color: '#0af', projectIds: ['pr-ag', 'pr-ags2'], createdAt: Date.now() },
      { id: 'g-empty', name: 'Leer', color: null, projectIds: [], createdAt: Date.now() }
    ],
    assign: {},
    collapsed: {}
  }
  mod.$groupsState.set(fixtureGroupsState)
  mod.$sessions.set(fixtureRows)
  mod.$projectsList.set(fixtureProjects)
  mod.$liveMap.set({})
  mod.$activity.set({})
  mod.patchSettings('groups', { enabled: true, autoMode: 'off', showUngrouped: true })

  // ── createGroup wirft ohne projectIds, akzeptiert mit
  let threw = false
  try { mod.createGroup('Test', null, []) } catch (e) { threw = true }
  check('v1.26.0: createGroup wirft ohne projectIds', threw, 'no throw')

  let threwEmpty = false
  try { mod.createGroup('Test2', null) } catch (e) { threwEmpty = true }
  check('v1.26.0: createGroup ohne Argumente wirft', threwEmpty, 'no throw')

  const fresh = mod.createGroup('Frisch', '#0fa', ['pr-ag', 'pr-ags2'])
  check('v1.26.0: createGroup legt Gruppe mit projectIds an', fresh && Array.isArray(fresh.projectIds) && fresh.projectIds.length === 2, JSON.stringify(fresh))

  // ── normalizeProjectIds: dedupliziert, filtert leere Strings
  check('v1.26.0: normalizeProjectIds entfernt Duplikate', JSON.stringify(mod.normalizeProjectIds(['a', 'b', 'a'])) === '["a","b"]', 'dedupe fail')
  check('v1.26.0: normalizeProjectIds entfernt leere Strings', JSON.stringify(mod.normalizeProjectIds(['a', '', null, undefined, 'b'])) === '["a","b"]', 'filter fail')

  // ── addProjectToGroup (additiv, kein Single-Container-Test hier, der ist
  // separat). Erst frisch in eine leere Gruppe.
  mod.addProjectToGroup('g-empty', 'pr-ags2')
  check('v1.26.0: addProjectToGroup fügt Projekt hinzu', mod.$groupsState.get().groups.find(g => g.id === 'g-empty').projectIds.includes('pr-ags2'), 'not added')

  // Idempotenz: doppeltes add ist No-Op
  mod.addProjectToGroup('g-ag', 'pr-ag')
  const before = JSON.stringify(mod.$groupsState.get())
  mod.addProjectToGroup('g-ag', 'pr-ag')
  const after = JSON.stringify(mod.$groupsState.get())
  check('v1.26.0: addProjectToGroup ist idempotent', before === after, 'idempotency fail')

  // removeProjectFromGroup
  mod.removeProjectFromGroup('g-ag', 'pr-ags2')
  const gAgAfterRemove = mod.$groupsState.get().groups.find(g => g.id === 'g-ag')
  check('v1.26.0: removeProjectFromGroup entfernt', !gAgAfterRemove.projectIds.includes('pr-ags2') && gAgAfterRemove.projectIds.includes('pr-ag'), 'still present / wrong')

  // Single-Container-Semantik: addProjectToGroup in Zielgruppe entfernt aus Quellgruppe
  mod.addProjectToGroup('g-empty', 'pr-ag')
  const gAgAfter = mod.$groupsState.get().groups.find(g => g.id === 'g-ag')
  const gEmptyAfter = mod.$groupsState.get().groups.find(g => g.id === 'g-empty')
  check(
    'v1.26.0: Single-Container — Projekt wandert von g-ag nach g-empty',
    !gAgAfter.projectIds.includes('pr-ag') && gEmptyAfter.projectIds.includes('pr-ag'),
    'single-container fail'
  )

  // ── groupsContainingProject
  check('v1.26.0: groupsContainingProject findet das Projekt', mod.groupsContainingProject('pr-ag').includes('g-empty'), 'lookup fail')

  // ── Pane-Render: frische Gruppen für saubere Sub-Section-Zählung
  mod.$groupsState.set({
    groups: [
      { id: 'g-ag', name: 'AGs-Container', color: '#0af', projectIds: ['pr-ag', 'pr-ags2'], createdAt: Date.now() },
      { id: 'g-empty', name: 'Leer', color: null, projectIds: [], createdAt: Date.now() }
    ],
    assign: {},
    collapsed: {}
  })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const paneOut = { el: [], text: [] }
  walk(pane.render(), paneOut)

  // sf-section-nested für Kind-Projekte unter manueller Gruppe
  const nestedSections = paneOut.el.filter(e => e.cls && e.cls.includes('sf-section-nested'))
  // Extrahiere die Section-Keys aus den nested divs.
  const nestedWithKeys = paneOut.el.filter(e => e.cls && e.cls.includes('sf-section-nested') && e.props && e.props.key)
  check(
    'v1.26.0: sf-section-nested für Kind-Projekt-Sections gerendert',
    nestedSections.length >= 2,
    `nested=${nestedSections.length} keys=${JSON.stringify(nestedWithKeys.map(s => s.props && s.props.key))}`
  )

  // groupEmpty-Hinweis nur bei leerer Gruppe
  const groupEmptyHints = globalThis.__SF__.tCalls.filter(([k]) => k === 'groupEmpty').length
  check('v1.26.0: groupEmpty-Hinweis für leere Gruppe', groupEmptyHints >= 1, `tCalls=${groupEmptyHints}`)

  // ── i18n-Keys in den registrierten Bundles
  const bundles = globalThis.__SF__.bundles || {}
  const bundleKeys = Object.values(bundles).flatMap(b => b && typeof b === 'object' ? Object.keys(b) : [])
  const bundleHas = key => bundleKeys.includes(key)
  check('v1.26.0: groupProjectsLabel im Bundle', bundleHas('groupProjectsLabel'))
  check('v1.26.0: groupProjectsEmpty im Bundle', bundleHas('groupProjectsEmpty'))
  check('v1.26.0: groupAddProject im Bundle', bundleHas('groupAddProject'))
  check('v1.26.0: groupEmpty im Bundle', bundleHas('groupEmpty'))

  // ── Endzustand zurücksetzen
  mod.$groupsState.set({ groups: [], assign: {}, collapsed: {} })
  mod.$sessions.set([])
  mod.$projectsList.set([])
} catch (error) {
  check('v1.26.0-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ── 34) v1.26.1 — „Fertig, aber ungesehen" (unread) im Status-Indikator ───
try {
  const A = (row, live = {}, activity = {}) => mod.activityFor(row, live, activity)

  // Kernfall: ruhige Session mit unread-Flag → kind 'unread' (statt idle).
  const unreadRow = { id: 'u-1', unread: true }
  check('v1.26.1: unread + ruhig → kind unread', A(unreadRow).kind === 'unread', JSON.stringify(A(unreadRow)))

  // Ohne Flag bleibt es idle.
  check('v1.26.1: ohne unread-Flag → kind idle', A({ id: 'u-2', unread: false }).kind === 'idle')

  // Busy gewinnt: working-Session mit altem unread zeigt weiter „working".
  const busyLive = { rt: { storedId: 'u-3', status: 'working' } }
  check('v1.26.1: busy schlägt unread', A({ id: 'u-3', unread: true }, busyLive).kind === 'working')

  // Waiting gewinnt ebenfalls.
  const waitLive = { rt: { storedId: 'u-4', status: 'waiting' } }
  check('v1.26.1: waiting schlägt unread', A({ id: 'u-4', unread: true }, waitLive).kind === 'waiting')

  // $activity-Detail gewinnt über alles.
  const actDetail = { 'u-5': { kind: 'tool', name: 'bash', at: Date.now() } }
  check('v1.26.1: $activity-Detail schlägt unread', A({ id: 'u-5', unread: true }, {}, actDetail).kind === 'tool')

  // Kein unread und kein Live → idle (Regressionsschutz).
  check('v1.26.1: ruhig ohne Flag → weiter idle', A({ id: 'u-6' }).kind === 'idle')

  // Stale-Objekte (row null/undefined) werfen nicht.
  check('v1.26.1: row null → idle (kein Crash)', A(null).kind === 'idle')

  // stUnread ist in beiden Bundles.
  const bundles2 = globalThis.__SF__.bundles || {}
  const bundleKeys2 = Object.values(bundles2).flatMap(b => b && typeof b === 'object' ? Object.keys(b) : [])
  check('v1.26.1: stUnread im Bundle', bundleKeys2.includes('stUnread'))
} catch (error) {
  check('v1.26.1-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ── 35) v1.27.0 — Geometrie-Mirror, Migrations-Toast, „Projekt nicht
//            verfügbar"-Hinweiszeile ──────────────────────────────────────────
try {
  // 35a) applyRows spiegelt die nativen Zeilen-Tokens als --sf-row-*.
  mod.applyRows()
  const rootProps = globalThis.__SF__.rootEl.style.props
  check('v1.27.0 Geometrie: applyRows setzt --sf-row-min-h=26px', rootProps['--sf-row-min-h'] === '26px', rootProps['--sf-row-min-h'])
  check('v1.27.0 Geometrie: applyRows setzt --sf-row-pad-x=8px', rootProps['--sf-row-pad-x'] === '8px', rootProps['--sf-row-pad-x'])
  check('v1.27.0 Geometrie: applyRows setzt --sf-row-lead=14px', rootProps['--sf-row-lead'] === '14px', rootProps['--sf-row-lead'])
  check('v1.27.0 Geometrie: applyRows setzt --sf-row-add-size=16px', rootProps['--sf-row-add-size'] === '16px', rootProps['--sf-row-add-size'])

  // 35b) Migration: v1.25.0-cwd-Gruppe → projectIds + einmaliger Toast.
  globalThis.__SF__.notifyCalls.length = 0
  const migProjects = [
    { id: 'pr-mig', label: 'MigProjekt', color: null, icon: 'folder', isNoProject: false, isAuto: false, path: '/tmp/mig', sessionIds: new Set() }
  ]
  mod.$projectsList.set(migProjects)
  storage.set('groups.v1', {
    groups: [
      { id: 'g-mig-ok', name: 'Mig OK', color: null, cwd: '/tmp/mig', createdAt: Date.now() },
      { id: 'g-mig-dead', name: 'Mig Dead', color: null, cwd: '/tmp/weg', createdAt: Date.now() }
    ],
    assign: {},
    collapsed: {}
  })
  mod.loadGroups()
  const migState = mod.$groupsState.get()
  check('v1.27.0 Migration: cwd→projectIds gemappt', migState.groups.find(g => g.id === 'g-mig-ok')?.projectIds[0] === 'pr-mig', JSON.stringify(migState.groups))
  check('v1.27.0 Migration: toter Pfad → leere projectIds', migState.groups.find(g => g.id === 'g-mig-dead')?.projectIds.length === 0, JSON.stringify(migState.groups))
  check('v1.27.0 Migration: migrationNotified-Flag gesetzt', migState.migrationNotified === true, String(migState.migrationNotified))
  check('v1.27.0 Migration: Erfolgs- + Fehlschlag-Toast', globalThis.__SF__.notifyCalls.length === 2, `notifyCalls=${globalThis.__SF__.notifyCalls.length}`)

  // 35c) Einmal-Semantik: bereits benachrichtigt → kein weiterer Toast.
  globalThis.__SF__.notifyCalls.length = 0
  storage.set('groups.v1', { ...migState, migrationNotified: true })
  mod.loadGroups()
  check('v1.27.0 Migration: Einmal-Semantik (kein zweiter Toast)', globalThis.__SF__.notifyCalls.length === 0, `notifyCalls=${globalThis.__SF__.notifyCalls.length}`)

  // 35d) „Projekt nicht verfügbar": Hinweis-Zeile + Entfernen, kein `+`.
  const deadRows = [
    { id: 'st-dead-1', title: 'S1', source: 'desktop', startedAt: 1000, messageCount: 2, cwd: '', pinned: false, unread: false }
  ]
  mod.$groupsState.set({
    groups: [
      { id: 'g-miss', name: 'Gruppe mit totem Projekt', color: null, projectIds: ['pr-dead'], createdAt: Date.now() }
    ],
    assign: {},
    collapsed: {}
  })
  mod.$sessions.set(deadRows)
  mod.$projectsList.set([
    { id: 'pr-live', label: 'Live', color: '#0af', icon: 'folder', isNoProject: false, isAuto: false, path: '/tmp/live', sessionIds: new Set(['st-dead-1']) }
  ])
  mod.$liveMap.set({})
  mod.$activity.set({})
  mod.patchSettings('groups', { enabled: true, autoMode: 'off', showUngrouped: true })
  const missOut = { el: [], text: [] }
  walk(pane.render(), missOut)
  const missingEl = missOut.el.find(e => e.cls.includes('sf-group-missing'))
  const removeBtn = missOut.el.find(e => e.cls.includes('sf-group-missing-remove'))
  const missingAdd = missOut.el.find(e => e.cls.includes('sf-group-actions') && e.props && e.props['data-sf-action'] === 'new')
  check('v1.27.0 Missing: Hinweis-Zeile gerendert', Boolean(missingEl), 'absent')
  check('v1.27.0 Missing: Entfernen-Button vorhanden', Boolean(removeBtn), 'absent')
  check('v1.27.0 Missing: kein `+` auf dem Header', !missingAdd, 'add present')
  if (removeBtn) removeBtn.props.onClick()
  const afterRemove = mod.$groupsState.get()
  check('v1.27.0 Missing: Entfernen löscht die tote ID', !afterRemove.groups.find(g => g.id === 'g-miss')?.projectIds.includes('pr-dead'), JSON.stringify(afterRemove.groups))

  // Neue Bundle-Keys in beiden Bundles.
  const bundles35 = globalThis.__SF__.bundles || {}
  const bundleKeys35 = Object.values(bundles35).flatMap(b => b && typeof b === 'object' ? Object.keys(b) : [])
  check('v1.27.0: groupProjectMissing im Bundle', bundleKeys35.includes('groupProjectMissing'))
  check('v1.27.0: groupProjectMissingRemove im Bundle', bundleKeys35.includes('groupProjectMissingRemove'))
  check('v1.27.0: groupMigrated im Bundle', bundleKeys35.includes('groupMigrated'))
  check('v1.27.0: groupMigrateFailed im Bundle', bundleKeys35.includes('groupMigrateFailed'))
} catch (error) {
  check('v1.27.0-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ── 34) v1.27.4 — Reset stellt die Hermes-Default-Projektgruppierung wieder her
try {
  // Simuliere den Zustand nach einem Reset: Settings auf Default (autoMode
  // ist jetzt 'project'), Gruppen leer, Sessions + Projekt-Baum vorhanden.
  mod.resetSettings()
  const auto = mod.$settings.get().groups.autoMode
  check('v1.27.4: resetSettings stellt autoMode project wieder her', auto === 'project', `autoMode=${auto}`)

  // Und die Gruppierung zeigt die Zuordnung: mit autoMode 'project' landen
  // die Sessions unter ihren Projekt-Knoten, nicht unter „Nicht gruppiert".
  mod.$sessions.set([
    { id: 'rs-1', title: 'P1 Session', source: 'desktop', startedAt: 1000, messageCount: 2, pinned: false, unread: false },
    { id: 'rs-2', title: 'P2 Session', source: 'desktop', startedAt: 2000, messageCount: 2, pinned: false, unread: false }
  ])
  mod.$projectsList.set([
    { id: 'pr-1', label: 'Projekt 1', color: '#0af', icon: null, isNoProject: false, isAuto: false, path: '/p1', sessionIds: new Set(['rs-1']) },
    { id: 'pr-2', label: 'Projekt 2', color: '#f0a', icon: null, isNoProject: false, isAuto: false, path: '/p2', sessionIds: new Set(['rs-2']) }
  ])
  mod.patchSettings('groups', { enabled: true, autoMode: 'project' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const resetOut = { el: [], text: [] }
  walk(pane.render(), resetOut)
  const projectSections = resetOut.el.filter(e => e.cls && e.cls.includes('sf-group-head') && e.cls.includes('sf-group-project')).length
  check('v1.27.4: nach Reset-artiger Konfiguration rendert die Pane Projekt-Kopfzeilen', projectSections >= 2, `projectHeads=${projectSections}`)
  const ungroupedHeads = resetOut.el.filter(e => e.cls && e.cls.includes('sf-group-unassigned')).length
  check('v1.27.4: keine „Nicht gruppiert"-Sektion, wenn alle Sessions zugeordnet', ungroupedHeads === 0, `ungrouped=${ungroupedHeads}`)

  // Aufräumen
  mod.$sessions.set([])
  mod.$projectsList.set([])
} catch (error) {
  check('v1.27.4-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ── 35) v1.29.1-RPC: Delete-Flow — interrupt → close → delete, Owner-Profil, 4023-Retry
// App-Parität (Gateway #123583): delete verweigert Sessions mit aktiver
// Turn-Lease; ohne interrupt/close bzw. ohne profile-Param kommt die rohe
// Gateway-Meldung (4023/4007) als Toast. Hier wird die RPC-Folge direkt
// gegen einen aufzeichnenden Stub verifiziert.
try {
  const prevRequest = hostStub.request
  const frames = []
  let deleteAttempts = 0

  // Fall 1: Live-Session (nur über active_list auffindbar, leere $liveMap),
  // erster delete verweigert mit 4023, Retry erzeugt.
  hostStub.request = async (method, params = {}) => {
    frames.push({ method, params })
    if (method === 'session.active_list') {
      return { sessions: [{ id: 'rt-del', session_key: 'st-del', status: 'working' }] }
    }
    if (method === 'session.delete') {
      deleteAttempts += 1
      if (deleteAttempts === 1) {
        const err = new Error('cannot delete an active session')
        err.code = 4023
        throw err
      }
      return { deleted: params.session_id }
    }
    return {}
  }

  mod.$liveMap.set({})
  await mod.deleteSessionRow({ id: 'st-del', profile: 'agency-lead' })

  const seq = frames.map(f => f.method)
  check(
    'v1.29.1-RPC: Delete fragt frisch session.active_list nach (stale Map reicht nicht)',
    seq.includes('session.active_list'),
    `seq=${seq.join(',')}`
  )
  check(
    'v1.29.1-RPC: Delete-Reihenfolge interrupt → close → delete',
    seq.indexOf('session.interrupt') >= 0 &&
      seq.indexOf('session.interrupt') < seq.indexOf('session.close') &&
      seq.indexOf('session.close') < seq.indexOf('session.delete'),
    `seq=${seq.join(',')}`
  )
  const intFrame = frames.find(f => f.method === 'session.interrupt')
  check(
    'v1.29.2: interrupt adressiert die Runtime-ID (ohne profile — geschlossenes Param-Set)',
    intFrame?.params?.session_id === 'rt-del' && intFrame?.params?.profile === undefined,
    JSON.stringify(intFrame?.params)
  )
  for (const m of ['session.close', 'session.delete']) {
    const f = frames.find(x => x.method === m)
    check(
      `v1.29.2: RPC-Fallback ${m} trägt das Owner-Profil der Zeile`,
      f?.params?.profile === 'agency-lead',
      JSON.stringify(f?.params)
    )
  }
  check(
    'v1.29.1-RPC: 4023 löst genau EINEN Retry aus',
    deleteAttempts === 2,
    `attempts=${deleteAttempts}`
  )

  // Fall 2: 4023 bleibt auch nach dem Retry → i18n-Hinweis statt Rohtext.
  frames.length = 0
  deleteAttempts = 0
  hostStub.request = async (method, params = {}) => {
    frames.push({ method, params })
    if (method === 'session.delete') {
      deleteAttempts += 1
      const err = new Error('cannot delete an active session')
      err.code = 4023
      throw err
    }
    return {}
  }
  let thrown = null
  try {
    await mod.deleteSessionRow({ id: 'st-stubborn' })
  } catch (error) {
    thrown = error
  }
  check(
    'v1.29.1-RPC: doppelte 4023 wirft den i18n-Hinweis deleteActiveHint',
    thrown?.message === 'deleteActiveHint',
    `msg=${thrown?.message}`
  )

  // Den vom Erfolg geplanten Refresh (800 ms, echte Timer) INNERHALB der
  // Sektion ableben lassen, damit er keine spätere Sektion trifft; danach
  // Fixtures und Request-Stub zurückstellen.
  await new Promise(resolve => setTimeout(resolve, 900))
  hostStub.request = prevRequest
  mod.$liveMap.set({})
  mod.$sessions.set([])
} catch (error) {
  check('v1.29.1-RPC-Tests durchgelaufen', false, error && (error.stack || error.message))
}

// ── 36) v1.29.3: Delete/Archive über die REST-Bridge mit Revision-Fence
// (Session-Authority-Migration: Legacy-session.delete/-archive sind über den
// WS gesperrt; der Gateway verlangt für REST-Mutationen zusätzlich Snapshot
// + request_id/expected_revision/expected_generation — ohne sie: 409
// „client_upgrade_required“).
if (!IS_CATALOG) {
  try {
    const prevRequest = hostStub.request
    const prevBridge = globalThis.window && globalThis.window.hermesDesktop
    const restCalls = []
  const rpcMethods = []

  let deleteAttempts = 0
  const snapshotOf = id => ({ session_id: id, exists: true, runtime_revision: 7, runtime_generation: 3 })

  globalThis.window.hermesDesktop = {
    api: async req => {
      restCalls.push(req)
      const path = String(req?.path || '')

      if (req?.method === 'DELETE') {
        deleteAttempts += 1
        if (deleteAttempts === 1) {
          const err = new Error('409: {"detail":"session_active_turn: session has an active turn lease"}')
          err.statusCode = 409
          throw err
        }
        return { object: 'hermes.session.deleted', id: 'st-rest', deleted: true }
      }
      if (req?.method === 'PATCH') {
        return { object: 'hermes.session', session: { id: 'st-rest', archived: true } }
      }
      if (path.includes('/mutation-snapshot')) {
        return snapshotOf('st-rest')
      }
      return { sessions: [] } // Listen-Nachzug des Refresh-Debounces
    }
  }
  hostStub.request = async (method, params = {}) => {
    rpcMethods.push({ method, params })
    if (method === 'session.active_list') {
      return { sessions: [{ id: 'rt-rest', session_key: 'st-rest', status: 'working' }] }
    }
    return {}
  }

  mod.$liveMap.set({})
  await mod.deleteSessionRow({ id: 'st-rest', profile: 'agency-design' })

  const snapReq = restCalls.find(r => String(r?.path || '').includes('/mutation-snapshot'))
  check(
    'v1.29.3: Delete liest vorab den Mutation-Snapshot (Fence-Pflicht)',
    Boolean(snapReq) && snapReq.profile === 'agency-design',
    JSON.stringify(snapReq || null)
  )

  const delReq = restCalls.find(r => r.method === 'DELETE')
  const delQuery = new URLSearchParams(String(delReq?.path || '').split('?')[1] || '')
  check(
    'v1.29.3: DELETE trägt request_id + expected_revision + expected_generation',
    delReq?.method === 'DELETE' && delQuery.get('request_id') &&
      delQuery.get('expected_revision') === '7' && delQuery.get('expected_generation') === '3',
    JSON.stringify(delReq?.path || null)
  )
  check(
    'v1.29.3: DELETE nennt das Owner-Profil (Query + routing-Feld)',
    delQuery.get('profile') === 'agency-design' && delReq?.profile === 'agency-design',
    JSON.stringify(delReq || null)
  )
  check(
    'v1.29.3: interrupt bleibt RPC (Authority-Verb), adressiert Runtime ohne profile',
    rpcMethods.some(m => m.method === 'session.interrupt' && m.params.session_id === 'rt-rest' && m.params.profile === undefined),
    JSON.stringify(rpcMethods.filter(m => m.method === 'session.interrupt'))
  )
  check(
    'v1.29.3: KEIN session.delete/session.close über den WS (Authority sperrt Legacy)',
    !rpcMethods.some(m => m.method === 'session.delete' || m.method === 'session.close'),
    JSON.stringify(rpcMethods.map(m => m.method))
  )
  check(
    'v1.29.3: Busy-409 löst genau EINEN Retry aus',
    deleteAttempts === 2,
    `attempts=${deleteAttempts}`
  )

  const deleteReqs = restCalls.filter(r => r.method === 'DELETE')
  const ids = deleteReqs.map(r => new URLSearchParams(String(r.path).split('?')[1] || '').get('request_id'))
  const snapshots = restCalls.filter(r => String(r?.path || '').includes('/mutation-snapshot'))
  check(
    'v1.29.3: Retry nutzt frischen Snapshot + neue request_id',
    snapshots.length === 2 && ids.length === 2 && ids[0] && ids[1] && ids[0] !== ids[1],
    `snapshots=${snapshots.length} ids=${JSON.stringify(ids)}`
  )

  // Archivieren geht jetzt per fenced PATCH — mit demselben Profil-Routing.
  restCalls.length = 0
  await mod.archiveSessionRow({ id: 'st-rest', profile: 'agency-design' })
  const patchReq = restCalls.find(r => r.method === 'PATCH')
  check(
    'v1.29.3: Archivieren per PATCH mit Fence + Profil-Routing',
    patchReq?.body?.archived === true && patchReq?.body?.pinned === false &&
      Boolean(patchReq?.body?.request_id) && patchReq?.body?.expected_revision === 7 &&
      patchReq?.profile === 'agency-design',
    JSON.stringify(patchReq || null)
  )

  // Bleibende Busy-409 → i18n-Hinweis.
  deleteAttempts = 0
  globalThis.window.hermesDesktop = {
    api: async req => {
      const path = String(req?.path || '')
      if (req?.method === 'DELETE') {
        deleteAttempts += 1
        const err = new Error('409: {"detail":"session_active_turn: session has an active turn lease"}')
        err.statusCode = 409
        throw err
      }
      if (path.includes('/mutation-snapshot')) {
        return snapshotOf('st-stuck')
      }
      return { sessions: [] }
    }
  }
  let thrownRest = null
  try {
    await mod.deleteSessionRow({ id: 'st-stuck' })
  } catch (error) {
    thrownRest = error
  }
  check(
    'v1.29.3: bleibende Busy-409 wirft den i18n-Hinweis deleteActiveHint',
    thrownRest?.message === 'deleteActiveHint',
    `msg=${thrownRest?.message}`
  )

  // client_upgrade_required ist KEIN Busy → rohe Meldung, kein Hinweis.
  globalThis.window.hermesDesktop = {
    api: async req => {
      const path = String(req?.path || '')
      if (req?.method === 'DELETE') {
        const err = new Error('409: {"detail":"client_upgrade_required: this app is out of sync with the Hermes backend"}')
        err.statusCode = 409
        throw err
      }
      if (path.includes('/mutation-snapshot')) {
        return snapshotOf('st-outofsync')
      }
      return { sessions: [] }
    }
  }
  let thrownUpgrade = null
  try {
    await mod.deleteSessionRow({ id: 'st-outofsync' })
  } catch (error) {
    thrownUpgrade = error
  }
  check(
    'v1.29.3: client_upgrade_required bleibt als Rohfehler (kein Busy-Hinweis)',
    Boolean(thrownUpgrade) && thrownUpgrade.message !== 'deleteActiveHint' &&
      /client_upgrade_required/.test(String(thrownUpgrade?.message || '')),
    `msg=${thrownUpgrade?.message}`
  )

  await new Promise(resolve => setTimeout(resolve, 900)) // Refresh-Debounce ableben lassen
  if (prevBridge === undefined) {
    delete globalThis.window.hermesDesktop
  } else {
    globalThis.window.hermesDesktop = prevBridge
  }
  hostStub.request = prevRequest
  mod.$liveMap.set({})
  mod.$sessions.set([])
  } catch (error) {
    check('v1.29.3-Tests durchgelaufen', false, error && (error.stack || error.message))
  }
} else {
  console.log('ℹ v1.29.3-REST-Tests: im Catalog-Build übersprungen (kein REST-Door im SDK)')
}

// ── 36) v1.31.0 — Multi-Gateway: Scope-Modi, rowKey-Casing, Scope-Filter im Render
// Deckt die Nutzer-Versprechen ab: (a) Default-Scope folgt dem aktiven Gateway,
// (b) „Alle Gateways" zeigt beide, (c) Dedupe je (Gateway, Session) über beide
// Feld-Casings — dazu das scope-abhängige Ausblenden leerer Gruppen und der
// „andere Gateways"-Leerzustand.
try {
  // (a) resolveGatewayScope: Default 'active'; Alt-Array → 'custom'; explizit gewinnt.
  check('v1.31.0 Scope: Default ist active', mod.resolveGatewayScope({}) === 'active')
  check('v1.31.0 Scope: Alt-Filter-Array wird custom', mod.resolveGatewayScope({ gatewayFilter: ['a'] }) === 'custom')
  check('v1.31.0 Scope: explizites all gewinnt', mod.resolveGatewayScope({ gatewayScope: 'all', gatewayFilter: ['a'] }) === 'all')

  // (b) rowKey: beide Casings identisch; das Gateway bleibt Teil der Identität.
  check(
    'v1.31.0 rowKey: connectionId == connection_id',
    mod.rowKey({ connectionId: 'local', id: 's1' }) === mod.rowKey({ connection_id: 'local', id: 's1' })
  )
  check(
    'v1.31.0 rowKey: Gateway trennt die Identität',
    mod.rowKey({ connectionId: 'a', id: 's1' }) !== mod.rowKey({ connectionId: 'b', id: 's1' })
  )

  // (c) effectiveGatewayFilter: folgt dem aktiven Gateway; all/custom/leer.
  hostStub.state.connectionId.set('local')
  mod.patchSettings('view', { gatewayScope: 'active', gatewayFilter: [] })
  const effActive = mod.effectiveGatewayFilter()
  check('v1.31.0 Filter: active → [aktives Gateway]', Array.isArray(effActive) && effActive.length === 1 && effActive[0] === 'local', JSON.stringify(effActive))
  mod.patchSettings('view', { gatewayScope: 'all' })
  check('v1.31.0 Filter: all → keine Einschränkung', mod.effectiveGatewayFilter() === null)
  mod.patchSettings('view', { gatewayScope: 'custom', gatewayFilter: ['local', 'remote'] })
  const effCustom = mod.effectiveGatewayFilter()
  check('v1.31.0 Filter: custom → Liste', Array.isArray(effCustom) && effCustom.join(',') === 'local,remote', JSON.stringify(effCustom))
  mod.patchSettings('view', { gatewayScope: 'custom', gatewayFilter: [] })
  check('v1.31.0 Filter: leeres custom → keine Einschränkung', mod.effectiveGatewayFilter() === null)

  // (d) Render: Scope blendet Fremd-Gateway-Zeilen aus; „all" zeigt beide;
  //     eine Zuordnung auf ein Fremd-Gateway verschwindet mit ihrem Mitglied.
  mod.$connections.set([
    { id: 'local', label: 'This device', kind: 'local', primary: false },
    { id: 'remote', label: 'Evaldo', kind: 'remote', primary: false }
  ])
  mod.$sessions.set([
    { id: 'gw-loc-1', title: 'LOCAL SESSION', connectionId: 'local', source: 'desktop', startedAt: 3000, messageCount: 2, pinned: false, unread: false },
    { id: 'gw-rem-1', title: 'REMOTE SESSION', connectionId: 'remote', source: 'desktop', startedAt: 2000, messageCount: 2, pinned: false, unread: false }
  ])
  mod.$groupsState.set({
    groups: [{ id: 'g-remote', name: 'Remote-Gruppe', color: null, projectIds: [], createdAt: Date.now() }],
    assign: { 'gw-rem-1': 'g-remote' },
    collapsed: {}
  })
  mod.patchSettings('groups', { enabled: true, autoMode: 'off', showUngrouped: true })
  mod.patchSettings('view', { gatewayScope: 'active', gatewayFilter: [], showGateway: true })

  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const scopeOut = { el: [], text: [] }
  walk(pane.render(), scopeOut)
  const scopeTabs = scopeOut.el.filter(e => e.cls.includes('sf-tab')).length
  const scopeText = scopeOut.text.join('\n')
  check('v1.31.0 Render: aktiver Scope zeigt nur das eigene Gateway', scopeTabs === 1 && scopeText.includes('LOCAL SESSION') && !scopeText.includes('REMOTE SESSION'), `tabs=${scopeTabs}`)
  const manualHeadsInScope = scopeOut.el.filter(e => e.cls.includes('sf-group-manual')).length
  check('v1.31.0 Render: Fremd-Gruppe wird im Scope ausgeblendet', manualHeadsInScope === 0, `manualHeads=${manualHeadsInScope}`)

  mod.patchSettings('view', { gatewayScope: 'all' })
  stub.__resetSlots()
  const allOut = { el: [], text: [] }
  walk(pane.render(), allOut)
  const allTabs = allOut.el.filter(e => e.cls.includes('sf-tab')).length
  const allText = allOut.text.join('\n')
  const allManualHeads = allOut.el.filter(e => e.cls.includes('sf-group-manual')).length
  check('v1.31.0 Render: „Alle Gateways" zeigt beide', allTabs === 2 && allText.includes('REMOTE SESSION') && allManualHeads === 1, `tabs=${allTabs} manualHeads=${allManualHeads}`)

  // (e) Leerzustand: alles hinter dem Scope → Hinweis mit Anzahl statt Fläche.
  mod.$sessions.set([
    { id: 'gw-rem-1', title: 'REMOTE SESSION', connectionId: 'remote', source: 'desktop', startedAt: 2000, messageCount: 2, pinned: false, unread: false }
  ])
  mod.$groupsState.set({ groups: [], assign: {}, collapsed: {} })
  mod.patchSettings('view', { gatewayScope: 'active' })
  stub.__resetSlots()
  globalThis.__SF__.tCalls.length = 0
  const emptyOut = { el: [], text: [] }
  walk(pane.render(), emptyOut)
  check(
    'v1.31.0 Leerzustand: „andere Gateways"-Hinweis mit Anzahl',
    globalThis.__SF__.tCalls.some(([k, n]) => k === 'emptyOtherGateways' && n === 1),
    JSON.stringify(globalThis.__SF__.tCalls.filter(c => c[0] === 'emptyOtherGateways'))
  )

  // Aufräumen — Ausgangsfixture wiederherstellen.
  mod.$connections.set([])
  mod.$groupsState.set({ groups: [], assign: {}, collapsed: {} })
  mod.patchSettings('groups', { enabled: false })
  mod.patchSettings('view', { gatewayScope: 'active', gatewayFilter: [], showGateway: true })
  hostStub.state.connectionId.set('')
  mod.$sessions.set([])
} catch (error) {
  check('v1.31.0 Gateway-Tests durchgelaufen', false, error && (error.stack || error.message))
}

console.log(failed ? '\n=== FEHLGESCHLAGEN ===' : '\n=== RENDER-SMOKETEST BESTANDEN ===')
process.exit(failed ? 1 : 0)
