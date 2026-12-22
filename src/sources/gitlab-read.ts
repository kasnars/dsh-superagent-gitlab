/** Read-only GitLab conversation context for assessments and workers. */
import { z } from 'zod'
import { validItems, type Commands, type Tally } from '../infra/commands.ts'
import type { ContextMessage, ThreadContext } from './kind.ts'
import { GitlabItemSchema, GitlabJobSchema, GitlabNoteSchema, noteUrl, type GitlabItem, type GitlabItemKind, type GitlabJob, type GitlabNote } from './gitlab-trigger.ts'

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
    // A default-branch pipeline has no conversation; its Trigger carries the pipeline summary.
    if (trigger.meta.ci === true && typeof trigger.meta.branch === 'string') {
      const message = { id: trigger.url ?? trigger.id, from: 'CI', at: trigger.at, text: trigger.text, url: trigger.url ?? '', bot: true as const }
      return { messages: [message], body: { status: 'branch_ci', messages: [message] }, status: 'branch_ci' }
    }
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

const jobLine = (job: GitlabJob) => ({ id: job.id, name: job.name, stage: job.stage, status: job.status,
  ...(job.allow_failure ? { allow_failure: true } : {}), ...(job.web_url ? { url: job.web_url } : {}) })

/**
 * Reads a GitLab resource for workers and the main Session: a pipeline's jobs or an Issue/Merge Request's summary and
 * conversation pages as model-facing messages rather than raw GitLab API records.
 */
export async function readGitlab(commands: Commands, resource: string): Promise<unknown> {
  const pipeline = /^gitlab\/pipelines\/([1-9]\d*)\/jobs(?:\/([1-9]\d*))?$/.exec(resource)
  if (pipeline) {
    const jobs = await commands.glabPages(GitlabJobSchema, `pipelines/${pipeline[1]}/jobs`)
    const page = Number(pipeline[2] ?? '1')
    const items = jobs.slice((page - 1) * 20, page * 20).map(jobLine)
    return { pipeline_id: Number(pipeline[1]), jobs: items, total: jobs.length,
      ...jobs.length > page * 20 ? { next_resource: `gitlab/pipelines/${pipeline[1]}/jobs/${page + 1}` } : {} }
  }
  const match = /^gitlab\/(issues|merge_requests)\/([1-9]\d*)(?:\/(notes|codelines)\/([1-9]\d*))?$/.exec(resource)
  if (!match) throw new Error('Use gitlab/pipelines/<id>/jobs, gitlab/issues/<iid>, or gitlab/merge_requests/<iid>; append /notes/<page> for more')
  const kind: GitlabItemKind = match[1] === 'merge_requests' ? 'mr' : 'issue'
  const iid = Number(match[2])
  if (match[3] === 'notes') {
    const page = Number(match[4] ?? '1')
    const conversation = await readGitlabConversation(commands, kind, iid, page)
    return { messages: conversation.messages, ...conversation.next ? { next_resource: `gitlab/${match[1]}/${iid}/notes/${conversation.next}` } : {} }
  }
  if (match[3] === 'codelines') throw new Error('Read a Merge Request conversation with gitlab/merge_requests/<iid>/notes/<page>; diff notes carry their file and line')
  const item = await readItem(commands, kind, iid)
  return { number: item.iid, title: item.title, state: item.state, ...(kind === 'mr' ? { source_branch: item.source_branch, target_branch: item.target_branch } : {}),
    ...item.labels?.length ? { labels: item.labels.map(label => typeof label === 'string' ? label : label.name) } : {},
    ...itemMessage(item), note: `Read gitlab/${match[1]}/${iid}/notes/1 for the conversation` }
}
