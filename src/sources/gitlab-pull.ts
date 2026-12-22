/** GitLab Merge Request binding helpers used by the worker report tool. */
import { z } from 'zod'
import { key, liveTicket, type Ticket } from '../core/index.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import { GitlabUserSchema, gitlabThreadKey } from './gitlab-trigger.ts'

const MergeRequestSchema = z.looseObject({
  iid: z.number().int().positive(), title: z.string().optional(), description: z.string().nullish(), state: z.string(),
  web_url: z.string(), author: GitlabUserSchema, created_at: z.string().optional(), updated_at: z.string().nullish(),
  merged_at: z.string().nullish(), closed_at: z.string().nullish(), source_branch: z.string(), target_branch: z.string().optional(),
})
export type GitlabMergeRequest = z.infer<typeof MergeRequestSchema> & { number: number }
export const readGitlabMr = async (ctx: SourceContext, iid: number, signal?: AbortSignal): Promise<GitlabMergeRequest> =>
  ({ ...await ctx.commands.withSignal(signal).glabApi(MergeRequestSchema, `merge_requests/${iid}`), number: iid })

const mrThread = (number: number): string => `${gitlabThreadKey('mr', number)}`
export const gitlabMrsOf = (ticket: Pick<Ticket, 'follows'>, open = false): number[] =>
  (ticket.follows ?? []).filter(item => !open || !item.closed).flatMap(item => {
    const match = /^gitlab:mr:(\d+)$/.exec(item.thread)
    return match ? [Number(match[1])] : []
  })
export const gitlabMrOf = (ticket: Pick<Ticket, 'follows'>): number | undefined => gitlabMrsOf(ticket, true).at(-1) ?? gitlabMrsOf(ticket).at(-1)
/** True when a branch belongs to the ticket: its last path segment is the ticket's short name, such as `agent/<name>`. */
export const ticketBranch = (ticket: Pick<Ticket, 'execution'>, ref: string): boolean =>
  !!ticket.execution?.name && ref.split('/').at(-1) === ticket.execution.name

/**
 * Validates and binds an open GitLab Merge Request to a ticket when it is the ticket's source MR or an agent-authored MR
 * on the ticket's branch. Mirrors the GitHub claim rules; returns an error message when binding is rejected.
 */
export function claimGitlabMr(ctx: SourceContext, ticketId: string, mr: GitlabMergeRequest): string | undefined {
  const ticket = ctx.tickets.get(ticketId)
  if (!ticket || !liveTicket(ticket)) return 'Ticket ended because its Merge Request was closed'
  const source = ctx.triggers.get(ticket.origin.triggerId)
  const started = source?.source === 'gitlab' && source.meta.isPr === true && source.meta.number === mr.number
  const account = ctx.deployment.gitlab?.login ?? ''
  const opened = sameName(mr.author.username, account) && ticketBranch(ticket, mr.source_branch)
  if (!started && !opened) {
    return `Merge Request does not belong to this ticket: use the source MR or an MR by ${account} from a branch whose last path segment is DSH_SUPERAGENT_NAME; omit pr_number when no MR exists`
  }
  const owner = ctx.tickets.open().find(item => gitlabMrsOf(item, true).includes(mr.number))
  if (owner && owner.id !== ticketId) return 'Merge Request already belongs to another active ticket'
  const follow = ticket.follows?.find(item => item.thread === mrThread(mr.number))
  if (mr.state === 'opened' && (!follow || follow.closed || (opened && !follow.own))) {
    ctx.atomic(() => {
      ctx.tickets.bindThread(ticketId, { source: 'gitlab', id: `mr:${mr.number}` }, opened)
      ctx.threads.patch(mrThread(mr.number), { number: mr.number, isPr: true, url: mr.web_url, prAuthor: mr.author.username })
    })
  }
  return undefined
}

/** Builds a trigger ID for a MR state change (used by polling helpers and tests). */
export const gitlabMrStateId = (number: number, state: string): string => key('gitlab-mr-state', String(number), state)
