/** GitLab outbound channel: posts Issue or Merge Request notes under the agent's GitLab account. */
import { z } from 'zod'
import type { OutboundMessage } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { sameName } from '../infra/text.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { GitlabNoteSchema, type GitlabItemKind } from './gitlab-trigger.ts'

const NoteSchema = z.looseObject({ id: z.number(), body: z.string().nullish(), author: z.looseObject({ username: z.string() }).nullish() })
/** HTTP status from a failed glab call; commandError may keep it in `code` or only in the message. */
export function gitlabHttpStatus(error: unknown): number | undefined {
  if (!(error instanceof CliError)) return undefined
  if (error.code && error.code >= 400 && error.code < 600) return error.code
  const match = /\b(?:HTTP\s+)?([45]\d{2})\b/.exec(error.message)
  return match ? Number(match[1]) : undefined
}
/** True when the Issue/MR or project no longer accepts notes (404 after permission loss is retried, 410 is permanent). */
const gone = (error: unknown): boolean => gitlabHttpStatus(error) === 410

/** Posts a note once using an embedded HTML marker so retries after an uncertain response do not duplicate comments. */
export async function sendGitlab(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { commands } = host
  const target = commands.deployment.gitlab
  if (!target) throw new Error('The deployment has no GitLab account')
  const kind = message.channel.address.kind as GitlabItemKind | undefined
  const number = Number(message.channel.address.number)
  if ((kind !== 'issue' && kind !== 'mr') || !number) throw new Error('Missing GitLab reply target')
  const base = kind === 'mr' ? `merge_requests/${number}` : `issues/${number}`
  try {
    const marker = `<!-- dsh-superagent:${message.id} -->`
    const notes = await commands.glabPages(NoteSchema, `${base}/notes`)
    if (notes.some(note => sameName(note.author?.username ?? '', target.login) && (note.body ?? '').includes(marker))) return 'sent'
    await commands.glabApi(z.unknown(), `${base}/notes`, '--method', 'POST', '--raw-field', `body=${message.text}\n\n${marker}`)
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
export function gitlabLink(address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  const kind = address.kind === 'mr' ? '!' : '#'
  const number = address.number ?? ''
  const label = address.kind === 'mr' ? `GitLab MR !${number}` : `GitLab #${number}`
  return { url: address.url ?? '', label: { zh: label, en: label } }
}
// Keep the GitLabNoteSchema import meaningful for schema drift checks in tests.
export type { GitlabNote } from './gitlab-trigger.ts'
export const noteShape = GitlabNoteSchema
