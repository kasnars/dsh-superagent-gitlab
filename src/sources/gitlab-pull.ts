/** GitLab Merge Request binding, lifecycle observation, and terminal IM notification helpers. */
import { z } from 'zod'
import { key, liveTicket, type Follow, type OutboundMessage, type Ticket } from '../core/index.ts'
import type { Deployment } from '../deployment.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { SOURCE, GitlabPipelineSchema, GitlabUserSchema, gitlabThreadKey } from './gitlab-trigger.ts'

const MergeRequestSchema = z.looseObject({
  iid: z.number().int().positive(), title: z.string().optional(), description: z.string().nullish(), state: z.string(),
  web_url: z.string(), author: GitlabUserSchema, created_at: z.string().optional(), updated_at: z.string().nullish(),
  merged_at: z.string().nullish(), closed_at: z.string().nullish(), source_branch: z.string(), target_branch: z.string().optional(),
  head_pipeline: GitlabPipelineSchema.nullish(), merge_when_pipeline_succeeds: z.boolean().optional(),
})
export type GitlabMergeRequest = z.infer<typeof MergeRequestSchema> & { number: number }
export const readGitlabMr = async (ctx: SourceContext, iid: number, signal?: AbortSignal): Promise<GitlabMergeRequest> =>
  ({ ...await ctx.commands.withSignal(signal).glabApi(MergeRequestSchema, `merge_requests/${iid}`), number: iid })

const mrThread = (number: number): string => gitlabThreadKey('mr', number)
const mrNumber = (thread: string): number | undefined => {
  const match = /^gitlab:mr:(\d+)$/.exec(thread)
  return match ? Number(match[1]) : undefined
}
export const gitlabMrsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => mrNumber(item.thread) ?? [])
export const gitlabMrOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => gitlabMrsOf(ticket, true).at(-1) ?? gitlabMrsOf(ticket).at(-1)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name
/** True when the Merge Request was opened by the agent account from a branch in the configured project. */
export const agentMr = (mr: Pick<GitlabMergeRequest, 'author'>, deployment: Pick<Deployment, 'gitlab'>): boolean =>
  !!deployment.gitlab && sameName(mr.author.username, deployment.gitlab.login)

/**
 * Validates and binds an open GitLab Merge Request to a ticket when it is the ticket's source MR or an agent-authored MR
 * on the ticket's branch. Mirrors the GitHub claim rules; returns an error message when binding is rejected.
 */
export function claimGitlabMr(ctx: SourceContext, ticketId: string, mr: GitlabMergeRequest): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its Merge Request was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === SOURCE && source.meta.isPr === true && source.meta.number === mr.number
  const account = ctx.deployment.gitlab?.login ?? ''
  const opened = agentMr(mr, ctx.deployment) && ticketBranch(ticket, mr.source_branch)
  if (!started && !opened) {
    return `Merge Request does not belong to this ticket: use the source MR or an MR by ${account} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no MR exists`
  }
  const owner = ctx.tickets.open().find(item => gitlabMrsOf(item, true).includes(mr.number))
  if (owner && owner.id !== ticketId) return 'Merge Request already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === mrThread(mr.number))
  if (mr.state === 'opened' && (!follow || follow.closed || (opened && !follow.own))) bind(ctx, ticketId, mr, opened)
  return undefined
}
function bind(ctx: SourceContext, ticketId: string, mr: GitlabMergeRequest, own: boolean): void {
  ctx.atomic(() => {
    ctx.tickets.bindThread(ticketId, { source: SOURCE, id: `mr:${mr.number}` }, own)
    ctx.threads.patch(mrThread(mr.number), { number: mr.number, isPr: true, url: mr.web_url, prAuthor: mr.author.username })
  })
}
/**
 * Reconciles a polled Merge Request's open/merged/closed state with any bound or branch-matching ticket. An open agent MR
 * auto-binds to the single open ticket on its branch unless that ticket already follows another open MR.
 * @returns whether the Merge Request has ended.
 */
export async function observeGitlabMr(ctx: SourceContext, mr: GitlabMergeRequest): Promise<boolean> {
  const ended = mr.state !== 'opened' || !!mr.merged_at
  if (ended) closeGitlabMr(ctx, mr)
  else {
    const candidates = agentMr(mr, ctx.deployment) ? ctx.tickets.open().filter(ticket => ticketBranch(ticket, mr.source_branch)) : []
    const ticket = candidates.length === 1 ? candidates[0] : undefined
    const reopened = ticket?.follows?.some(item => item.thread === mrThread(mr.number) && item.closed)
    if (ticket && (reopened || gitlabMrsOf(ticket, true).every(number => number === mr.number))) claimGitlabMr(ctx, ticket.id, mr)
  }
  return ended
}
/** Reports a merged or closed MR once to the open tickets that follow it, whose end the core decides. */
function closeGitlabMr(ctx: SourceContext, mr: GitlabMergeRequest): void {
  if (!ctx.tickets.open().some(ticket => gitlabMrsOf(ticket, true).includes(mr.number))) return
  const at = mr.merged_at ?? mr.closed_at ?? new Date().toISOString()
  const merged = mr.state === 'merged' || !!mr.merged_at
  ctx.tickets.threadClosed({ source: SOURCE, id: `mr:${mr.number}` }, merged ? 'merged' : 'closed', at)
}
/**
 * Builds idempotent outbound notices for non-GitLab conversations when a ticket ends with its Merge Request (selecting the
 * last-closed MR it opened, else the last one it followed). The notice language follows the ticket's source request.
 */
export function gitlabPullEndNotices(ticket: Ticket, request: string, account: Pick<NonNullable<Deployment['gitlab']>, 'baseUrl' | 'project'> | undefined): OutboundMessage[] {
  const outcome = ticket.ended?.outcome
  const follows = (ticket.follows ?? []).filter(item => item.closed && mrNumber(item.thread) !== undefined)
  const latest = (items: Follow[]) => items.sort((a, b) => b.closed!.at.localeCompare(a.closed!.at))[0]
  const follow = latest(follows.filter(item => item.own)) ?? latest(follows)
  if ((outcome !== 'merged' && outcome !== 'closed') || !follow || !account) return []
  const number = mrNumber(follow.thread)!
  const url = `${account.baseUrl}/${account.project}/-/merge_requests/${number}`
  const chinese = /\p{Script=Han}/u.test(request) && !/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request)
  const text = chinese
    ? outcome === 'merged' ? `[MR !${number}](${url}) 已合并。` : `[MR !${number}](${url}) 已关闭，未合并。`
    : outcome === 'merged' ? `[MR !${number}](${url}) has merged.` : `[MR !${number}](${url}) was closed without merging.`
  // GitLab timelines already show the merge or closure, so GitLab channels are skipped.
  return ticket.channels.filter(channel => channel.source !== SOURCE).map(channel => ({
    id: key('gitlab-mr-terminal', String(number), channel.source, JSON.stringify(channel.address), outcome), channel, text, kind: 'notice', ticketId: ticket.id }))
}
/** Builds a trigger ID for a MR state change (used by polling helpers and tests). */
export const gitlabMrStateId = (number: number, state: string): string => key('gitlab-mr-state', String(number), state)
