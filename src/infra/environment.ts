/**
 * Process environment and CLI shims that bind git, gh, and lark-cli to the deployment's accounts and block disallowed commands.
 * Variables read by workers avoid `KEY|PASSWORD|SECRET|TOKEN` in their names because DSH strips credential-shaped variables from child environments.
 * Provides default-path guardrails rather than an OS-level security boundary, as workers run under the operator's OS user.
 */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import type { SubprocessOutputReader, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { gitlabCliEnvironment, type Deployment } from '../deployment.ts'
import { SetupError } from '../setup.ts'
import { CliError } from './commands.ts'
import { isWindowsShim, windowsShimSource, writeWindowsShim } from './windows-shim.ts'

const MARKER = '# Written by dsh-superagent on every start; edits are lost.'
/** Markers of files written under the project's earlier names (`dsh-tag`, `dsh-go`, `dsh-freelancer`), which `dsh-superagent` owns and replaces too. */
const LEGACY_MARKERS = ['dsh-tag', 'dsh-go', 'dsh-freelancer'].map(name => `# Written by ${name} on every start; edits are lost.`)
/** Commands workers need, which `blockedCommands` cannot block: the shims and git. */
export const WORKER_COMMANDS: readonly string[] = ['gh', 'glab', 'git', 'lark-cli']
export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`
export const credentialHelper = (cli: string): string => `!${shellQuote(process.platform === 'win32' ? cli.replaceAll('\\', '/') : cli)} auth git-credential`
const shimName = (name: string): string => process.platform === 'win32' ? name.toLowerCase().replace(/\.exe$/i, '') + '.exe' : name
const nativeHelper = (deployment: Pick<Deployment, 'stateDir' | 'provider' | 'github' | 'gitlab'>): string => process.platform === 'win32' || deployment.gitlab?.configDir || deployment.github.configDir
  ? join(workerBin(deployment.stateDir), shimName(deployment.provider === 'gitlab' ? 'glab' : 'gh'))
  : deployment.provider === 'gitlab' ? deployment.gitlab?.cli ?? '' : deployment.github.cli
/** Credential section for the configured git host: `https://gitlab.example.com` for a self-hosted GitLab, else GitHub. */
export function gitCredentialScope(deployment: Pick<Deployment, 'provider' | 'gitlab'>): string {
  if (deployment.provider === 'gitlab' && deployment.gitlab) {
    const url = new URL(deployment.gitlab.baseUrl)
    return `${url.protocol}//${url.host}`
  }
  return 'https://github.com'
}

export function sameDirectory(a: string, b: string): boolean {
  const real = (path: string): string => { try { return realpathSync(path) } catch { return resolve(path) } }
  return process.platform === 'win32' ? real(a).toLowerCase() === real(b).toLowerCase() : real(a) === real(b)
}
export function withoutDirectory(path: string, dir: string): string {
  return path.split(delimiter).filter(entry => !sameDirectory(process.platform === 'win32' ? entry.replace(/^"|"$/g, '') : entry, dir)).join(delimiter)
}

/**
 * The variables that tell git which repository, work tree and index to act on. A host started inside git, such as by
 * `git rebase --exec`, passes them on, and a git started below it would act on that repository. GIT_CEILING_DIRECTORIES is
 * kept: it names no repository, and it stops git's search for one where the operator chose.
 */
export const GIT_LOCATION: readonly string[] = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']

/**
 * Returns environment variable overrides that strip ambient GitHub tokens, interactive prompts, the repository the host's own
 * environment may name, and operator git identity/config overrides.
 */
export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined, GITHUB_TOKEN: undefined, GLAB_TOKEN: undefined, GITLAB_TOKEN: undefined, GITLAB_ACCESS_TOKEN: undefined,
    GITLAB_HOST: undefined, GITLAB_API_HOST: undefined, GLAB_API_PROTOCOL: undefined, OAUTH_TOKEN: undefined, CI_JOB_TOKEN: undefined, GLAB_CONFIG_DIR: undefined,
    // A worker's git finds the repository from its directory, never from the host's environment.
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir), GIT_CONFIG_NOSYSTEM: '1',
    // Clear environment git config overrides; configuration passed through the environment would otherwise reach every git command the agent runs.
    GIT_CONFIG_COUNT: undefined, GIT_CONFIG_PARAMETERS: undefined,
    // When the credential helper has no answer, git must fail rather than prompt; `GIT_ASKPASS: ''` also overrides `core.askPass` and `SSH_ASKPASS`.
    GIT_ASKPASS: '', SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: '0',
    // Clear operator commit identity variables; prompts specify commit identity and operator env vars would override what a worker sets.
    GIT_AUTHOR_NAME: undefined, GIT_COMMITTER_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined,
  }
}

/** True when a regular file starts with the dsh-superagent marker in its first two lines; a symbolic link, directory, or other non-regular file never counts as written by dsh-superagent. */
async function written(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  if (process.platform === 'win32' && file.toLowerCase().endsWith('.exe')) return isWindowsShim(file)
  const head = (await readFile(file, 'utf8')).split('\n', 2)
  return [MARKER, ...LEGACY_MARKERS].some(marker => head.includes(marker))
}
async function own(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !await written(file) } catch { /* The file does not exist yet. */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode })
  await rename(temporary, file)
}

/**
 * Atomically writes worker CLI shims and the isolated git configuration file into the state directory, refusing to overwrite foreign files.
 * Each shim strips the shim directory from PATH before exec so wrapper scripts resolving `gh` or `lark-cli` by name reach the real binary.
 */
export async function writeEnvironment(deployment: Pick<Deployment, 'stateDir' | 'repository' | 'github' | 'gitlab' | 'provider' | 'feishu'>, blockedCommands: readonly string[]): Promise<void> {
  const { stateDir, repository, github, feishu } = deployment
  const gitlab = deployment.provider === 'gitlab' ? deployment.gitlab : undefined
  const account = gitlab?.login ?? github.login
  const cli = gitlab?.cli ?? github.cli
  const scope = gitCredentialScope(deployment)
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })
  const before = await readdir(dir)
  for (const name of before) { const file = join(dir, name); if (!await written(file)) throw new SetupError('foreignFile', { file }) }
  // Workers may be running concurrently: write each shim to a temp file and atomically rename it so no command ever resolves past the shim directory.
  const kept = new Set<string>()
  const shim = async (name: string, body: string, program?: string, env: Record<string, string> = {}, message = ''): Promise<void> => {
    if (process.platform === 'win32') {
      const file = shimName(name)
      await writeWindowsShim(join(dir, file), windowsShimSource(program, env, message, dir))
      kept.add(file)
      return
    }
    const temporary = join(dir, `.${name}.${process.pid}.tmp`)
    await writeFile(temporary, `#!/bin/sh\n${MARKER}\n${body}\n`, { mode: 0o755 })
    await rename(temporary, join(dir, name))
    kept.add(name)
  }
  const withoutShims = [
    `self=${shellQuote(dir)}`, 'rest=', 'IFS=:', 'set -f',
    'for entry in $PATH; do [ "$entry" = "$self" ] || rest="${rest:+$rest:}$entry"; done',
    'set +f', 'unset IFS', 'PATH=$rest', 'export PATH',
  ].join('\n')
  const run = (program: string): string => `${withoutShims}\nexec ${shellQuote(program)} "$@"`
  const fail = (message: string): string => `echo ${shellQuote(message)} >&2\nexit 1`
  const launch = async (name: string, program: string, env: Record<string, string> = {}) => {
    const lines = Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)}`)
    if (lines.length) lines.push(`export ${Object.keys(env).join(' ')}`)
    await shim(name, [...lines, run(program)].join('\n'), program, env)
  }
  const block = (name: string, message: string) => shim(name, fail(message), undefined, {}, message)
  if (gitlab) {
    const glabEnv = { ...gitlabCliEnvironment(gitlab.baseUrl, gitlab.caCert, gitlab.configDir), GLAB_CHECK_UPDATE: 'false' }
    await launch('glab', cli, glabEnv)
    await block('gh', `gh is unavailable in this GitLab installation; use glab, which acts as ${account}.`)
  } else await launch('gh', cli, github.configDir ? { GH_CONFIG_DIR: github.configDir } : {})
  if (feishu) await launch('lark-cli', feishu.cli, feishu.configDir ? { LARKSUITE_CLI_CONFIG_DIR: feishu.configDir } : {})
  else await block('lark-cli', 'lark-cli is unavailable: this installation has no Feishu bot.')
  for (const name of new Set(blockedCommands.filter(name => !WORKER_COMMANDS.includes(process.platform === 'win32' ? name.toLowerCase().replace(/\.exe$/i, '') : name)))) {
    await block(name, `${name} is blocked in this installation; use ${gitlab ? 'glab' : 'gh'}, which acts as ${account}.`)
  }
  for (const name of before) if (!kept.has(name)) await unlink(join(dir, name))
  const gitlabRemote = gitlab?.baseUrl ?? 'https://github.com'
  const gitlabHost = gitlab?.host ?? 'github.com'
  await own(workerGitConfig(stateDir), [
    MARKER,
    // Make git refuse to commit without an explicit identity set by the worker instead of guessing from the operator's OS user.
    '[user]', '\tuseConfigOnly = true',
    '[credential]', '\thelper =',
    `[credential "${scope}"]`, `\thelper = ${gitQuote(credentialHelper(nativeHelper(deployment)))}`,
    `[url "${gitlabRemote}/"]`, `\tinsteadOf = git@${gitlabHost}:`, `\tinsteadOf = ssh://git@${gitlabHost}/`,
    ...(gitlab?.caCert ? ['[http]', `\tsslCAInfo = ${gitQuote(gitlab.caCert)}`] : []),
    // Include Git LFS filters because the operator's global gitconfig (which usually holds them) is ignored.
    '[filter "lfs"]', '\tclean = git-lfs clean -- %f', '\tsmudge = git-lfs smudge -- %f', '\tprocess = git-lfs filter-process', '\trequired = true',
  ].join('\n') + '\n')
}

/** Applies environment overrides and prepends worker shims to `process.env.PATH`, returning a restore callback. */
export function applyEnvironment(variables: Record<string, string | undefined>, stateDir: string, path: string): () => void {
  const values = { ...variables, PATH: [workerBin(stateDir), path].join(delimiter) }
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]))
  const apply = (env: Record<string, string | undefined>): void => { for (const [name, value] of Object.entries(env)) { if (value === undefined) delete process.env[name]; else process.env[name] = value } }
  apply(values)
  return () => { apply(previous) }
}

/** PowerShell's encoded command avoids its argument re-parsing of quotes and Unicode. */
export function prepareArgv(command: string, platform = process.platform): string[] {
  return platform === 'win32' ? ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')] : ['sh', '-c', command]
}

/** Spawns a command through the DSH subprocess runtime, which strips credential-shaped environment variables. */
export async function runAsWorker(subprocess: SubprocessRuntime, argv: string[], cwd: string, signal: AbortSignal, env?: Record<string, string>): Promise<string> {
  const handle = subprocess.spawn({ argv, cwd, graceMs: 2000, signal, ...env ? { env } : {}, stdio: { stdin: 'ignore', stdout: { maxBytes: 1 << 20 }, stderr: { maxBytes: 1 << 16 } } })
  const { exitCode } = await handle.done
  const read = (reader: SubprocessOutputReader | undefined): string => reader?.readFrom(0).text ?? ''
  if (exitCode === 0) return read(handle.collected.stdout)
  const ended = exitCode === null ? 'was stopped before it finished' : `exited with ${exitCode}`
  throw new CliError(read(handle.collected.stderr).trim() || `${argv.join(' ')} ${ended}`, undefined, exitCode ?? undefined)
}

/** Verifies that worker git invocations resolve the deployment's git credential helper. */
export async function verifyEnvironment(deployment: Pick<Deployment, 'github' | 'gitlab' | 'provider' | 'stateDir'>, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const { stateDir } = deployment
  const cli = nativeHelper(deployment)
  const scope = gitCredentialScope(deployment)
  // `-z` separates fields with NUL and never quotes paths.
  const helpers = (await runAsWorker(subprocess, ['git', 'config', '-z', '--show-origin', '--get-all', `credential.${scope}.helper`], stateDir, AbortSignal.any([signal, AbortSignal.timeout(60_000)])).catch(() => '')).split('\0')
  if (helpers.length !== 3 || !helpers[0]?.startsWith('file:') || !sameDirectory(helpers[0].slice(5), workerGitConfig(stateDir)) || helpers[1] !== credentialHelper(cli) || helpers[2] !== '') throw new SetupError('gitTooOld')
}

/**
 * Verifies that a ticket directory's local or worktree git config defines no custom `credential.*` or `http.*extraheader`
 * keys, which the agent's git would read from the repository's own config and act on.
 */
export async function verifyDirectory(directory: string, subprocess: SubprocessRuntime, signal: AbortSignal): Promise<void> {
  const keys = ['git', 'config', '-z', '--show-scope', '--get-regexp', '^(credential\\..*|http\\..*extraheader)$']
  // `git config --get-regexp` exits with code 1 when no keys match.
  const output = await runAsWorker(subprocess, keys, directory, AbortSignal.any([signal, AbortSignal.timeout(60_000)]))
    .catch((error: unknown) => { if (error instanceof CliError && error.exitCode === 1) return ''; throw error })
  const scoped = output.split('\0')
  const local = scoped.flatMap((scope, index) => index % 2 === 0 && (scope === 'local' || scope === 'worktree') ? [scoped[index + 1]!.split('\n')[0]!] : [])
  if (local.length) throw new Error(`The git configuration of the repository in ${directory} sets ${local.join(', ')}, which the agent's git would also read; remove them.`)
}
