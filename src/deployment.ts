/** Plugin configuration and startup verification for repository access and agent CLI identities. */
import { LIMITS } from './limits.ts'
import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { Volatile } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { runAsWorker, sameDirectory, withoutDirectory, workerBin } from './infra/environment.ts'
import { SetupError } from './setup.ts'

const reason = (error: unknown): string => error instanceof Error ? error.message : String(error)
const absolute = (description: string) => s.string().pattern(process.platform === 'win32' ? /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i : /^\//).description(`${description} Absolute path.`)
/** Plugin configuration of the dsh-superagent entry. Volatile fields apply without a restart because dsh-superagent reads them on each use; changing `stateDir` remounts the plugin. */
export const Config = s.object({
  stateDir: absolute('Directory for the database, locks, worker shims, the agent\'s git configuration and, by default, the ticket directories.').required(),
  promptMaxChars: s.number().min(LIMITS.promptMaxChars.min).max(LIMITS.promptMaxChars.max).step(1).default(100000)
    .description('Largest saved prompt configuration, in characters.').volatile(),
  admissionContextMaxPages: s.number().min(LIMITS.admissionContextMaxPages.min).max(LIMITS.admissionContextMaxPages.max).step(1).default(10)
    .description('Pages of thread context one assessment may read.').volatile(),
  admissionContextTimeoutMs: s.number().min(LIMITS.admissionContextTimeoutMs.min).max(LIMITS.admissionContextTimeoutMs.max).step(1)
    .default(15000).description('Time limit of one context read during an assessment, in milliseconds.').volatile(),
})
export type DeploymentConfig = ReturnType<typeof Config>
export interface Machine {
  stateDir: string
  promptMaxChars: Volatile<number>
  admissionContextMaxPages: Volatile<number>
  admissionContextTimeoutMs: Volatile<number>
}
const MOVED: Record<string, string> = {
  repository: 'on the GitHub Source', branchPrefix: 'in the prepare command of the Execution settings', github: 'on the GitHub Source',
  feishu: 'on the Feishu Source', author: 'prompt text', repositoryPath: 'in the prepare command of the Execution settings',
  worktreeRoot: 'the ticket directory of the Execution settings', blockedCommands: 'in the Execution settings',
}

/** Read machine settings and reject unknown configuration keys (naming where deprecated keys moved). */
export function machineOf(config: DeploymentConfig): Machine {
  const unknown = Object.keys(config).filter(key => !(key in (Config.dict ?? {})))
  if (unknown.length) throw new Error(`dsh-superagent configuration has keys it does not use: ${unknown.map(key => MOVED[key] ? `${key} (now ${MOVED[key]})` : key).join(', ')}; docs/006-deployment.md lists the keys`)
  const { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs } = config
  return { stateDir, promptMaxChars, admissionContextMaxPages, admissionContextTimeoutMs }
}

export const GithubAccountsSchema = z.object({
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  cli: z.string().trim().default(''),
  configDir: z.string().trim().default(''),
})
/** Configuration fields of the GitLab Source that setup reads (self-hosted instances are addressed by baseUrl). */
export const GitlabAccountsSchema = z.object({
  baseUrl: z.string().trim().default(''),
  project: z.string().trim().default(''),
  cli: z.string().trim().default(''),
  email: z.string().trim().default(''),
  caCert: z.string().trim().default(''),
  configDir: z.string().trim().default(''),
})
export const FeishuBotSchema = z.object({ cli: z.string().trim().default(''), configDir: z.string().trim().default('') })
/** Source configuration keys that affect deployment setup and trigger a restart when changed. */
export const SETUP_FIELDS: Readonly<Record<string, readonly string[]>> = { github: Object.keys(GithubAccountsSchema.shape),
  gitlab: Object.keys(GitlabAccountsSchema.shape), feishu: Object.keys(FeishuBotSchema.shape) }

/**
 * Environment that tells glab which self-hosted instance, API host/port, protocol and CA to use. `GITLAB_HOST`
 * names the configuration host (without a port); `GITLAB_API_HOST` carries host:port and `GLAB_API_PROTOCOL` the scheme,
 * because glab rejects ports in `GITLAB_HOST` and otherwise defaults to HTTPS.
 */
export function gitlabCliEnvironment(baseUrl: string, caCert?: string, configDir?: string): Record<string, string> {
  const url = new URL(baseUrl)
  return {
    GITLAB_HOST: url.hostname,
    GITLAB_API_HOST: url.host,
    GLAB_API_PROTOCOL: url.protocol === 'http:' ? 'http' : 'https',
    ...(caCert ? { GLAB_CA_CERT: caCert, SSL_CERT_FILE: caCert } : {}),
    ...(configDir ? { GLAB_CONFIG_DIR: configDir } : {}),
  }
}

export interface GitlabAccount {
  baseUrl: string
  host: string
  project: string
  projectId: number
  webUrl: string
  cli: string
  login: string
  email: string
  noreply: string
  caCert?: string
  configDir?: string
}
export interface Deployment extends Machine {
  /** The git host this deployment acts on; GitHub when omitted for backwards compatibility. */
  provider?: 'github' | 'gitlab'
  repository: string
  github: { cli: string; login: string; noreply: string; configDir?: string }
  gitlab?: GitlabAccount
  feishu?: FeishuBot
}
export interface FeishuBot { cli: string; appId: string; brand: 'feishu' | 'lark'; botId: string; name: string; configDir?: string }

/** Resolve a command name or absolute path to an executable file, ignoring the worker shim directory. */
export function executable(name: string, path: string, exclude?: string): string {
  const windows = process.platform === 'win32'
  if ((name.includes('/') || (windows && name.includes('\\'))) && !isAbsolute(name)) throw new Error(`${name} must be a command name or an absolute path`)
  // Only native .exe/.com binaries on Windows. execFile cannot safely launch arbitrary
  // .cmd/.bat wrappers with untrusted API arguments. A bot config directory replaces those wrappers.
  const names = windows && !/\.(exe|com)$/i.test(name) ? [name + '.exe', name + '.com'] : [name]
  const candidates = isAbsolute(name) ? names : path.split(delimiter).map(dir => windows ? dir.replace(/^"|"$/g, '') : dir)
    .filter(dir => isAbsolute(dir) && !(exclude && sameDirectory(dir, exclude))).flatMap(dir => names.map(base => join(dir, base)))
  for (const candidate of candidates) {
    try { if (statSync(candidate).isFile()) { accessSync(candidate, constants.X_OK); return candidate } }
    catch { /* Not an executable file here; try the next PATH directory. */ }
  }
  throw new Error(`${name} is not an executable file${isAbsolute(name) ? '' : ' on PATH'}`)
}

function accountConfigDir(value: string, code: 'agentCliMissing' | 'gitlabCliMissing' | 'feishuCliFailed'): string | undefined {
  if (!value && process.platform !== 'win32') return undefined
  if (!value || !isAbsolute(value) || (process.platform === 'win32' && !/^(?:[a-z]:[\\/]|[\\/]{2})/i.test(value))) {
    throw new SetupError(code, { output: 'Set the absolute dedicated bot configuration directory (required on native Windows).' })
  }
  return value
}

export type Probe = (argv: string[], env?: Record<string, string>) => Promise<string>
/** Run startup checks through DSH's worker subprocess service with worker shims removed from PATH so a `gh` wrapper script reaches the real binary. */
export function workerProbe(subprocess: SubprocessRuntime, stateDir: string, cwd: string, signal: AbortSignal): Probe {
  const path = withoutDirectory(process.env.PATH ?? '', workerBin(stateDir))
  return (argv, env) => runAsWorker(subprocess, argv, cwd, AbortSignal.any([signal, AbortSignal.timeout(60_000)]), { ...env, PATH: path })
}

const GithubUser = z.object({ login: z.string().regex(/^[A-Za-z0-9-]+$/), id: z.number().int().positive() })
const RepositoryAccess = z.object({ name: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), push: z.boolean().nullable() })
function parsed<T>(schema: z.ZodType<T>, text: string): T | undefined {
  let value: unknown
  try { value = JSON.parse(text) } catch { return undefined /* Non-JSON output; the caller surfaces the setup failure. */ }
  const result = schema.safeParse(value)
  return result.success ? result.data : undefined
}
/** Verify the agent's GitHub CLI identity and push access to the configured repository. */
export async function resolveDeployment(machine: Machine, github: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GithubAccountsSchema.parse(github ?? {})
  const remote = accounts.repository
  if (!remote) throw new SetupError('repositoryUnset')
  if (!accounts.cli) throw new SetupError('agentCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('agentCliMissing', { output: reason(error) }) }
  const configDir = accountConfigDir(accounts.configDir, 'agentCliMissing')
  const env = configDir ? { GH_CONFIG_DIR: configDir } : undefined
  const text = await probe([cli, 'api', 'user'], env).catch((error: unknown) => { throw new SetupError('agentCliSignedOut', { output: reason(error) }) })
  const agent = parsed(GithubUser, text)
  if (!agent) throw new SetupError('agentCliNoAccount')
  // Use the canonical repository name returned by GitHub so renamed repositories match incoming notifications.
  const access = parsed(RepositoryAccess, await probe([cli, 'api', `repos/${remote}`, '--jq', '{name: .full_name, push: .permissions.push}'], env).catch((error: unknown) => {
    throw new SetupError('repositoryUnreadable', { account: agent.login, repository: remote, output: reason(error) })
  }))
  if (!access) throw new SetupError('repositoryUnreported', { repository: remote })
  const repository = access.name
  if (access.push !== true) throw new SetupError('repositoryReadOnly', { account: agent.login, repository })
  return { ...machine, repository, github: { cli, login: agent.login, noreply: `${agent.id}+${agent.login}@users.noreply.github.com`, ...configDir ? { configDir } : {} }, provider: 'github' as const }
}

const GitlabUser = z.object({ id: z.number().int().positive(), username: z.string().regex(/^[A-Za-z0-9_.-]+$/), email: z.string().nullish() })
const GitlabAccess = z.object({ access_level: z.number().int() }).nullish()
const GitlabProject = z.object({
  id: z.number().int().positive(), path_with_namespace: z.string().regex(/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/),
  web_url: z.string().url(), path: z.string().optional(),
  permissions: z.object({ project_access: GitlabAccess, group_access: GitlabAccess }).nullish(),
})
/**
 * Verify the agent's GitLab CLI (usually a glab wrapper signed in to a dedicated bot account) and push access to the
 * configured self-hosted project. All runtime API calls go through the wrapper and are restricted to this project.
 */
export async function resolveGitlabDeployment(machine: Machine, gitlab: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<Deployment> {
  const { stateDir } = machine
  const accounts = GitlabAccountsSchema.parse(gitlab ?? {})
  if (!accounts.baseUrl) throw new SetupError('gitlabUrlUnset')
  let url: URL
  try { url = new URL(accounts.baseUrl) } catch { throw new SetupError('gitlabUrlInvalid', { url: accounts.baseUrl }) }
  if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || (url.pathname && url.pathname !== '/' && url.pathname !== '')) {
    throw new SetupError('gitlabUrlInvalid', { url: accounts.baseUrl })
  }
  const baseUrl = `${url.protocol}//${url.host}`
  const host = url.host
  const project = accounts.project
  if (!project) throw new SetupError('gitlabProjectUnset')
  if (!/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(project)) throw new SetupError('gitlabProjectInvalid', { repository: project })
  if (!accounts.cli) throw new SetupError('gitlabCliUnset')
  let cli: string
  try { cli = executable(accounts.cli, path, workerBin(stateDir)) } catch (error) { throw new SetupError('gitlabCliMissing', { output: reason(error) }) }
  if (accounts.caCert && !isAbsolute(accounts.caCert)) throw new SetupError('gitlabCaCertInvalid', { file: accounts.caCert })
  // Use host (not host:port) as GITLAB_HOST, plus API host/protocol and CA, so glab reaches HTTP and custom-port instances.
  const configDir = accountConfigDir(accounts.configDir, 'gitlabCliMissing')
  const probeEnv = gitlabCliEnvironment(baseUrl, accounts.caCert, configDir)
  const api = (endpoint: string): Promise<string> => probe([cli, 'api', endpoint], probeEnv)
  const text = await api('user').catch((error: unknown) => { throw new SetupError('gitlabCliSignedOut', { output: reason(error) }) })
  const user = parsed(GitlabUser, text)
  if (!user) throw new SetupError('gitlabCliNoAccount')
  const accessText = await api(`projects/${encodeURIComponent(project)}`).catch((error: unknown) => {
    throw new SetupError('gitlabProjectUnreadable', { account: user.username, repository: project, output: reason(error) })
  })
  const details = parsed(GitlabProject, accessText)
  if (!details) throw new SetupError('gitlabProjectUnreported', { repository: project })
  const level = Math.max(details.permissions?.project_access?.access_level ?? 0, details.permissions?.group_access?.access_level ?? 0)
  if (level < 30) throw new SetupError('gitlabProjectReadOnly', { account: user.username, repository: details.path_with_namespace })
  const email = accounts.email || user.email || `${user.username}@users.noreply.${url.hostname}`
  return { ...machine, provider: 'gitlab', repository: details.path_with_namespace,
    github: { cli, login: user.username, noreply: email },
    gitlab: { baseUrl, host, project: details.path_with_namespace, projectId: details.id, webUrl: details.web_url, cli, login: user.username,
      email, noreply: email, ...accounts.caCert ? { caCert: accounts.caCert } : {}, ...configDir ? { configDir } : {} } }
}

const AuthStatus = z.object({ appId: z.string().regex(/^cli_[A-Za-z0-9]+$/), brand: z.enum(['feishu', 'lark']).default('feishu'), identities: z.object({ bot: z.object({ status: z.string() }) }) })
const BotInfo = z.object({ bot: z.object({ open_id: z.string().regex(/^ou_[A-Za-z0-9]+$/), app_name: z.string().default('') }) })
/**
 * Verify that the configured Feishu CLI is authenticated as a bot and restricted to strict mode `bot`.
 * Workers invoke this CLI as `lark-cli`, so a CLI that also permits a user identity would let workers act as that user.
 */
export async function resolveFeishuBot(machine: Machine, feishu: unknown, probe: Probe, path = process.env.PATH ?? ''): Promise<FeishuBot | undefined> {
  const { cli: name, configDir: requestedConfig } = FeishuBotSchema.parse(feishu ?? {})
  if (!name) return undefined
  const fail = (error: unknown): never => { throw error instanceof SetupError ? error : new SetupError('feishuCliFailed', { output: reason(error) }) }
  let cli = ''
  try { cli = executable(name, path, workerBin(machine.stateDir)) } catch (error) { fail(error) }
  const configDir = accountConfigDir(requestedConfig, 'feishuCliFailed')
  const run = (...args: string[]): Promise<string> => probe([cli, ...args], { LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1', ...configDir ? { LARKSUITE_CLI_CONFIG_DIR: configDir } : {} }).catch(fail)
  const text = await run('auth', 'status')
  const status = parsed(AuthStatus, text.slice(text.indexOf('{')))
  if (!status) return fail(new SetupError('feishuNoApp'))
  if (status.identities.bot.status !== 'ready') fail(new SetupError('feishuBotNotReady', { app: status.appId, status: status.identities.bot.status }))
  const mode = /strict-mode:\s*(\w+)/.exec(await run('config', 'strict-mode'))?.[1]
  if (mode !== 'bot') fail(new SetupError('feishuUserIdentity', { mode: mode ?? 'unknown' }))
  // `--format json` unwraps only `data`, whereas this endpoint returns the payload under `bot`.
  const info = parsed(BotInfo, (await run('api', 'GET', '/open-apis/bot/v3/info', '--as', 'bot', '--format', 'ndjson')).split('\n')[0] ?? '')
  if (!info) return fail(new SetupError('feishuNoBot'))
  return { cli, appId: status.appId, brand: status.brand, botId: info.bot.open_id, name: info.bot.app_name, ...configDir ? { configDir } : {} }
}
