/**
 * Discarding one file's changes.
 *
 * The change list is "what a commit would record", so discarding a row must leave
 * the file as HEAD has it — index and working tree both — and a path git does not
 * track yet is removed instead, because it has no HEAD version to return to. This
 * pins those shapes against real git, and the two states that are refused rather
 * than guessed at: an unresolved conflict, and a repository with no commit.
 *
 * Run: node test/discard.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.join(HERE, '..')
const asUrl = (file) => `file:///${file.replace(/\\/g, '/')}`

const { GithubSyncEngine } = await import(asUrl(path.join(PLUGIN, 'lib', 'engine.js')))
const { resolveConfig } = await import(asUrl(path.join(PLUGIN, 'lib', 'config.js')))

let failed = 0
const ok = (text, cond, extra) => {
  if (!cond) failed += 1
  console.log(cond ? 'ok  ' : 'FAIL', text, cond ? '' : JSON.stringify(extra))
}

const git = (cwd, args) =>
  new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: process.env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: `${stderr}${error}` }))
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
const status = async (dir) =>
  (await git(dir, ['status', '--porcelain', '--untracked-files=all'])).stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
/** The file's text with git's check-out line endings normalized. */
const content = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n')

const subprocess = {
  async resolveExecutable(name) { return name },
  spawn({ argv, cwd }) {
    const child = spawn(argv[0], argv.slice(1), { cwd, env: process.env, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += chunk))
    child.stderr.on('data', (chunk) => (stderr += chunk))
    const done = new Promise((resolve) => {
      child.on('error', (error) => resolve({ exitCode: -1, signal: null, error: String(error) }))
      child.on('close', (code, signal) => resolve({ exitCode: code ?? -1, signal: signal ?? null }))
    })
    return {
      done,
      collected: {
        stdout: { readFrom: (from) => ({ text: stdout.slice(from), nextOffset: stdout.length, lossy: false }) },
        stderr: { readFrom: (from) => ({ text: stderr.slice(from), nextOffset: stderr.length, lossy: false }) },
      },
    }
  },
}
const ctx = { subprocess, get: () => undefined, logger: { info: () => {} }, effect: (cb) => { cb(); return () => {} } }
const engine = new GithubSyncEngine(ctx, resolveConfig({ generateCommitMessage: false }))

const root = path.join(os.tmpdir(), 'dsh-discard-test')
fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(root, { recursive: true })

/** A repository with one commit and an attached engine-facing handle. */
async function makeRepo(name, files = { 'a.txt': 'one\n', 'b.txt': 'bee\n' }) {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.name', 'T'])
  await git(dir, ['config', 'user.email', 't@example.com'])
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'chore: seed'])
  const runIn = async (argv) => {
    const run = await git(dir, argv)
    return { argv: ['git', ...argv], exitCode: run.code, signal: null, stdout: run.stdout, stderr: run.stderr, timedOut: false, aborted: false }
  }
  return { dir, repo: { root: dir, workspace: dir, git: 'git', runIn } }
}

console.log('=== tracked changes return to HEAD, index and working tree both ===')
{
  const { dir, repo } = await makeRepo('tracked')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one changed\n')
  fs.writeFileSync(path.join(dir, 'b.txt'), 'bee staged\n')
  await git(dir, ['add', 'b.txt'])
  ok('the tree starts dirty', (await status(dir)).length === 2, await status(dir))
  const step = await engine.discardChanges({ repo, files: ['a.txt', 'b.txt'], signal: undefined })
  ok('the discard is one step', step.step === 'discard' && step.status === 'completed', step)
  ok('it names what it restored', /2 paths restored/.test(String(step.detail)), step.detail)
  ok('the tree is clean again', (await status(dir)).length === 0, await status(dir))
  ok('the working tree content came back', content(dir, 'a.txt') === 'one\n', content(dir, 'a.txt'))
  ok('the staged content came back too', content(dir, 'b.txt') === 'bee\n', content(dir, 'b.txt'))
}

console.log('\n=== an untracked file is removed, not restored ===')
{
  const { dir, repo } = await makeRepo('untracked')
  fs.writeFileSync(path.join(dir, 'new.txt'), 'new\n')
  const step = await engine.discardChanges({ repo, files: ['new.txt'], signal: undefined })
  ok('the step says the file was removed', /removed 1 untracked file/.test(String(step.detail)), step.detail)
  ok('the file is gone', !fs.existsSync(path.join(dir, 'new.txt')))
  ok('the tree is clean', (await status(dir)).length === 0, await status(dir))
}

console.log('\n=== a staged new file is removed and unstaged ===')
{
  const { dir, repo } = await makeRepo('staged-add')
  fs.writeFileSync(path.join(dir, 'fresh.txt'), 'fresh\n')
  await git(dir, ['add', 'fresh.txt'])
  await engine.discardChanges({ repo, files: ['fresh.txt'], signal: undefined })
  ok('the file is gone', !fs.existsSync(path.join(dir, 'fresh.txt')))
  ok('the index is clean', (await status(dir)).length === 0, await status(dir))
}

console.log('\n=== a deleted file comes back ===')
{
  const { dir, repo } = await makeRepo('deleted')
  fs.rmSync(path.join(dir, 'a.txt'))
  ok('the deletion is the change', (await status(dir))[0]?.startsWith('D'), await status(dir))
  await engine.discardChanges({ repo, files: ['a.txt'], signal: undefined })
  ok('the file is restored', fs.existsSync(path.join(dir, 'a.txt')))
  ok('with its content', content(dir, 'a.txt') === 'one\n', content(dir, 'a.txt'))
  ok('and the tree is clean', (await status(dir)).length === 0, await status(dir))
}

console.log('\n=== a rename is undone on both ends ===')
{
  const { dir, repo } = await makeRepo('rename')
  await git(dir, ['mv', 'a.txt', 'moved.txt'])
  ok('the rename is staged', (await status(dir))[0]?.includes('moved.txt'), await status(dir))
  await engine.discardChanges({ repo, files: ['moved.txt'], signal: undefined })
  ok('the original is back', fs.existsSync(path.join(dir, 'a.txt')))
  ok('with its content', content(dir, 'a.txt') === 'one\n', content(dir, 'a.txt'))
  ok('the new name is gone', !fs.existsSync(path.join(dir, 'moved.txt')))
  ok('and the tree is clean', (await status(dir)).length === 0, await status(dir))
}

console.log('\n=== a conflict is refused, not resolved by force ===')
{
  const { dir, repo } = await makeRepo('conflict')
  await git(dir, ['checkout', '-q', '-b', 'side'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'side\n')
  await git(dir, ['commit', '-qam', 'side'])
  await git(dir, ['checkout', '-q', 'main'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n')
  await git(dir, ['commit', '-qam', 'main'])
  await git(dir, ['merge', 'side'])
  ok('the merge left a conflict', (await status(dir)).some((line) => line.startsWith('UU')), await status(dir))
  let refusal
  try {
    await engine.discardChanges({ repo, files: ['a.txt'], signal: undefined })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  console.log('refusal:', refusal)
  ok('the discard is refused', typeof refusal === 'string', refusal)
  ok('and says the conflict is the reason', /unresolved conflict/.test(String(refusal)), refusal)
  ok('the conflict is still there', (await status(dir)).some((line) => line.startsWith('UU')), await status(dir))
}

console.log('\n=== a tracked path and a nested untracked path discard together ===')
{
  const { dir, repo } = await makeRepo('mixed')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'mixed\n')
  fs.mkdirSync(path.join(dir, 'sub'))
  fs.writeFileSync(path.join(dir, 'sub', 'new.txt'), 'new\n')
  const step = await engine.discardChanges({ repo, files: ['a.txt', 'sub/new.txt'], signal: undefined })
  ok('both shapes are reported', /1 path restored/.test(String(step.detail)) && /removed 1 untracked file/.test(String(step.detail)), step.detail)
  ok('the tracked content is back', content(dir, 'a.txt') === 'one\n', content(dir, 'a.txt'))
  ok('the untracked file is gone', !fs.existsSync(path.join(dir, 'sub', 'new.txt')))
  ok('the tree is clean', (await status(dir)).length === 0, await status(dir))
}

console.log('\n=== a path that did not change is named, not ignored ===')
{
  const { repo } = await makeRepo('unknown')
  let refusal
  try {
    await engine.discardChanges({ repo, files: ['nope.txt'], signal: undefined })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  ok('the refusal names the path', /not changed in this repository: nope\.txt/.test(String(refusal)), refusal)
}

console.log('\n=== a repository with no commit refuses rather than guessing ===')
{
  const dir = path.join(root, 'unborn')
  fs.mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  await git(dir, ['config', 'user.name', 'T'])
  await git(dir, ['config', 'user.email', 't@example.com'])
  fs.writeFileSync(path.join(dir, 'x.txt'), 'x\n')
  await git(dir, ['add', 'x.txt'])
  const runIn = async (argv) => {
    const run = await git(dir, argv)
    return { argv: ['git', ...argv], exitCode: run.code, signal: null, stdout: run.stdout, stderr: run.stderr, timedOut: false, aborted: false }
  }
  let refusal
  try {
    await engine.discardChanges({ repo: { root: dir, workspace: dir, git: 'git', runIn }, files: ['x.txt'], signal: undefined })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  ok('the discard is refused', typeof refusal === 'string', refusal)
  ok('and points at unstage', /no commit to restore from/.test(String(refusal)) && /unstage/.test(String(refusal)), refusal)
  ok('the staged file is untouched', fs.existsSync(path.join(dir, 'x.txt')) && (await status(dir)).length === 1, await status(dir))
}

console.log('\n=== the command action reaches the same method ===')
{
  const { dir, repo } = await makeRepo('command')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n')
  const outcome = await engine.sync({
    action: 'discard',
    files: ['a.txt'],
    agent: { session: { header: { cwd: dir } } },
    signal: undefined,
  })
  ok('the outcome is a success', outcome.ok === true, outcome.steps)
  ok('with a discard step', outcome.steps[0]?.step === 'discard' && outcome.steps[0]?.status === 'completed', outcome.steps)
  ok('and the tree is reported clean', outcome.unchanged === true, outcome.unchanged)
  ok('the tree really is clean', (await status(dir)).length === 0, await status(dir))
}

console.log('\n=== no paths is an error, not a silent no-op ===')
{
  const { repo } = await makeRepo('no-paths')
  let refusal
  try {
    await engine.discardChanges({ repo, files: [], signal: undefined })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  ok('it says paths are required', /no paths given/.test(String(refusal)), refusal)
}

fs.rmSync(root, { recursive: true, force: true })
console.log(failed === 0 ? '\nRESULT: ALL CHECKS PASSED' : `\nRESULT: ${failed} FAILURE(S)`)
process.exit(failed === 0 ? 0 : 1)
