/** GitLab Source kind definition, REST API v4 polling loop over self-hosted GitLab, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { key, type Thread, type ThreadFact, type Trigger } from '../core/index.ts'
import { GitlabAccountsSchema } from '../deployment.ts'
import { validItems, type Tally } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { sendGitlab, gitlabLink } from './gitlab-channel.ts'
import { gitlabThreadContext, readGitlabConversation } from './gitlab-read.ts'
import { SOURCE, gitlabItemTrigger, gitlabNoteTrigger, gitlabThreadKey, GitlabItemSchema, GitlabNoteSchema, GitlabDiscussionSchema,
  GitlabJobSchema, GitlabPipelineSchema, branchCiTrigger, mrCiTrigger, pipelineFailures, pipelineRunning, pipelineSummary,
  type GitlabItem, type GitlabItemKind, type GitlabNote, type GitlabJob, type GitlabPipeline } from './gitlab-trigger.ts'
import { gitlabItemPath } from './gitlab-read.ts'
import { gitlabMrsOf, observeGitlabMr, readGitlabMr } from './gitlab-pull.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import type { Localized, SourceKind } from './kind.ts'
import { cursorAt, pause, polled } from './poll.ts'

const GitlabConfigSchema = GitlabAccountsSchema.extend({
  pollSeconds: z.number().int().min(15).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false),
  observeMrs: z.boolean().default(false),
  observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
}).strict()
export type GitlabConfig = z.infer<typeof GitlabConfigSchema>
const OBSERVED = { issue: 'observeIssues', mr: 'observeMrs', comment: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
const scopeOf = (meta: Record<string, unknown>): Scope | undefined =>
  meta.ci === true ? typeof meta.branch === 'string' ? 'ci' : undefined
    : meta.kind === 'issue' ? 'issue' : meta.kind === 'mr' ? 'mr' : meta.kind === 'comment' ? 'comment' : undefined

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
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 Pipeline CI', en: 'Receive the default branch Pipeline CI' },
      hint: { zh: '打开后，默认分支的 Pipeline 失败和恢复会收到，由策略的接收表决定是否成为候选。', en: 'Failures of the default branch pipeline, and its recovery, are received and the Policy decides.' } },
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
        row('comment', { zh: '评论', en: 'Comments' }),
        { id: 'ci' as const, label: { zh: '默认分支的 Pipeline CI', en: 'Default branch Pipeline CI' },
          note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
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
      { key: 'DSH_SUPERAGENT_GITLAB_PR_HEAD', description: { zh: '接下工单的 MR 的 head 引用 refs/merge-requests/<编号>/head；不是 MR 时为空', en: 'Head ref refs/merge-requests/<number>/head of the MR that started the ticket; empty when it was not an MR' } },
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
        DSH_SUPERAGENT_GITLAB_PR_HEAD: number && trigger?.meta.isPr === true ? `refs/merge-requests/${number}/head` : '',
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

interface NoteEntry { note: GitlabNote; discussion?: { id: string; inline?: boolean; rootId?: number } }
/** Reads all notes of an Item: Issue notes from `/notes`, Merge Request notes from `/discussions` so diff threads keep their discussion ID. */
async function readNoteEntries(ctx: SourceContext, round: Round, item: GitlabItem, kind: GitlabItemKind): Promise<NoteEntry[]> {
  const base = gitlabItemPath(kind, item.iid)
  const commands = ctx.commands.withSignal(round.signal)
  if (kind === 'mr') {
    const discussions = await commands.glabPages(GitlabDiscussionSchema, `${base}/discussions`, round.tally)
    return discussions.flatMap(discussion => {
      const inline = discussion.individual_note !== true && discussion.notes.some(note => note.type === 'DiffNote' || !!note.position)
      const rootId = discussion.notes[0]?.id
      return discussion.notes.map(note => ({ note, discussion: { id: discussion.id, inline, ...(rootId != null ? { rootId } : {}) } }))
    })
  }
  const notes = await commands.glabPages(GitlabNoteSchema, `${base}/notes?sort=asc&order_by=created_at`, round.tally)
  return notes.map(note => ({ note }))
}
async function readNotes(ctx: SourceContext, round: Round, item: GitlabItem, kind: GitlabItemKind, since: string, agent: string): Promise<void> {
  const entries = await readNoteEntries(ctx, round, item, kind)
  for (const { note, discussion } of entries) {
    if (stopped(ctx, round)) throw new Error('The GitLab Source stopped during the poll')
    if (note.system || note.internal) continue
    if (sameName(note.author.username, agent)) continue
    if (!Number.isFinite(timeOf(note)) || timeOf(note) < Date.parse(since)) continue
    if (note.type === 'DiffNote' && !(note.body ?? '').trim()) continue
    const trigger = gitlabNoteTrigger(note, item, kind, agent, discussion)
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
  // A default-branch pipeline Thread has no Issue or MR to read; its CI arrives as Triggers.
  if (thread.ref.id.startsWith('ci:')) return
  const [kind, raw] = thread.ref.id.split(':') as [GitlabItemKind | undefined, string | undefined]
  const iid = Number(raw)
  if ((kind !== 'issue' && kind !== 'mr') || !iid) throw new Error(`Subscribed Thread has no GitLab Issue or MR: ${thread.key}`)
  const item = GitlabItemSchema.parse(JSON.parse(await ctx.commands.withSignal(round.signal).glabRaw(gitlabItemPath(kind, iid))))
  round.read.add(thread.key)
  describeItem(ctx, item, kind)
  await readNotes(ctx, round, item, kind, since, agent)
  ctx.state.set(KV.gitlab.thread(thread.key), cursorAt(round.started))
}

/** GitLab pipeline fact shown on MR and default-branch CI Threads. */
function pipelineFact(pipeline: GitlabPipeline, jobs: readonly GitlabJob[]): ThreadFact {
  const failed = pipelineFailures(jobs)
  const running = pipelineRunning(jobs)
  if (failed.length || pipeline.status === 'failed') {
    return { label: { zh: 'CI 失败', en: 'CI failed' }, value: String(failed.length || 1), problem: true }
  }
  if (running.length || ['pending', 'running', 'created', 'preparing', 'waiting_for_resource'].includes(pipeline.status)) {
    return { label: { zh: 'CI 进行中', en: 'CI running' }, value: String(running.length || 1) }
  }
  if (pipeline.status === 'canceled' || pipeline.status === 'skipped') return { label: 'CI', value: pipeline.status }
  return { label: 'CI', value: { zh: '通过', en: 'passed' } }
}
const pipelineFingerprint = (pipeline: GitlabPipeline, jobs: readonly GitlabJob[]): string => key(JSON.stringify({
  id: pipeline.id, status: pipeline.status, sha: pipeline.sha ?? '',
  jobs: jobs.map(job => ({ name: job.name, status: job.status, allow_failure: job.allow_failure === true })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
}))

/** Polls the default-branch pipeline, emitting a Trigger only when the set of failing jobs changes after the initial baseline. */
async function pollBranchPipeline(ctx: SourceContext, round: Round): Promise<void> {
  const commands = ctx.commands.withSignal(round.signal)
  const info = await commands.glabApi(z.looseObject({ default_branch: z.string() }), '')
  const branch = info.default_branch
  const pipelines = await commands.glabPages(GitlabPipelineSchema, `pipelines?ref=${encodeURIComponent(branch)}&order_by=id&sort=desc`, round.tally)
  const pipeline = pipelines[0]
  if (!pipeline) return
  const jobs = await commands.glabPages(GitlabJobSchema, `pipelines/${pipeline.id}/jobs`, round.tally)
  const previous = ctx.state.get(KV.gitlab.branchCi)
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = pipelineFailures(jobs)
  const running = pipelineRunning(jobs)
  // Retain previous failures while jobs are still running so recovery is reported only once all jobs pass.
  const now = failures.length || !running.length ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    const target = ctx.deployment.gitlab!
    const summary = pipelineSummary(pipeline, jobs, branch, `gitlab/pipelines/${pipeline.id}/jobs`)
    const url = pipeline.web_url ?? `${target.baseUrl}/${target.project}/-/pipelines/${pipeline.id}`
    await ctx.receive(branchCiTrigger(branch, pipeline, revision, summary, url))
    ctx.threads.describe(`${SOURCE}:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: pipelineFact(pipeline, jobs) } })
  }
  ctx.state.set(KV.gitlab.branchCi, { branch, failures: now, revision })
}

/** Polls Merge Requests of open tickets: merge/close ends the ticket, and changed pipeline jobs produce a CI Trigger. */
async function pollTicketMrs(ctx: SourceContext, round: Round): Promise<void> {
  const numbers = new Set<number>()
  for (const ticket of ctx.tickets.open()) {
    for (const number of gitlabMrsOf(ticket, true)) numbers.add(number)
    const origin = ctx.triggers.get(ticket.origin.triggerId)
    if (origin?.source === SOURCE && origin.meta.isPr === true && Number(origin.meta.number) > 0) numbers.add(Number(origin.meta.number))
  }
  for (const number of numbers) {
    if (stopped(ctx, round)) return
    try {
      const mr = await readGitlabMr(ctx, number, round.signal)
      const thread = gitlabThreadKey('mr', number)
      ctx.threads.patch(thread, { number, isPr: true, url: mr.web_url, prAuthor: mr.author.username, ...(mr.title ? { title: mr.title } : {}) })
      if (mr.title) ctx.threads.describe(thread, { label: `!${number} ${mr.title}`, url: mr.web_url, facts: { number: { value: `!${number}` } } })
      const ended = await observeGitlabMr(ctx, mr)
      if (ended) continue
      const pipeline = mr.head_pipeline
      if (!pipeline) continue
      const jobs = await ctx.commands.withSignal(round.signal).glabPages(GitlabJobSchema, `pipelines/${pipeline.id}/jobs`, round.tally)
      const fingerprint = pipelineFingerprint(pipeline, jobs)
      const previous = ctx.state.get(KV.gitlab.ci(number))
      if (previous?.fingerprint === fingerprint) continue
      const revision = previous ? previous.revision + 1 : 0
      if (previous) {
        await ctx.receive(mrCiTrigger(mr, pipeline, revision, pipelineSummary(pipeline, jobs, `MR !${number}`, `gitlab/pipelines/${pipeline.id}/jobs`)))
      }
      ctx.state.set(KV.gitlab.ci(number), { fingerprint, revision })
      ctx.threads.describe(thread, { facts: { ci: pipelineFact(pipeline, jobs) } })
    } catch (error) {
      if (stopped(ctx, round)) return
      round.failures.push(`MR !${number}: ${String(error)}`)
    }
  }
}

/**
 * One GitLab polling round: Issues and Merge Requests updated since the last cursor, their recent notes and diff
 * discussions, subscribed Thread notes, Merge Request merge/close lifecycle with pipeline CI, and the default-branch
 * pipeline. Stable Trigger IDs make the overlap window idempotent; individual failures are collected and fail the round.
 */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const config = ctx.config<GitlabConfig>(SOURCE)
  const target = ctx.deployment.gitlab
  if (!config) throw new Error('The GitLab Source is off')
  if (!target) throw new Error('The deployment has no GitLab account')
  const round = newRound(signal)
  // Keep the first attempt's lower bound even if the initial request fails.
  const previous = ctx.state.get(KV.gitlab.since)
  const fallback = previous ?? round.started
  if (!previous) ctx.state.set(KV.gitlab.since, fallback)
  let issues = 0
  let mrs = 0
  for (const [path, kind] of [['issues', 'issue'], ['merge_requests', 'mr']] as const) {
    const stream = KV.gitlab.stream(kind)
    const since = ctx.state.get(stream) ?? fallback
    ctx.state.set(stream, since)
    try {
      const items = await pollStream(ctx, round, path, kind, since, target.login)
      if (kind === 'issue') issues = items.length; else mrs = items.length
      for (const item of items) await pollItem(ctx, round, item, kind, since, target.login)
      if (!stopped(ctx, round)) ctx.state.set(stream, cursorAt(round.started))
    } catch (error) {
      if (stopped(ctx, round)) return
      round.failures.push(`${path}: ${String(error)}`)
    }
  }
  for (const thread of ctx.threads.subscribed(SOURCE)) {
    if (stopped(ctx, round)) return
    if (round.read.has(thread.key) || !polled(ctx, thread)) continue
    const cursor = ctx.state.get(KV.gitlab.thread(thread.key)) ?? fallback
    ctx.state.set(KV.gitlab.thread(thread.key), cursor)
    try { await pollThread(ctx, round, thread, cursor, target.login) }
    catch (error) {
      if (stopped(ctx, round)) return
      ctx.threads.patch(thread.key, { pollError: String(error) })
      round.failures.push(`${thread.key}: ${String(error)}`)
    }
  }
  try { await pollTicketMrs(ctx, round) }
  catch (error) { if (!stopped(ctx, round)) round.failures.push(`Merge Request lifecycle: ${String(error)}`) }
  if (!config.observeCi) {
    const seen = ctx.state.get(KV.gitlab.branchCi)
    ctx.state.set(KV.gitlab.branchCi, seen && { revision: seen.revision })
  } else {
    try { await pollBranchPipeline(ctx, round) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`default branch CI: ${String(error)}`) }
  }
  if (signal?.aborted) return
  if (round.failures.length) throw new Error(`${round.failures.length} GitLab reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  ctx.state.set(KV.gitlab.since, cursorAt(round.started))
  ctx.report('gitlab', { state: 'ready', detail: `${issues} issues, ${mrs} MRs${round.tally.skipped ? `, ${round.tally.skipped} unreadable skipped` : ''}`, at: round.started })
}
// Re-export the parser used by tests of thread context resources.
export { readGitlabConversation }
