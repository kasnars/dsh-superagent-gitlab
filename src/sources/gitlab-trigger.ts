/** Normalizes GitLab issues, merge requests, and notes into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'gitlab'
export type GitlabItemKind = 'issue' | 'mr'

export const GitlabUserSchema = z.looseObject({
  id: z.number().optional(), username: z.string(), name: z.string().nullish(), bot: z.boolean().optional(),
})
export type GitlabUser = z.infer<typeof GitlabUserSchema>

/** A GitLab project Issue or Merge Request as the REST API v4 returns it. */
export const GitlabItemSchema = z.looseObject({
  id: z.number(), iid: z.number().int().positive(), title: z.string(), description: z.string().nullish(),
  state: z.string(), created_at: z.string(), updated_at: z.string().nullish(), web_url: z.string(),
  author: GitlabUserSchema, labels: z.array(z.union([z.string(), z.looseObject({ name: z.string() })])).nullish(),
  merged_at: z.string().nullish(), closed_at: z.string().nullish(),
  source_branch: z.string().nullish(), target_branch: z.string().nullish(),
})
export type GitlabItem = z.infer<typeof GitlabItemSchema>

/** A comment on an Issue or Merge Request; diff notes carry a `position` with the changed file and line. */
export const GitlabNoteSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), author: GitlabUserSchema, created_at: z.string(), updated_at: z.string().nullish(),
  system: z.boolean().optional(), internal: z.boolean().optional(), noteable_type: z.string().optional(), type: z.string().nullish(),
  position: z.looseObject({ new_path: z.string().nullish(), old_path: z.string().nullish(), new_line: z.number().nullish(), old_line: z.number().nullish() }).nullish(),
})
export type GitlabNote = z.infer<typeof GitlabNoteSchema>

export const threadId = (kind: GitlabItemKind, iid: number): string => `${kind}:${iid}`
export const gitlabThreadKey = (kind: GitlabItemKind, iid: number): string => `${SOURCE}:${threadId(kind, iid)}`
export const gitlabChannel = (kind: GitlabItemKind, iid: number, url?: string): ChannelRef =>
  ({ source: SOURCE, thread: gitlabThreadKey(kind, iid), address: { kind, number: String(iid), ...(url ? { url } : {}) } })
export const noteUrl = (item: Pick<GitlabItem, 'web_url'>, noteId: number): string => `${item.web_url}#note_${noteId}`

export const mentions = (text: string, username: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@.-])@${escapeRegExp(username)}(?![a-zA-Z0-9_.-])`, 'i').test(text)
export const isHumanUser = (user: GitlabUser): boolean => user.bot !== true
export const isBot = (user: GitlabUser): boolean => user.bot === true

function authorOf(user: GitlabUser, agent: string): Pick<Trigger, 'actor' | 'human'> {
  return { actor: { source: SOURCE, id: user.username }, human: isHumanUser(user) && !sameName(user.username, agent) }
}

/** Builds the trigger for an Issue or Merge Request's title and description (ids are keyed by kind and IID). */
export function gitlabItemTrigger(item: GitlabItem, kind: GitlabItemKind, agent: string): Trigger {
  const text = `${item.title}\n\n${item.description ?? ''}`
  return {
    id: key(kind === 'mr' ? 'gitlab-mr' : 'gitlab-issue', String(item.iid)), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId(kind, item.iid) }], ...authorOf(item.author, agent), at: item.created_at,
    text, ...(mentions(text, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitlabChannel(kind, item.iid, item.web_url), url: item.web_url,
    meta: { number: item.iid, isPr: kind === 'mr', kind },
  }
}

/** Builds the trigger for one non-system note; empty notes produce no trigger. */
export function gitlabNoteTrigger(note: GitlabNote, item: GitlabItem, kind: GitlabItemKind, agent: string): Trigger | undefined {
  const body = note.body ?? ''
  if (!body.trim()) return undefined
  const place = note.position ? `${note.position.new_path ?? note.position.old_path ?? ''}:${note.position.new_line ?? note.position.old_line ?? ''}` : ''
  const text = [place, body].filter(Boolean).join('\n\n')
  const at = note.updated_at ?? note.created_at
  return {
    id: key('gitlab-note', kind, String(item.iid), String(note.id), note.updated_at ?? ''), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId(kind, item.iid) }], ...authorOf(note.author, agent), at, text,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitlabChannel(kind, item.iid, noteUrl(item, note.id)), url: noteUrl(item, note.id),
    meta: { number: item.iid, isPr: kind === 'mr', kind: 'comment', issueKind: kind, commentId: note.id,
      ...note.position ? { path: note.position.new_path ?? note.position.old_path ?? undefined, line: note.position.new_line ?? note.position.old_line ?? null } : {} },
  }
}
