/** Read-only GitLab conversation context for assessments and workers. */
import { z } from 'zod'
import { validItems, type Commands, type Tally } from '../infra/commands.ts'
import type { ContextMessage, ThreadContext } from './kind.ts'
import { GitlabItemSchema, GitlabNoteSchema, noteUrl, type GitlabItem, type GitlabItemKind, type GitlabNote } from './gitlab-trigger.ts'

const basePath = (kind: GitlabItemKind, iid: number): string => kind === 'mr' ? `merge_requests/${iid}` : `issues/${iid}`
export const gitlabItemPath = basePath

function itemMessage(item: GitlabItem): ContextMessage {
  return { id: item.web_url, from: item.author.username, at: item.created_at, text: `${item.title}\n\n${item.description ?? ''}`,
    ...(item.author.bot ? { bot: true as const } : {}), url: item.web_url }
}
function noteMessage(item: GitlabItem, note: GitlabNote): ContextMessage {
  const place = note.position
  const line = place?.new_line ?? place?.old_line ?? undefined
  const path = place?.new_path ?? place?.old_path ?? undefined
  return { id: noteUrl(item, note.id), from: note.author.username, at: note.updated_at ?? note.created_at, text: note.body ?? '',
    ...(note.author.bot ? { bot: true as const } : {}), url: noteUrl(item, note.id),
    ...(path ? { path, ...(line != null ? { line } : {}) } : {}) }
}
async function readItem(commands: Commands, kind: GitlabItemKind, iid: number): Promise<GitlabItem> {
  return commands.glabApi(GitlabItemSchema, basePath(kind, iid))
}
async function readNotes(commands: Commands, kind: GitlabItemKind, iid: number, page: number, tally?: Tally): Promise<GitlabNote[]> {
  const listed = await commands.glabApi(z.array(z.unknown()), `${basePath(kind, iid)}/notes?sort=asc&order_by=created_at&per_page=20&page=${page}`)
  return validItems(GitlabNoteSchema, listed, tally).filter(note => !note.system && !note.internal && (note.body ?? '').trim())
}

/**
 * Reads a GitLab Issue or Merge Request conversation page as model-facing `{ id, from, at, text, url, path?, line?, bot? }` messages.
 * Page 1 starts with the title and description; each page holds up to 20 notes and returns the next cursor while more may follow.
 */
export async function readGitlabConversation(commands: Commands, kind: GitlabItemKind, iid: number, page: number, tally?: Tally) {
  const item = await readItem(commands, kind, iid)
  const messages: ContextMessage[] = page === 1 ? [itemMessage(item)] : []
  const notes = await readNotes(commands, kind, iid, page, tally)
  messages.push(...notes.map(note => noteMessage(item, note)))
  return { messages, ...notes.length === 20 ? { next: String(page + 1) } : {} }
}

/** Context reader for a GitLab Trigger: the Issue/MR description and its notes, or the title/body for a diff-note thread. */
export const gitlabThreadContext: ThreadContext<unknown> = {
  messageId: trigger => trigger.url ?? '',
  read: async (commands, trigger, part, cursor) => {
    const kind = (trigger.meta.issueKind ?? trigger.meta.kind) as GitlabItemKind | undefined
    const iid = Number(trigger.meta.number)
    if (!kind || !iid) throw new Error('GitLab Trigger has no Issue or Merge Request number')
    if (part === 'root' || part === 'parent') {
      const item = await readItem(commands, kind, iid)
      const message = itemMessage(item)
      return { messages: [message], body: { status: part === 'root' ? 'issue_root' : 'issue_parent', messages: [message] }, status: part === 'root' ? 'issue_root' : 'issue_parent' }
    }
    const body = await readGitlabConversation(commands, kind, iid, Number(cursor ?? '1'))
    return { messages: body.messages, next: body.next, body }
  },
}
