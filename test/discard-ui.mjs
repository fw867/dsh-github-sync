/**
 * Discarding one file from the change list.
 *
 * Discarding is the one list action that cannot be undone, so the row asks first:
 * the button opens a confirmation under that row, and only the confirmation runs
 * the command. The question travels with the file — a long list must not push it
 * away from the row it is about — and it clears itself once the path stops being
 * listed.
 *
 * Run: node test/discard-ui.mjs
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
    ['src/a.js', ' M'],
    ['new.txt', '??'],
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
  const state = { effects: [], issued: [], probe: PROBE, backing, S }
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
            return { ok: true, value: { result: { kind: 'success', text: JSON.stringify(state.probe) } } }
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

/** Render the pane, run the effects it queues, and settle on the probe answer. */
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

/** Draw again with the state a click just set; the effects are not replayed. */
function redraw(harness, props) {
  harness.state.S.index = 0
  const node = harness.entry.component(props)
  harness.state.effects.length = 0
  return node
}

/** Draw, run the effects that draw queued, then draw with their state applied. */
function redrawAndRun(harness, props) {
  harness.state.S.index = 0
  harness.entry.component(props)
  const effects = harness.state.effects.splice(0)
  for (const effect of effects) effect()
  harness.state.effects.length = 0
  harness.state.S.index = 0
  return harness.entry.component(props)
}

const rowOf = (node, text) =>
  collect(node, (n) => n.props?.className === 'gsy-row' && textOf(n).includes(text))[0]
const buttonOf = (scope, kind) =>
  collect(scope, (n) => n.type === 'button' && String(n.props?.className ?? '').includes(kind))[0]

console.log('=== the row asks before it discards ===')
{
  const harness = boot()
  const props = await mount(harness)
  const initial = redraw(harness, props)
  const row = rowOf(initial, 'a.js')
  ok('the file row is drawn', row !== undefined, textOf(initial))
  const discard = buttonOf(row, 'gsy-hint-danger')
  ok('the row offers a discard button', discard !== undefined, textOf(row))
  ok('the button is labelled', textOf(discard) === EN['changes.discard'], textOf(discard))
  discard.props.onClick()
  const afterAsk = redraw(harness, props)
  const confirmText = t('changes.discardConfirm', { path: 'src/a.js' })
  const text = textOf(afterAsk)
  console.log('after ask:', JSON.stringify(text.slice(0, 200)))
  ok('the confirmation appears', text.includes(confirmText), text)
  ok('nothing was run yet', !harness.state.issued.some((line) => line.includes('discard')), harness.state.issued)
  const doIt = collect(afterAsk, (n) => n.type === 'button' && n.props?.className === 'gsy-confirm-do')[0]
  ok('the confirmation has a discard button', doIt !== undefined, text)
  ok('labelled for what it does', textOf(doIt) === EN['changes.discardDo'], textOf(doIt))
  doIt.props.onClick()
  await settle(120)
  console.log('issued:', JSON.stringify(harness.state.issued.filter((line) => line.includes('discard'))))
  ok(
    'the confirmation runs the command for that path',
    harness.state.issued.some((line) => line === '/github discard --file "src/a.js"'),
    harness.state.issued,
  )
  const afterDo = redraw(harness, props)
  ok('the confirmation is gone', !textOf(afterDo).includes(confirmText), textOf(afterDo))
}

console.log('\n=== cancel asks nothing, and an untracked row says it will be deleted ===')
{
  const harness = boot()
  const props = await mount(harness)
  const initial = redraw(harness, props)
  const row = rowOf(initial, 'new.txt')
  ok('the untracked row is drawn', row !== undefined, textOf(initial))
  buttonOf(row, 'gsy-hint-danger').props.onClick()
  const afterAsk = redraw(harness, props)
  const deleteText = t('changes.deleteConfirm', { path: 'new.txt' })
  ok('the question says the file will be deleted', textOf(afterAsk).includes(deleteText), textOf(afterAsk))
  const cancel = collect(afterAsk, (n) => n.type === 'button' && n.props?.className === 'gsy-confirm-cancel')[0]
  ok('there is a cancel button', cancel !== undefined, textOf(afterAsk))
  ok('labelled as a cancel', textOf(cancel) === EN['changes.discardCancel'], textOf(cancel))
  cancel.props.onClick()
  const afterCancel = redraw(harness, props)
  ok('the confirmation is gone', !textOf(afterCancel).includes(deleteText), textOf(afterCancel))
  ok('and no command was run', !harness.state.issued.some((line) => line.includes('discard')), harness.state.issued)
}

console.log('\n=== the confirmation closes when the path stops being listed ===')
{
  const harness = boot()
  const props = await mount(harness)
  const row = rowOf(redraw(harness, props), 'a.js')
  buttonOf(row, 'gsy-hint-danger').props.onClick()
  ok('the question is showing', textOf(redraw(harness, props)).includes(t('changes.discardConfirm', { path: 'src/a.js' })))
  // The next check lists only the other file, which is what a probe reports after
  // the discard landed. The pending question belongs to a path that is gone, so it
  // is dropped rather than left over a row that no longer exists.
  harness.state.probe = {
    ...PROBE,
    changes: [['new.txt', '??']],
    counts: [1, 0],
  }
  const refresh = collect(redraw(harness, props), (n) => n.type === 'button' && n.props?.title === EN['action.refresh'])[0]
  ok('the pane has a refresh control', refresh !== undefined)
  refresh.props.onClick()
  await settle(200)
  const after = redrawAndRun(harness, props)
  harness.state.effects.length = 0
  ok('the question is gone with the path', !textOf(after).includes(t('changes.discardConfirm', { path: 'src/a.js' })), textOf(after))
  ok('and the closed path is not listed', !textOf(after).includes('a.js'), textOf(after))
}

console.log(failed === 0 ? '\nRESULT: ALL CHECKS PASSED' : `\nRESULT: ${failed} FAILURE(S)`)
process.exit(failed === 0 ? 0 : 1)
