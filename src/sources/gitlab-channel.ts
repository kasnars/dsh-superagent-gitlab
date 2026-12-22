/** GitLab outbound channel: posts Issue or Merge Request notes under the agent's GitLab account, including diff-thread replies. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { GitlabDiscussionSchema, type GitlabItemKind } from './gitlab-trigger.ts'

const NoteSchema = z.looseObject({ id: z.number(), body: z.string().nullish(), author: z.looseObject({ username: z.string() }).nullish() })
/** HTTP status from a failed glab call; commandError may keep it in `code` or only in the message. */
export function gitlabHttpStatus(error: unknown): number | undefined {
  if (!(error instanceof CliError)) return undefined
  if (error.code && error.code >= 400 && error.code < 600) return error.code
  const match = /\b(?:HTTP\s+)?([45]\d{2})\b/.exec(error.message)
  return match ? Number(match[1]) : undefined
}
/** True when GitLab permanently refuses notes (410 Gone); permission-related 404s are retried because access can return. */
const gone = (error: unknown): boolean => gitlabHttpStatus(error) === 410

/**
 * Posts a note once using an embedded HTML marker so retries after an uncertain response do not duplicate comments.
 * A Merge Request diff-thread address carries `discussionId`; its reply goes to the discussion notes endpoint, and the
 * marker check reads every discussion's notes.
 */
export async function sendGitlab(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { commands } = host
  const target = commands.deployment.gitlab
  if (!target) throw new Error('The deployment has no GitLab account')
  const kind = message.channel.address.kind as GitlabItemKind | undefined
  const number = Number(message.channel.address.number)
  if ((kind !== 'issue' && kind !== 'mr') || !number) throw new Error('Missing GitLab reply target')
  const base = kind === 'mr' ? `merge_requests/${number}` : `issues/${number}`
  const discussionId = kind === 'mr' && message.channel.address.discussionId ? message.channel.address.discussionId : undefined
  try {
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const notes = discussionId
      ? (await commands.glabPages(GitlabDiscussionSchema, `${base}/discussions`)).flatMap(discussion => discussion.notes)
      : await commands.glabPages(NoteSchema, `${base}/notes`)
    if (notes.some(note => sameName(note.author?.username ?? '', target.login) && (note.body ?? '').includes(marker))) return 'sent'
    const targetPath = discussionId ? `${base}/discussions/${encodeURIComponent(discussionId)}/notes` : `${base}/notes`
    await commands.glabApi(z.unknown(), targetPath, '--method', 'POST', '--raw-field', `body=${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
export function gitlabLink(address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  const base = address.kind === 'mr' ? `GitLab MR !${number}` : `GitLab #${number}`
  const label = address.discussionId ? { zh: `${base} 的评论讨论`, en: `Comment thread on ${base}` } : { zh: base, en: base }
  return { url: address.url ?? '', label }
}
