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
/** A Merge Request discussion: `individual_note` marks a standalone comment; other discussions collect diff-note replies. */
export const GitlabDiscussionSchema = z.looseObject({
  id: z.string(), individual_note: z.boolean().optional(), notes: z.array(GitlabNoteSchema),
})
export type GitlabDiscussion = z.infer<typeof GitlabDiscussionSchema>

export const threadId = (kind: GitlabItemKind, iid: number): string => `${kind}:${iid}`
export const gitlabThreadKey = (kind: GitlabItemKind, iid: number): string => `${SOURCE}:${threadId(kind, iid)}`
export const gitlabChannel = (kind: GitlabItemKind, iid: number, url?: string, discussionId?: string): ChannelRef =>
  ({ source: SOURCE, thread: gitlabThreadKey(kind, iid), address: { kind, number: String(iid), ...(url ? { url } : {}),
    ...(kind === 'mr' && discussionId ? { discussionId } : {}) } })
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

/** Builds the trigger for one non-system note; empty notes produce no trigger. `discussion` marks diff-thread replies. */
export function gitlabNoteTrigger(note: GitlabNote, item: GitlabItem, kind: GitlabItemKind, agent: string,
  discussion?: { id: string; inline?: boolean; rootId?: number }): Trigger | undefined {
  const body = note.body ?? ''
  if (!body.trim()) return undefined
  const place = note.position ? `${note.position.new_path ?? note.position.old_path ?? ''}:${note.position.new_line ?? note.position.old_line ?? ''}` : ''
  const text = [place, body].filter(Boolean).join('\n\n')
  const at = note.updated_at ?? note.created_at
  const inline = kind === 'mr' && discussion?.inline === true
  return {
    id: key('gitlab-note', kind, String(item.iid), String(note.id), note.updated_at ?? ''), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId(kind, item.iid) }], ...authorOf(note.author, agent), at, text,
    ...(mentions(body, agent) ? { addressed: 'mention' as const } : {}),
    channel: gitlabChannel(kind, item.iid, noteUrl(item, note.id), inline ? discussion?.id : undefined), url: noteUrl(item, note.id),
    meta: { number: item.iid, isPr: kind === 'mr', kind: 'comment', issueKind: kind, commentId: note.id,
      ...inline ? { inline: true, discussionId: discussion?.id, ...(discussion?.rootId != null ? { inReplyTo: discussion.rootId } : {}) } : {},
      ...place ? { path: note.position?.new_path ?? note.position?.old_path ?? undefined, line: note.position?.new_line ?? note.position?.old_line ?? null } : {} },
  }
}

/** A pipeline transition snapshot as GitLab's pipelines and jobs APIs return it. */
export const GitlabPipelineSchema = z.looseObject({
  id: z.number().int().positive(), status: z.string(), ref: z.string().optional(), sha: z.string().optional(),
  web_url: z.string().optional(), source: z.string().optional(),
})
export type GitlabPipeline = z.infer<typeof GitlabPipelineSchema>
export const GitlabJobSchema = z.looseObject({
  id: z.number(), name: z.string(), stage: z.string().optional(), status: z.string(), allow_failure: z.boolean().optional(),
  web_url: z.string().optional(),
})
export type GitlabJob = z.infer<typeof GitlabJobSchema>
export const PIPELINE_RUNNING = new Set(['pending', 'running', 'created', 'preparing', 'waiting_for_resource', 'manual'])
/** Jobs whose failure fails the pipeline (allow_failure jobs do not); sorted by name. */
export const pipelineFailures = (jobs: readonly GitlabJob[]): string[] =>
  [...new Set(jobs.filter(job => job.status === 'failed' && job.allow_failure !== true).map(job => job.name))].sort()
export const pipelineRunning = (jobs: readonly GitlabJob[]): string[] =>
  [...new Set(jobs.filter(job => PIPELINE_RUNNING.has(job.status)).map(job => job.name))].sort()
/** Only a confirmed success clears the last failure. Other nonterminal states update the panel only. */
export function ciFailures(pipeline: GitlabPipeline, jobs: readonly GitlabJob[]): string[] | undefined {
  const failed = pipelineFailures(jobs)
  if (pipeline.status === 'failed') return failed.length ? failed : ['<pipeline>']
  if (pipeline.status === 'success' && !failed.length) return []
  return undefined
}

/** Formats a GitLab pipeline and its jobs as trigger text; `read` names the resource or API for details. */
export function pipelineSummary(pipeline: GitlabPipeline, jobs: readonly GitlabJob[], where: string, read: string): string {
  const failed = pipelineFailures(jobs)
  const running = pipelineRunning(jobs)
  const names = (list: string[]) => list.slice(0, 5).join(', ') + (list.length > 5 ? `, and ${list.length - 5} more` : '')
  const at = `on ${where} at ${(pipeline.sha ?? '').slice(0, 7) || `pipeline #${pipeline.id}`}`
  const still = running.length ? `; ${running.length} still running` : ''
  const line = pipeline.status === 'failed' && failed.length ? `CI failed ${failed.length}/${jobs.length} ${at}: ${names(failed)}${still}`
    : pipeline.status === 'success' && !failed.length ? `CI passed ${at}`
      : `CI ${pipeline.status} ${at}${still}`
  const status = `Pipeline #${pipeline.id} is ${pipeline.status}${jobs.some(job => job.allow_failure && job.status === 'failed') ? ' (some jobs allowed to fail)' : ''}.`
  return `${line}\n${status}\nRead ${read} for every job.`
}
/** Builds a default-branch pipeline transition Trigger; default-branch CI has no conversation Channel. */
export function branchCiTrigger(branch: string, pipeline: GitlabPipeline, revision: number, summary: string, url: string): Trigger {
  return { id: key('gitlab-ci', `branch:${branch}`, String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: `ci:${branch}` }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, url, meta: { ci: true, branch, sha: pipeline.sha ?? '', pipelineId: pipeline.id, revision } }
}
/** Builds a Merge Request pipeline transition Trigger on the MR's Thread and Channel. */
export function mrCiTrigger(mr: { iid: number; web_url: string; author: GitlabUser }, pipeline: GitlabPipeline, revision: number, summary: string): Trigger {
  return { id: key('gitlab-ci', String(mr.iid), String(revision)), source: SOURCE,
    threads: [{ source: SOURCE, id: threadId('mr', mr.iid) }], actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(),
    text: summary, channel: gitlabChannel('mr', mr.iid, mr.web_url), url: mr.web_url,
    meta: { number: mr.iid, isPr: true, prAuthor: mr.author.username, ci: true, kind: 'ci', pipelineId: pipeline.id, revision } }
}
