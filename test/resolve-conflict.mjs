/**
 * Resolving a conflicted file with the upstream version.
 *
 * A conflict cannot be discarded to HEAD: that would silently choose a side. The
 * one-click resolution the panel offers is the upstream branch's version, which is
 * the same content the remote has — and it is read from `@{u}` rather than
 * `--ours`/`--theirs`, because a merge and a rebase disagree about which side each
 * is. A path the upstream branch does not contain resolves to its absence, which is
 * what taking the upstream version means in a modify/delete conflict.
 *
 * Run: node test/resolve-conflict.mjs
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
const content = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n')
const configure = async (dir) => {
  await git(dir, ['config', 'user.name', 'T'])
  await git(dir, ['config', 'user.email', 't@example.com'])
}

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

const root = path.join(os.tmpdir(), 'dsh-resolve-test')
fs.rmSync(root, { recursive: true, force: true })
fs.mkdirSync(root, { recursive: true })

const handleOf = (dir) => {
  const runIn = async (argv) => {
    const run = await git(dir, argv)
    return { argv: ['git', ...argv], exitCode: run.code, signal: null, stdout: run.stdout, stderr: run.stderr, timedOut: false, aborted: false }
  }
  return { root: dir, workspace: dir, git: 'git', runIn }
}

/** A clone of a fresh bare remote, so `@{u}` exists. */
async function cloneRepo(name) {
  const bare = path.join(root, `${name}-remote.git`)
  await git(root, ['init', '--bare', '-q', '-b', 'main', bare])
  const dir = path.join(root, name)
  await git(root, ['clone', '-q', bare, dir])
  await configure(dir)
  return { bare, dir, repo: handleOf(dir) }
}

/** A second clone used to move the upstream branch ahead. */
async function upstreamClone(name, bare) {
  const dir = path.join(root, `${name}-upstream`)
  await git(root, ['clone', '-q', bare, dir])
  await configure(dir)
  return dir
}

console.log('=== a modify/modify conflict takes the upstream file ===')
let mergeDir
{
  const { bare, dir, repo } = await cloneRepo('modify')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  fs.writeFileSync(path.join(dir, 'b.txt'), 'bee\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'chore: seed'])
  await git(dir, ['push', '-q', '-u', 'origin', 'main'])

  const up = await upstreamClone('modify', bare)
  fs.writeFileSync(path.join(up, 'a.txt'), 'upstream-a\n')
  fs.writeFileSync(path.join(up, 'b.txt'), 'upstream-b\n')
  await git(up, ['commit', '-qam', 'upstream change'])
  await git(up, ['push', '-q', 'origin', 'main'])

  fs.writeFileSync(path.join(dir, 'a.txt'), 'local-a\n')
  fs.writeFileSync(path.join(dir, 'b.txt'), 'local-b\n')
  await git(dir, ['commit', '-qam', 'local change'])
  await git(dir, ['fetch', '-q', 'origin'])
  await git(dir, ['merge', 'origin/main'])
  ok('the merge left two conflicts', (await status(dir)).filter((line) => line.startsWith('UU')).length === 2, await status(dir))

  const step = await engine.resolveUpstream({ repo, files: ['a.txt'], signal: undefined })
  ok('the resolve is one step', step.step === 'resolve' && step.status === 'completed', step)
  ok('it names the upstream ref', /settled with origin\/main/.test(String(step.detail)), step.detail)
  ok('and says the merge is still open', /merge is still open/.test(String(step.detail)), step.detail)
  ok('the file now has the upstream content', content(dir, 'a.txt') === 'upstream-a\n', content(dir, 'a.txt'))
  const after = await status(dir)
  ok('the named conflict is settled', !after.some((line) => line.startsWith('UU') && line.includes('a.txt')), after)
  ok('the other conflict is untouched', after.some((line) => line.startsWith('UU') && line.includes('b.txt')), after)

  const settled = await engine.resolveUpstream({ repo, files: ['b.txt'], signal: undefined })
  ok('the second file settles too', /1 conflict settled/.test(String(settled.detail)), settled.detail)
  ok('with its upstream content', content(dir, 'b.txt') === 'upstream-b\n', content(dir, 'b.txt'))
  ok('no conflict is left', !(await status(dir)).some((line) => line.startsWith('UU')), await status(dir))
  mergeDir = dir
}

console.log('\n=== the merge can still be concluded ===')
{
  const merge = await git(mergeDir, ['commit', '--no-edit'])
  ok('git accepts the merge conclusion', merge.code === 0, merge.stderr)
  ok('the working tree is clean', (await status(mergeDir)).length === 0, await status(mergeDir))
  ok('and the upstream content is what landed', content(mergeDir, 'a.txt') === 'upstream-a\n', content(mergeDir, 'a.txt'))
}

console.log('\n=== a modify/delete conflict resolves to the upstream absence ===')
{
  const { bare, dir, repo } = await cloneRepo('delete')
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'keep\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'chore: seed'])
  await git(dir, ['push', '-q', '-u', 'origin', 'main'])

  const up = await upstreamClone('delete', bare)
  await git(up, ['rm', '-q', 'gone.txt'])
  await git(up, ['commit', '-q', '-m', 'upstream removes it'])
  await git(up, ['push', '-q', 'origin', 'main'])

  fs.writeFileSync(path.join(dir, 'gone.txt'), 'local edit\n')
  await git(dir, ['commit', '-qam', 'local edit'])
  await git(dir, ['fetch', '-q', 'origin'])
  await git(dir, ['merge', 'origin/main'])
  ok('the conflict is a modify/delete', (await status(dir)).some((line) => /^(UD|DU) /.test(line)), await status(dir))

  const step = await engine.resolveUpstream({ repo, files: ['gone.txt'], signal: undefined })
  ok('the resolution is a removal', /settled with origin\/main/.test(String(step.detail)), step.detail)
  ok('the file is gone, as upstream has it', !fs.existsSync(path.join(dir, 'gone.txt')))
  ok('the conflict is settled as a staged deletion', (await status(dir)).some((line) => line.startsWith('D ')), await status(dir))
}

console.log('\n=== a path that is not conflicted is refused ===')
{
  const { dir, repo } = await cloneRepo('plain')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'chore: seed'])
  await git(dir, ['push', '-q', '-u', 'origin', 'main'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n')
  let refusal
  try {
    await engine.resolveUpstream({ repo, files: ['a.txt'], signal: undefined })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  ok('the refusal names the path', /not conflicted: a\.txt/.test(String(refusal)), refusal)
  ok('and points at discard', /discard/.test(String(refusal)), refusal)
}

console.log('\n=== a branch without an upstream is refused, not guessed at ===')
{
  const dir = path.join(root, 'local-merge')
  fs.mkdirSync(dir, { recursive: true })
  await git(dir, ['init', '-q', '-b', 'main'])
  await configure(dir)
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'chore: seed'])
  await git(dir, ['checkout', '-q', '-b', 'side'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'side\n')
  await git(dir, ['commit', '-qam', 'side'])
  await git(dir, ['checkout', '-q', 'main'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'main\n')
  await git(dir, ['commit', '-qam', 'main'])
  await git(dir, ['merge', 'side'])
  let refusal
  try {
    await engine.resolveUpstream({ repo: handleOf(dir), files: ['a.txt'], signal: undefined })
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error)
  }
  ok('the refusal says there is no upstream', /no upstream branch/.test(String(refusal)), refusal)
  ok('the conflict is still there', (await status(dir)).some((line) => line.startsWith('UU')), await status(dir))
}

console.log('\n=== an unknown path and an empty selection are refused ===')
{
  const { repo } = await cloneRepo('unknown')
  let unknownRefusal
  try {
    await engine.resolveUpstream({ repo, files: ['nope.txt'], signal: undefined })
  } catch (error) {
    unknownRefusal = error instanceof Error ? error.message : String(error)
  }
  ok('the unknown path is named', /not changed in this repository: nope\.txt/.test(String(unknownRefusal)), unknownRefusal)
  let emptyRefusal
  try {
    await engine.resolveUpstream({ repo, files: [], signal: undefined })
  } catch (error) {
    emptyRefusal = error instanceof Error ? error.message : String(error)
  }
  ok('no paths is an error', /no paths given/.test(String(emptyRefusal)), emptyRefusal)
}

console.log('\n=== the command action reaches the same method ===')
{
  const { bare, dir } = await cloneRepo('command')
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '-q', '-m', 'chore: seed'])
  await git(dir, ['push', '-q', '-u', 'origin', 'main'])
  const up = await upstreamClone('command', bare)
  fs.writeFileSync(path.join(up, 'a.txt'), 'upstream\n')
  await git(up, ['commit', '-qam', 'upstream change'])
  await git(up, ['push', '-q', 'origin', 'main'])
  fs.writeFileSync(path.join(dir, 'a.txt'), 'local\n')
  await git(dir, ['commit', '-qam', 'local'])
  await git(dir, ['fetch', '-q', 'origin'])
  await git(dir, ['merge', 'origin/main'])
  const outcome = await engine.sync({
    action: 'resolve',
    files: ['a.txt'],
    agent: { session: { header: { cwd: dir } } },
    signal: undefined,
  })
  ok('the outcome is a success', outcome.ok === true, outcome.steps)
  ok('with a resolve step', outcome.steps[0]?.step === 'resolve', outcome.steps)
  ok('and the upstream content landed', content(dir, 'a.txt') === 'upstream\n', content(dir, 'a.txt'))
}

fs.rmSync(root, { recursive: true, force: true })
console.log(failed === 0 ? '\nRESULT: ALL CHECKS PASSED' : `\nRESULT: ${failed} FAILURE(S)`)
process.exit(failed === 0 ? 0 : 1)
