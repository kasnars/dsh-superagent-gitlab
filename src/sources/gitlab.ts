/** GitLab Source kind definition, REST API v4 polling loop over self-hosted GitLab, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type Thread, type Trigger } from '../core/index.ts'
import { GitlabAccountsSchema } from '../deployment.ts'
import { validItems, type Tally } from '../infra/commands.ts'
import { sameName, escapeRegExp } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { sendGitlab, gitlabLink } from './gitlab-channel.ts'
import { gitlabThreadContext } from './gitlab-read.ts'
import { gitlabItemPath, readGitlabConversation } from './gitlab-read.ts'
import { SOURCE, gitlabItemTrigger, gitlabNoteTrigger, gitlabThreadKey, GitlabItemSchema, GitlabNoteSchema,
  type GitlabItem, type GitlabItemKind, type GitlabNote } from './gitlab-trigger.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import { cursorAt, pause, polled } from './poll.ts'

const GitlabConfigSchema = GitlabAccountsSchema.extend({
  pollSeconds: z.number().int().min(15).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false),
  observeMrs: z.boolean().default(false),
  observeComments: z.boolean().default(false),
}).strict()
export type GitlabConfig = z.infer<typeof GitlabConfigSchema>
const OBSERVED = { issue: 'observeIssues', mr: 'observeMrs', comment: 'observeComments' } as const
type Scope = keyof typeof OBSERVED
const scopeOf = (meta: Record<string, unknown>): Scope | undefined => meta.kind === 'issue' ? 'issue' : meta.kind === 'mr' ? 'mr' : meta.kind === 'comment' ? 'comment' : undefined

export const gitlabKind: SourceKind<GitlabConfig> = {
  kind: SOURCE,
  title: { zh: 'GitLab', en: 'GitLab' },
  description: { zh: '自建 GitLab 项目的机器人账号；轮询接收 Issue、Merge Request 和评论里 @ 它的消息，并可回复评论。', en: 'The agent\'s account on a self-hosted GitLab project; polls Issues, Merge Requests and comments that mention it, and replies in the conversation.' },
  schema: GitlabConfigSchema,
  fields: [
    { key: 'baseUrl', type: 'text', label: { zh: 'GitLab 地址', en: 'GitLab base URL' },
      hint: { zh: '自建实例根地址，如 https://gitlab.example.com 或 http://10.0.0.10:90（不要带路径）。', en: 'Root URL of the self-hosted instance, such as https://gitlab.example.com or http://10.0.0.10:90 (without a path).' } },
    { key: 'project', type: 'text', pattern: '[A-Za-z0-9_./-]+', label: { zh: '监听的项目', en: 'Project' },
      hint: { zh: '项目路径 group/project 或 group/subgroup/project；保存时检查机器人账号能否读取并推送。', en: 'Project path group/project or group/subgroup/project; saving checks that the bot account can read and push.' } },
    { key: 'cli', type: 'text', label: { zh: '智能体的 GitLab CLI', en: 'Agent GitLab CLI' },
      hint: { zh: '通常是设置 GLAB_CONFIG_DIR 并以机器人账号登录的 glab 包装脚本。', en: 'Usually a glab wrapper setting GLAB_CONFIG_DIR and signed in to the bot account.' } },
    { key: 'email', type: 'text', advanced: true, label: { zh: '提交邮箱（可选）', en: 'Commit email (optional)' },
      hint: { zh: '留空时使用 GitLab 账号邮箱或 username@users.noreply.<host>。', en: 'When empty, uses the GitLab account email or username@users.noreply.<host>.' } },
    { key: 'caCert', type: 'text', advanced: true, label: { zh: '自签 CA 证书路径（可选）', en: 'Custom CA certificate path (optional)' },
      hint: { zh: '内网 HTTPS 自签证书的绝对路径；同时用于 glab 和 worker 的 git。', en: 'Absolute path to an internal CA certificate; used by glab and worker git.' } },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 15, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收项目里的新 Issue', en: 'Receive new Issues in the project' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。', en: 'New Issues that do not mention the agent are received too and the Policy decides.' } },
    { key: 'observeMrs', type: 'switch', label: { zh: '接收项目里的新 MR', en: 'Receive new Merge Requests' },
      hint: { zh: '打开后，没有 @ 智能体的新 Merge Request 也会收到，由策略的接收表决定是否成为候选。', en: 'New Merge Requests that do not mention the agent are received too and the Policy decides.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收项目里的评论', en: 'Receive comments in the project' },
      hint: { zh: '打开后，Issue 和 MR 上没有 @ 智能体的评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments that do not mention the agent are received too and the Policy decides.' } },
  ],
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...(row ? { row } : {}) }
  },
  health: ['gitlab'],
  channel: { send: sendGitlab, link: gitlabLink },
  threadContext: gitlabThreadContext,
  find: query => {
    const value = query.trim()
    const mr = /^!(\d+)$/.exec(value) ?? /\/-\/merge_requests\/(\d+)(?:[?#].*)?$/.exec(value)
    const issue = /^#?(\d+)$/.exec(value) ?? /\/-\/issues\/(\d+)(?:[?#].*)?$/.exec(value)
    const threads = mr ? [`${SOURCE}:mr:${mr[1]}`] : issue ? [`${SOURCE}:issue:${issue[1]}`] : []
    return { threads, terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1).regex(/^[A-Za-z0-9_.-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().min(1).regex(/^[A-Za-z0-9_.-]+$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 GitLab 账号', en: 'GitLab accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Username' }, pattern: '[A-Za-z0-9_.\\-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bot accounts whose comments may become candidates' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Username' }, pattern: '[A-Za-z0-9_.\\-]+' }] }],
    explicit: { zh: '名单里的账号在 Issue、MR 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue, Merge Request or comment.' },
    rows(stored) {
      const config = GitlabConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: Localized) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issue', { zh: '新 Issue', en: 'New Issues' }), row('mr', { zh: '新 MR', en: 'New Merge Requests' }),
        row('comment', { zh: '评论', en: 'Comments' })]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITLAB_BASE_URL', description: { zh: '这个来源监听的 GitLab 实例根地址', en: 'Base URL of the GitLab instance this Source watches' } },
      { key: 'DSH_SUPERAGENT_GITLAB_PROJECT', description: { zh: '这个来源监听的 GitLab 项目路径', en: 'GitLab project path this Source watches' } },
      { key: 'DSH_SUPERAGENT_GITLAB_ACCOUNT', description: { zh: '智能体的 GitLab 账号；glab 以它登录，用 glab 执行 GitLab 操作', en: 'The agent\'s GitLab account. glab is signed in to it; use glab for GitLab operations' } },
      { key: 'DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱', en: 'Commit email of the agent\'s GitLab account' } },
      { key: 'DSH_SUPERAGENT_GITLAB_NUMBER', description: { zh: '接下工单的 Issue 或 MR 编号；不是从 GitLab 来的时为空', en: 'Number of the Issue or MR that started the ticket; empty otherwise' } },
      { key: 'DSH_SUPERAGENT_GITLAB_KIND', description: { zh: '接下工单的对象类型：issue、mr 或 comment；不是从 GitLab 来的时为空', en: 'issue, mr or comment that started the ticket; empty otherwise' } },
    ],
    values: ({ deployment, trigger }) => {
      const target = deployment.gitlab
      const fromSource = trigger?.threads[0]?.source === SOURCE
      const number = fromSource ? Number(trigger?.meta.number) || 0 : 0
      return {
        DSH_SUPERAGENT_GITLAB_BASE_URL: target?.baseUrl ?? '',
        DSH_SUPERAGENT_GITLAB_PROJECT: target?.project ?? deployment.repository,
        DSH_SUPERAGENT_GITLAB_ACCOUNT: target?.login ?? '',
        DSH_SUPERAGENT_GITLAB_COMMIT_EMAIL: target?.email ?? '',
        DSH_SUPERAGENT_GITLAB_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITLAB_KIND: fromSource ? String(trigger?.meta.issueKind ?? trigger?.meta.kind ?? '') : '',
      }
    },
  },
  facts: (deployment): Record<string, Localized | string> => deployment?.provider === 'gitlab' && deployment.gitlab ? {
    cli: { zh: `当前账号 @${deployment.gitlab.login}`, en: `Current account @${deployment.gitlab.login}` },
  } : {},
}

export const name = 'dsh-superagent-gitlab'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(gitlabKind), 'gitlab: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, gitlabKind)
    const controller = new AbortController()
    const running = watch(source, controller.signal).catch((error: unknown) => {
      source.report('gitlab', { state: 'error', detail: String(error) })
    })
    return async () => { controller.abort(); await running }
  })
}

export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  if (!ctx.configured()) { ctx.report('gitlab', health('paused', 'setupPending')); return }
  if (ctx.deployment.provider !== 'gitlab') { ctx.report('gitlab', health('paused', 'sourceOff')); return }
  let failuresBeforeError = 3
  while (!signal.aborted) {
    const config = ctx.config<GitlabConfig>(SOURCE)
    try {
      if (config) { failuresBeforeError = config.failuresBeforeError; await pollRound(ctx, signal) }
      else ctx.report('gitlab', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, failuresBeforeError, error)
      if (!signal.aborted && failed) ctx.report('gitlab', failed)
    }
    await pause(Math.max(15, ctx.config<GitlabConfig>(SOURCE)?.pollSeconds ?? 60) * 1000, signal)
  }
}

interface Round {
  started: string; signal?: AbortSignal | undefined
  read: Set<string>; failures: string[]; tally: Tally
}
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, read: new Set<string>(), failures: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)

/** Helper text for GitLab timestamps; returns epoch ms or NaN. */
const timeOf = (item: { updated_at?: string | null; created_at?: string | null }): number => Date.parse(item.updated_at ?? item.created_at ?? '')

async function readNotes(ctx: SourceContext, round: Round, item: GitlabItem, kind: GitlabItemKind, since: string, agent: string): Promise<void> {
  const base = gitlabItemPath(kind, item.iid)
  const notes = await ctx.commands.withSignal(round.signal).glabPages(GitlabNoteSchema, `${base}/notes?sort=asc&order_by=created_at`, round.tally)
  for (const note of notes) {
    if (stopped(ctx, round)) throw new Error('The GitLab Source stopped during the poll')
    if (note.system || note.internal) continue
    if (sameName(note.author.username, agent)) continue
    if (!Number.isFinite(timeOf(note)) || timeOf(note) < Date.parse(since)) continue
    if (note.type === 'DiffNote' && !(note.body ?? '').trim()) continue
    const trigger = gitlabNoteTrigger(note, item, kind, agent)
    if (trigger?.text) await ctx.receive(trigger)
  }
}

function describeItem(ctx: SourceContext, item: GitlabItem, kind: GitlabItemKind): void {
  const thread = gitlabThreadKey(kind, item.iid)
  ctx.threads.patch(thread, { title: item.title, number: item.iid, isPr: kind === 'mr', url: item.web_url,
    ...(kind === 'mr' ? { sourceBranch: item.source_branch ?? '', targetBranch: item.target_branch ?? '' } : {}) })
  const label = kind === 'mr' ? `!${item.iid} ${item.title}` : `#${item.iid} ${item.title}`
  ctx.threads.describe(thread, { label, url: item.web_url, facts: { number: { value: kind === 'mr' ? `!${item.iid}` : `#${item.iid}` } } })
}

async function pollItem(ctx: SourceContext, round: Round, item: GitlabItem, kind: GitlabItemKind, since: string, agent: string): Promise<void> {
  if (stopped(ctx, round)) throw new Error('The GitLab Source stopped during the poll')
  if (!sameName(item.author.username, agent) && Date.parse(item.created_at) >= Date.parse(since)) {
    await ctx.receive(gitlabItemTrigger(item, kind, agent))
  }
  describeItem(ctx, item, kind)
  round.read.add(gitlabThreadKey(kind, item.iid))
  await readNotes(ctx, round, item, kind, since, agent)
}

async function pollStream(ctx: SourceContext, round: Round, path: string, kind: GitlabItemKind, since: string, agent: string): Promise<GitlabItem[]> {
  const separator = path.includes('?') ? '&' : '?'
  const query = `${path}${separator}scope=all&updated_after=${encodeURIComponent(since)}&sort=asc&order_by=updated_at`
  return ctx.commands.withSignal(round.signal).glabPages(GitlabItemSchema, query, round.tally)
}

async function pollThread(ctx: SourceContext, round: Round, thread: Thread, since: string, agent: string): Promise<void> {
  const [kind, raw] = thread.ref.id.split(':') as [GitlabItemKind | undefined, string | undefined]
  const iid = Number(raw)
  if ((kind !== 'issue' && kind !== 'mr') || !iid) throw new Error(`Subscribed Thread has no GitLab Issue or MR: ${thread.key}`)
  const item = GitlabItemSchema.parse(JSON.parse(await ctx.commands.withSignal(round.signal).glabRaw(gitlabItemPath(kind, iid))))
  round.read.add(thread.key)
  describeItem(ctx, item, kind)
  await readNotes(ctx, round, item, kind, since, agent)
  ctx.state.set(KV.gitlab.thread(thread.key), cursorAt(round.started))
}

/**
 * One GitLab polling round: Issues and Merge Requests updated since the last cursor, their recent notes, and subscribed
 * subscribed Thread notes. Stable Trigger IDs make the overlap window idempotent; individual failures are collected and fail the round.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const config = ctx.config<GitlabConfig>(SOURCE)
  const target = ctx.deployment.gitlab
  if (!config) throw new Error('The GitLab Source is off')
  if (!target) throw new Error('The deployment has no GitLab account')
  const round = newRound(signal)
  const since = ctx.state.get(KV.gitlab.since) ?? round.started
  let issues = 0
  let mrs = 0
  for (const [path, kind] of [['issues', 'issue'], ['merge_requests', 'mr']] as const) {
    try {
      const items = await pollStream(ctx, round, path, kind, since, target.login)
      if (kind === 'issue') issues = items.length; else mrs = items.length
      for (const item of items) await pollItem(ctx, round, item, kind, since, target.login)
    } catch (error) {
      if (stopped(ctx, round)) return
      round.failures.push(`${path}: ${String(error)}`)
    }
  }
  for (const thread of ctx.threads.subscribed(SOURCE)) {
    if (stopped(ctx, round)) return
    if (round.read.has(thread.key) || !polled(ctx, thread)) continue
    const cursor = ctx.state.get(KV.gitlab.thread(thread.key)) ?? since
    try { await pollThread(ctx, round, thread, cursor, target.login) }
    catch (error) {
      if (stopped(ctx, round)) return
      ctx.threads.patch(thread.key, { pollError: String(error) })
      round.failures.push(`${thread.key}: ${String(error)}`)
    }
  }
  if (signal?.aborted) return
  ctx.state.set(KV.gitlab.since, cursorAt(round.started))
  if (round.failures.length) throw new Error(`${round.failures.length} GitLab reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  ctx.report('gitlab', { state: 'ready', detail: `${issues} issues, ${mrs} MRs${round.tally.skipped ? `, ${round.tally.skipped} unreadable skipped` : ''}`, at: round.started })
}
// Re-export the parser used by tests of thread context resources.
export { readGitlabConversation }
