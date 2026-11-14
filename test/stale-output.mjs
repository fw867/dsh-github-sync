/**
 * A result from the previous round does not outlive the change set it describes.
 *
 * The panel prints an action's outcome — a commit log, a pushed branch, a patch —
 * below the list. That block is bounded, but it was never cleared when the
 * workspace moved on, so the next round started with the previous round's text
 * still sitting there, squeezing the change list for a result nobody asked to see
 * again.
 *
 * This drives the real component: open a patch, then move the workspace to a
 * different change set and refresh. The patch must be gone, and the new list must
 * be what remains. An action's own refresh (a commit changing the tree) is the
 * exception, and is covered by the stamp rule in the component.
 *
 * Run: node test/stale-output.mjs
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

let failed = 0
const ok = (text, cond, extra) => {
  if (!cond) failed += 1
  console.log(cond ? 'ok  ' : 'FAIL', text, cond ? '' : JSON.stringify(extra))
}
const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms))

const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 1111111..2222222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -1 +1 @@',
  '-one',
  '+two',
  '',
].join('\n')

const CHANGE_A = { state: 'repo', branch: 'main', dirty: true, ahead: 0, behind: 0, changes: [['src/a.ts', ' M']], counts: [1, 0] }
const CHANGE_B = { state: 'repo', branch: 'main', dirty: true, ahead: 0, behind: 0, changes: [['src/b.ts', ' M']], counts: [1, 0] }
const CHANGE_CLEAN = { state: 'repo', branch: 'main', dirty: false, ahead: 0, behind: 0, changes: [], counts: [0, 0] }

function boot({ clearOnSync = false } = {}) {
  let answer = CHANGE_A
  const backing = []
  const S = { index: 0 }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState(initial) {
      const slot = S.index
      S.index += 1
      const cell = backing[slot] ?? { value: typeof initial === 'function' ? initial() : initial }
      backing[slot] = cell
      return [cell.value, (next) => { cell.value = typeof next === 'function' ? next(cell.value) : next }]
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
  const state = { effects: [], backing, S }
  let definition
  const windowStub = {
    __ModuleLoader__: { load: (d) => { definition = d } },
    addEventListener() {},
    removeEventListener() {},
  }
  const documentStub = {
    baseURI: 'http://dsh.test/',
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
    createElement: () => ({ set textContent(_v) {}, id: '' }),
    head: { appendChild() {} },
  }
  new Function('window', 'document', 'require', SOURCE)(windowStub, documentStub, () => React)
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: true, text: PATCH }), { status: 200, headers: { 'content-type': 'application/json' } })
  const registrations = []
  const env = {
    slots: { inject: (_k, cb) => cb(), register: (o, c) => { registrations.push({ o, c }); return () => {} } },
    locale: { register: () => () => {}, bind: () => t },
    get: () => undefined,
    remote: {
      commands: {
        list: async () => ({ ok: true, value: [{ name: 'github' }] }),
        execute: async (_session, line) => {
          if (line.includes('status --json')) {
            return { ok: true, value: { result: { kind: 'success', text: JSON.stringify(answer) } } }
          }
          // An action that changes the tree makes the next probe report it: a
          // commit empties the list, which is how the "own refresh" case arises.
          if (clearOnSync && line.startsWith('/github sync')) {
            answer = CHANGE_CLEAN
            return { ok: true, value: { result: { kind: 'success', text: 'COMMIT-RESULT' } } }
          }
          return { ok: true, value: { result: { kind: 'success', text: 'ok' } } }
        },
      },
    },
    effect: (cb) => { cb(); return () => {} },
  }
  definition.factory(() => React).apply(env)
  const registration = registrations.find((r) => r.o.name === 'conversation.input.left')
  state.registration = registration
  return { state, registration, setAnswer: (next) => { answer = next } }
}

/** Render, drain effects, and let probe/patch promises settle. */
async function render(state, surface = 'pane') {
  const { registration, S } = state
  S.index = 0
  const node = registration.c({ sessionId: 's1', t, ...registration.o.inject(), surface })
  const effects = state.effects.slice()
  state.effects = []
  for (const effect of effects) effect()
  await settle(40)
  return node
}

/** Every node whose aria-label is `label`. */
const byLabel = (node, label) => {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byLabel(child, label)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof node.type === 'function') return byLabel(node.type(node.props), label)
  if (node.props?.['aria-label'] === label) return node
  for (const child of node.children ?? []) {
    const found = byLabel(child, label)
    if (found !== undefined) return found
  }
  return undefined
}

/** The first button whose text is exactly `label`. */
const byButtonText = (node, label) => {
  if (node === null || node === undefined || typeof node !== 'object') return undefined
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = byButtonText(child, label)
      if (found !== undefined) return found
    }
    return undefined
  }
  if (typeof node.type === 'function') return byButtonText(node.type(node.props), label)
  const text = (node.children ?? []).map((child) => (typeof child === 'string' ? child : '')).join('')
  if (node.type === 'button' && text.trim() === label) return node
  for (const child of node.children ?? []) {
    const found = byButtonText(child, label)
    if (found !== undefined) return found
  }
  return undefined
}

/** Whether a node of this component type is anywhere in the tree. */
const hasComponent = (node, type) => {
  if (node === null || node === undefined || typeof node !== 'object') return false
  if (Array.isArray(node)) return node.some((child) => hasComponent(child, type))
  if (node.type === type) return true
  if (typeof node.type === 'function') return hasComponent(node.type(node.props), type)
  return (node.children ?? []).some((child) => hasComponent(child, type))
}

const ctx = boot()
const DiffView = globalThis.__githubSyncInternals?.DiffView
await render(ctx.state)
let node = await render(ctx.state)
const diffButton = (() => {
  const find = (n) => {
    if (n === null || typeof n !== 'object') return undefined
    if (Array.isArray(n)) { for (const c of n) { const f = find(c); if (f) return f } return undefined }
    if (typeof n.type === 'function') return find(n.type(n.props))
    if (n.type === 'button' && (n.children ?? []).join('') === t('changes.diff')) return n
    for (const c of n.children ?? []) { const f = find(c); if (f) return f }
    return undefined
  }
  return find(node)
})()
ok('the change list has a diff action', diffButton !== undefined)
await diffButton.props.onClick()
await settle(40)
node = await render(ctx.state)
ok('the patch is shown below the list', hasComponent(node, DiffView), JSON.stringify(node).slice(0, 160))

console.log('\n=== the workspace moves to a different change set ===')
ctx.setAnswer(CHANGE_B)
const refresh = byLabel(node, t('action.refresh'))
ok('the header has a refresh control', refresh !== undefined)
await refresh.props.onClick()
await settle(60)
// One render shows the new change set and runs the clearing effect; the next one
// renders the state that effect wrote.
node = await render(ctx.state)
node = await render(ctx.state)
const text = JSON.stringify(node)
console.log('panel now:', text.slice(0, 200))
ok('the stale patch is gone', !hasComponent(node, DiffView), text.slice(0, 200))
ok('the new change list is what remains', text.includes('src/b.ts'), text.slice(0, 200))

console.log('\n=== an action\u2019s own refresh keeps the result it just printed ===')
{
  const ctx2 = boot({ clearOnSync: true })
  await render(ctx2.state)
  let node2 = await render(ctx2.state)
  const box = byLabel(node2, t('commit.placeholder'))
  ok('the message box is there', box !== undefined)
  box.props.onChange({ target: { value: 'chore: record it' } })
  node2 = await render(ctx2.state)
  node2 = await render(ctx2.state)
  const commit = byButtonText(node2, t('action.sync'))
  ok('the commit control appears with a message', commit !== undefined)
  await commit.props.onClick()
  await settle(80)
  node2 = await render(ctx2.state)
  node2 = await render(ctx2.state)
  const text2 = JSON.stringify(node2)
  ok('the commit result survives its own refresh', text2.includes('COMMIT-RESULT'), text2.slice(0, 300))
  ok('the list is empty again', !text2.includes('src/a.ts'), text2.slice(0, 300))
}

console.log(failed === 0 ? '\nRESULT: ALL CHECKS PASSED' : `\nRESULT: ${failed} FAILURE(S)`)
process.exit(failed === 0 ? 0 : 1)
