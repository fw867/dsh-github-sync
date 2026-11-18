/**
 * The `/github` human command.
 *
 * It drives the same {@link GithubSyncEngine} the agent tools use, so a button
 * press and a model tool call perform one identical operation. The command
 * reports outcomes as text, and the Host logs its lifecycle, so the result is
 * durable in the session and the Client button needs no result rendering of
 * its own.
 *
 * `status --json` is the one machine-readable form: the composer button uses it
 * to learn whether the workspace holds a repository before it draws its menu.
 */
import { renderOutcome } from './engine.js'

/** Actions the command accepts, in the order its help text lists them. */
export const ACTIONS = [
  'status',
  'changes',
  'diff',
  'stage',
  'unstage',
  'discard',
  'resolve',
  'commit',
  'message',
  'amend',
  'undo',
  'branches',
  'switch',
  'delete-branch',
  'pull',
  'push',
  'sync',
  'clone',
  'init',
  'setup',
  'auth',
]

const HELP = [
  'Usage: /github <action>',
  '',
  '  status        inspect the working tree and the upstream branch',
  '  changes       list every changed path with its state',
  '  diff          show the patch for --file paths, or everything (--staged, --stat)',
  '  stage         add the --file paths to the index',
  '  unstage       take the --file paths back out of the index',
  '  discard       throw away the changes in the --file paths: tracked paths return to',
  '                HEAD, an untracked path is deleted; this cannot be undone',
  '  resolve       settle a conflicted --file path with the upstream version of it',
  '                (a path the upstream does not have is removed); the rest of the',
  '                merge or rebase is left alone',
  '  commit        commit everything, or only the --file paths, with a generated subject',
  '  message       generate a commit subject for the current change, and commit nothing',
  '  amend         rewrite the last commit (--message, --keep, --file)',
  '  undo          uncommit the last commit, leaving its changes staged',
  '  branches      list local branches and what each tracks',
  '  switch <name> move to a branch; --create makes it, --from picks its start',
  '  delete-branch <name>  delete a local branch; --force for an unmerged one',
  '  pull          fetch and integrate the remote branch',
  '  push [branch] publish the current branch, or recreate the one named; a tracked',
  '                branch deleted on the remote is refused unless it is named here,',
  '                and a divergence is refused unless --force',
  '  sync          stage, commit, then push; refuses a divergence unless the',
  '                plugin config enables integrateBeforePush',
  '  clone <repo>  download a repository into the workspace',
  '  init [url]    create a repository here; with a URL it also connects, commits, and pushes',
  '  setup <url>   the same as `init <url>`, under a shorter name',
  '  auth          report how this machine authenticates to GitHub',
  '',
  'The repository is looked for in the workspace, then in the configured',
  '`subdirectory`. Pass --dir to aim this invocation somewhere else, which also',
  'works for `status`, `pull`, `commit`, `push`, and `sync`; for `clone` it names',
  'the directory the repository is downloaded into.',
  '',
  'Options:',
  '  -m, --message "<subject>"  override the generated commit subject',
  '  -f, --file "<path>"        act on this path; repeat for several',
  '      --marker "<text>"      add a CI marker line, e.g. `--marker "skip ci"`; repeat for several',
  '  -C, --dir <subdirectory>   the directory that holds (or becomes) the repository',
  '      --create               for `switch`: create the branch',
  '      --from <revision>      for `switch --create`: where the new branch starts',
  '      --force                for `push`: --force-with-lease; for `delete-branch`: unmerged',
  '      --keep                 for `amend`: keep the existing commit message',
  '      --integrate            for `sync`: replay local commits onto the upstream before pushing',
  '      --no-integrate         for `sync`: do not replay, whatever the plugin config says',
  '      --staged               for `diff`: show what is staged, not the whole change',
  '      --stat                 for `diff`: show the diffstat instead of the patch',
  '      --slim                 for `status --json`: answer without the change and branch lists',
  '      --fetch                for `status --json`: fetch first, so the answer describes the remote now',
].join('\n')

/**
 * Split a raw command line into an action, a positional argument, and options.
 *
 * @param raw - everything after the command name.
 * @returns the parsed invocation; `action` is empty when none was given.
 */
export function parseCommandLine(raw) {
  const tokens = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match
  while ((match = pattern.exec(String(raw ?? ''))) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3])
  }
  let message
  let json = false
  let dir
  let staged = false
  let stat = false
  let slim = false
  let fetch = false
  let create = false
  let force = false
  let keep = false
  let integrate
  let from
  const files = []
  const markers = []
  const positional = []
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--message' || token === '-m') {
      message = tokens[index + 1]
      index += 1
      continue
    }
    if (token.startsWith('--message=')) {
      message = token.slice('--message='.length)
      continue
    }
    if (token === '--file' || token === '-f') {
      const value = tokens[index + 1]
      if (value !== undefined && value.length > 0) files.push(value)
      index += 1
      continue
    }
    if (token.startsWith('--file=')) {
      const value = token.slice('--file='.length)
      if (value.length > 0) files.push(value)
      continue
    }
    if (token === '--dir' || token === '-C') {
      dir = tokens[index + 1]
      index += 1
      continue
    }
    if (token.startsWith('--dir=')) {
      dir = token.slice('--dir='.length)
      continue
    }
    if (token === '--marker' || token === '--ci') {
      const value = tokens[index + 1]
      if (value !== undefined && value.trim().length > 0) markers.push(value)
      index += 1
      continue
    }
    if (token.startsWith('--marker=')) {
      const value = token.slice('--marker='.length)
      if (value.trim().length > 0) markers.push(value)
      continue
    }
    if (token === '--json') {
      json = true
      continue
    }
    if (token === '--slim') {
      slim = true
      continue
    }
    if (token === '--fetch') {
      fetch = true
      continue
    }
    if (token === '--staged') {
      staged = true
      continue
    }
    if (token === '--stat') {
      stat = true
      continue
    }
    if (token === '--create') {
      create = true
      continue
    }
    if (token === '--force') {
      force = true
      continue
    }
    if (token === '--keep' || token === '--keep-message') {
      keep = true
      continue
    }
    if (token === '--integrate') {
      integrate = true
      continue
    }
    if (token === '--no-integrate') {
      integrate = false
      continue
    }
    if (token === '--from') {
      from = tokens[index + 1]
      index += 1
      continue
    }
    if (token.startsWith('--from=')) {
      from = token.slice('--from='.length)
      continue
    }
    positional.push(token)
  }
  return {
    action: positional[0] ?? '',
    argument: positional[1],
    // A quoted message can hold a body, and the command line stays one line: the
    // client writes its newlines as `\n`, and they are restored here.
    message: typeof message === 'string' ? message.replace(/\\n/g, '\n') : message,
    json,
    dir,
    files,
    markers,
    staged,
    stat,
    slim,
    fetch,
    create,
    force,
    keep,
    integrate,
    from,
  }
}

/**
 * Register the `/github` command.
 *
 * @param ctx - the plugin's Cordis context.
 * @param engine - the shared operation engine.
 * @returns the registration disposer.
 */
export function registerCommand(ctx, engine) {
  return ctx.commands.register({
    name: 'github',
    description: 'Sync this workspace with GitHub: status, pull, commit, push, clone, init, or setup.',
    input: { hint: 'status | pull | commit | push | sync | clone <repo> | init [url] | setup <url>' },
    handler: async (invocation) => {
      const parsed = parseCommandLine(invocation.rawInput)
      if (parsed.action === '' || parsed.action === 'help') {
        return { kind: 'success', text: HELP }
      }
      if (!ACTIONS.includes(parsed.action)) {
        return { kind: 'error', text: `unknown action "${parsed.action}"\n\n${HELP}` }
      }
      if (parsed.action === 'status' && parsed.json === true) {
        // `--slim` is what the control's mount probe asks for: the badge's fields
        // and nothing else, because this answer is a logged command row and the
        // panel's data belongs to the moment the panel is opened.
        const answer = await engine.probe(invocation.agent, parsed.dir, { slim: parsed.slim, fetch: parsed.fetch })
        return { kind: 'success', text: JSON.stringify(answer) }
      }
      try {
        if (parsed.action === 'auth') {
          const reported = await engine.authenticate({
            dir: parsed.dir,
            agent: invocation.agent,
            signal: invocation.signal,
          })
          return { kind: 'success', text: renderOutcome(reported) }
        }
        // The message box asks for this before anyone clicks commit: the answer is
        // the message itself — the subject, then the body when the model wrote one —
        // and nothing is committed or staged by it.
        if (parsed.action === 'message') {
          const suggestion = await engine.suggestMessage({
            dir: parsed.dir,
            files: parsed.files,
            agent: invocation.agent,
            signal: invocation.signal,
          })
          return {
            kind: 'success',
            text: [suggestion?.subject, suggestion?.body].filter((part) => typeof part === 'string' && part.length > 0).join('\n\n'),
          }
        }
        if (parsed.action === 'clone') {
          if (parsed.argument === undefined) {
            return { kind: 'error', text: 'usage: /github clone <owner/repo | url | path>' }
          }
          const cloned = await engine.clone({
            repo: parsed.argument,
            dir: parsed.dir,
            agent: invocation.agent,
            signal: invocation.signal,
          })
          return { kind: 'success', text: renderOutcome(cloned) }
        }
        if (parsed.action === 'init') {
          // With a URL this finishes the whole job — create if needed, record
          // `origin`, commit, push — so the action a session already knows can
          // publish, without depending on a newly added action name.
          if (parsed.argument !== undefined) {
            const published = await engine.initAndPublish({
              url: parsed.argument,
              message: parsed.message,
              markers: parsed.markers,
              dir: parsed.dir,
              agent: invocation.agent,
              signal: invocation.signal,
            })
            const publishedText = renderOutcome(published)
            return published.ok ? { kind: 'success', text: publishedText } : { kind: 'error', text: publishedText }
          }
          const initialized = await engine.init({
            dir: parsed.dir,
            agent: invocation.agent,
            signal: invocation.signal,
          })
          return { kind: 'success', text: renderOutcome(initialized) }
        }
        if (parsed.action === 'setup') {
          if (parsed.argument === undefined) {
            return {
              kind: 'error',
              text: 'usage: /github setup <owner/repo | url> [--dir <subdirectory>]\n\nCreate the repository on GitHub first, then run this to connect, commit, and push.',
            }
          }
          const connected = await engine.initAndPublish({
            url: parsed.argument,
            message: parsed.message,
            markers: parsed.markers,
            dir: parsed.dir,
            agent: invocation.agent,
            signal: invocation.signal,
          })
          const connectedText = renderOutcome(connected)
          return connected.ok ? { kind: 'success', text: connectedText } : { kind: 'error', text: connectedText }
        }
        const outcome = await engine.sync({
          action: parsed.action,
          repo: parsed.dir,
          message: parsed.message,
          files: parsed.files,
          markers: parsed.markers,
          staged: parsed.staged,
          stat: parsed.stat,
          // `switch <name>` and `delete-branch <name>` name their branch in the
          // positional argument; nothing else reads it.
          name: parsed.argument,
          create: parsed.create,
          from: parsed.from,
          force: parsed.force,
          keepMessage: parsed.keep,
          integrate: parsed.integrate,
          agent: invocation.agent,
          signal: invocation.signal,
        })
        const text = renderOutcome(outcome)
        return outcome.ok ? { kind: 'success', text } : { kind: 'error', text }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },
  })
}
