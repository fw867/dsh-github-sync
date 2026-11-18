/**
 * A conflicted row offers "use the upstream version", not "discard".
 *
 * Discarding a conflict to HEAD would silently pick one side, so the row's one
 * action for it is the upstream file. That action takes the same two clicks as a
 * discard — the confirmation appears under the row — and the command it sends is
 * `/github resolve --file <path>`.
 *
 * Run: node test/resolve-ui.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
globalThis.__DSH_TEST__ = true
const SOURCE = fs.readFileSync(path.join(HERE, '..', 'client.js'), 'utf8')

const EN = (() => {
  const start = SOURCE.indexOf('const EN = {')
  const open = SOURCE.indexOf('{', start)
  let depth = 0
  for (let i = open; i < SOURCE.length; i += 1) {
    if (SOURCE[i] === '{') depth += 1
    else if (SOURCE[i] === '}') {
      depth -= 1
      if (depth === 0) return new Function(`return (${SOURCE.slice(open, i + 1)})`)()
    }
  }
  throw new Error('EN not found')
})()
const t = (key, params) => {
  const template = EN[key] ?? key
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m))
}

const PROBE = {
  state: 'repo',
  branch: 'main',
  dirty: true,
  ahead: 0,
  behind: 0,
  remote: 'https://github.com/acme/widget.git',
  web: 'https://github.com/acme/widget',
  changes: [
    ['src/a.js', 'UU'],
    ['src/b.js', ' M'],
  ],
  counts: [2, 0],
  branches: [{ name: 'main', current: true, ahead: 0, behind: 0 }],
}

let failed = 0
const ok = (text, cond, extra) => {
  if (!cond) failed += 1
  console.log(cond ? 'ok  ' : 'FAIL', text, cond ? '' : JSON.stringify(extra))
}
const settle = (ms = 70) => new Promise((resolve) => setTimeout(resolve, ms))

const collect = (node, pred, out = []) => {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, pred, out)
    return out
  }
  if (typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  if (typeof node.type === 'function') {
    collect(node.type(node.props), pred, out)
    return out
  }
  for (const child of node.children) collect(child, pred, out)
  return out
}
const textOf = (node) => {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node.type === 'function') return textOf(node.type(node.props))
  return node.children.map(textOf).join('')
}

function boot() {
  const backing = []
  const S = { index: 0 }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState(initial) {
      const slot = S.index
      S.index += 1
      const cell = backing[slot] ?? { value: typeof initial === 'function' ? initial() : initial }
      backing[slot] = cell
      return [cell.value, (n) => { cell.value = typeof n === 'function' ? n(cell.value) : n }]
    },
    useRef(initial) {
      const slot = S.index
      S.index += 1
      const cell = backing[slot] ?? { value: { current: initial } }
      backing[slot] = cell
      return cell.value
    },
    useEffect(fn) { state.effects.push(fn) },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
  }
  const state = { effects: [], issued: [], backing, S }
  let definition
  const windowStub = {
    __ModuleLoader__: { load: (loaded) => { definition = loaded } },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    addEventListener() {},
    removeEventListener() {},
  }
  const documentStub = { addEventListener() {}, removeEventListener() {} }
  new Function('window', 'document', 'require', SOURCE)(windowStub, documentStub, (id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require ${id}`)
  })
  const registrations = []
  const sidebar = { openTab() {}, openResource() {}, isExpanded: () => true }
  const sidebarTabs = { register() { return () => {} } }
  const env = {
    slots: {
      inject: (_name, callback) => callback(),
      register: (registration, component) => {
        registrations.push({ registration, component })
        return () => {}
      },
    },
    locale: { register: () => () => {}, bind: () => t },
    get: (name) =>
      name === 'sidebarRight' ? sidebar : name === 'sidebarRightTabs' ? sidebarTabs : undefined,
    remote: {
      commands: {
        list: async () => ({ ok: true, value: [{ name: 'github' }] }),
        execute: async (_s, line) => {
          state.issued.push(line)
          if (line.includes('status --json')) {
            return { ok: true, value: { result: { kind: 'success', text: JSON.stringify(PROBE) } } }
          }
          return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
        },
      },
    },
    effect: (callback) => { callback(); return () => {} },
  }
  definition.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require ${id}`)
  }).apply(env)
  const entry = registrations.find(
    (item) => item.registration.name === 'sidebar.right.pane.tab' && item.registration.key === 'github-sync',
  )
  return { state, entry }
}

async function mount(harness) {
  const props = { sessionId: 's1', t, ...harness.entry.registration.inject() }
  harness.state.S.index = 0
  harness.entry.component(props)
  for (let round = 0; round < 4; round += 1) {
    const effects = harness.state.effects.splice(0)
    for (const effect of effects) effect()
    await settle()
    harness.state.S.index = 0
    harness.entry.component(props)
  }
  harness.state.effects.length = 0
  return props
}

function redraw(harness, props) {
  harness.state.S.index = 0
  const node = harness.entry.component(props)
  harness.state.effects.length = 0
  return node
}

const rowOf = (node, text) =>
  collect(node, (n) => n.props?.className === 'gsy-row' && textOf(n).includes(text))[0]
const buttonOf = (scope, kind) =>
  collect(scope, (n) => n.type === 'button' && String(n.props?.className ?? '').includes(kind))[0]

console.log('=== the conflicted row offers upstream, and the ordinary row offers discard ===')
{
  const harness = boot()
  const props = await mount(harness)
  const node = redraw(harness, props)
  const conflicted = rowOf(node, 'a.js')
  const ordinary = rowOf(node, 'b.js')
  ok('the conflicted row is drawn', conflicted !== undefined, textOf(node))
  ok('the ordinary row is drawn', ordinary !== undefined, textOf(node))
  const upstream = buttonOf(conflicted, 'gsy-hint-brand')
  ok('the conflicted row offers the upstream action', upstream !== undefined, textOf(conflicted))
  ok('labelled as such', textOf(upstream) === EN['changes.takeUpstream'], textOf(upstream))
  ok('and it does not offer discard', buttonOf(conflicted, 'gsy-hint-danger') === undefined, textOf(conflicted))
  const discard = buttonOf(ordinary, 'gsy-hint-danger')
  ok('the ordinary row still offers discard', discard !== undefined, textOf(ordinary))
  ok('and not the upstream action', buttonOf(ordinary, 'gsy-hint-brand') === undefined, textOf(ordinary))
}

console.log('\n=== upstream asks first and then sends resolve ===')
{
  const harness = boot()
  const props = await mount(harness)
  const conflicted = rowOf(redraw(harness, props), 'a.js')
  buttonOf(conflicted, 'gsy-hint-brand').props.onClick()
  const asked = redraw(harness, props)
  const question = t('changes.takeUpstreamConfirm', { path: 'src/a.js' })
  console.log('after ask:', JSON.stringify(textOf(asked).slice(0, 220)))
  ok('the confirmation appears', textOf(asked).includes(question), textOf(asked))
  ok('nothing was sent yet', !harness.state.issued.some((line) => line.includes('resolve')), harness.state.issued)
  const doIt = collect(asked, (n) => n.type === 'button' && n.props?.className === 'gsy-confirm-do')[0]
  ok('the confirmation has a button', doIt !== undefined, textOf(asked))
  ok('labelled for the upstream action', textOf(doIt) === EN['changes.takeUpstreamDo'], textOf(doIt))
  doIt.props.onClick()
  await settle(120)
  console.log('issued:', JSON.stringify(harness.state.issued.filter((line) => line.includes('resolve'))))
  ok(
    'the command resolves that path',
    harness.state.issued.some((line) => line === '/github resolve --file "src/a.js"'),
    harness.state.issued,
  )
  ok('the confirmation is gone', !textOf(redraw(harness, props)).includes(question))
}

console.log('\n=== cancel sends nothing ===')
{
  const harness = boot()
  const props = await mount(harness)
  const conflicted = rowOf(redraw(harness, props), 'a.js')
  buttonOf(conflicted, 'gsy-hint-brand').props.onClick()
  const asked = redraw(harness, props)
  const cancel = collect(asked, (n) => n.type === 'button' && n.props?.className === 'gsy-confirm-cancel')[0]
  ok('the confirmation can be cancelled', cancel !== undefined)
  cancel.props.onClick()
  ok('the question is gone', !textOf(redraw(harness, props)).includes(t('changes.takeUpstreamConfirm', { path: 'src/a.js' })))
  ok('and nothing was sent', !harness.state.issued.some((line) => line.includes('resolve')), harness.state.issued)
}

console.log(failed === 0 ? '\nRESULT: ALL CHECKS PASSED' : `\nRESULT: ${failed} FAILURE(S)`)
process.exit(failed === 0 ? 0 : 1)
