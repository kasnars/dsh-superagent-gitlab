import { execFileSync } from 'node:child_process'
import { isWindowsShim } from '../src/infra/windows-shim.ts'
import { windows, exeName, botConfig, fixtureCredential, nativeFixture } from './fixtures/platform.ts'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Engine, key, type Assessor, type Executor, type Trigger } from '../src/core/index.ts'
import { testDeployment, testMachine } from './fixtures/deployment.ts'
import type { Deployment, Probe } from '../src/deployment.ts'
import { resolveGitlabDeployment } from '../src/deployment.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { gitlabSelected, setupChanged } from '../src/app/setup.ts'
import { Store } from '../src/app/store.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { gitlabKind, pollRound } from '../src/sources/gitlab.ts'
import { SOURCE, GitlabNoteSchema, gitlabChannel, gitlabItemTrigger, gitlabNoteTrigger, gitlabThreadKey, noteUrl, branchCiTrigger, pipelineSummary } from '../src/sources/gitlab-trigger.ts'
import { sendGitlab, gitlabLink } from '../src/sources/gitlab-channel.ts'
import { readGitlabConversation } from '../src/sources/gitlab-read.ts'
import { claimGitlabMr, gitlabPullEndNotices, observeGitlabMr, readGitlabMr } from '../src/sources/gitlab-pull.ts'
import type { Ticket } from '../src/core/index.ts'
import { gitCredentialScope, workerBin, workerGitConfig, writeEnvironment } from '../src/infra/environment.ts'
import { CliError } from '../src/infra/commands.ts'

const gitlabDeployment = (overrides: Partial<Deployment> = {}): Deployment => testDeployment({
  provider: 'gitlab', repository: 'acme/widgets',
  github: { cli: '/opt/glab-bot', login: 'agent-bot', noreply: 'bot@acme.test' },
  gitlab: { baseUrl: 'https://gitlab.acme.test', host: 'gitlab.acme.test', project: 'acme/widgets', projectId: 42,
    webUrl: 'https://gitlab.acme.test/acme/widgets', cli: '/opt/glab-bot', login: 'agent-bot', email: 'bot@acme.test', noreply: 'bot@acme.test' },
  feishu: undefined, ...overrides,
})
const issue = (iid = 101, overrides: Record<string, unknown> = {}) => ({
  id: iid, iid, title: 'Fix layout', description: 'Please fix it, cc @agent-bot', state: 'opened',
  created_at: '2020-01-02T00:00:00Z', updated_at: '2020-01-02T00:05:00Z',
  web_url: `https://gitlab.acme.test/acme/widgets/-/issues/${iid}`, author: { id: 9, username: 'alice', name: 'Alice' }, ...overrides,
})
const note = (id = 55, overrides: Record<string, unknown> = {}) => ({
  id, body: '@agent-bot please check', author: { id: 10, username: 'bob', name: 'Bob' },
  created_at: '2020-01-02T00:10:00Z', updated_at: '2020-01-02T00:10:00Z', system: false, ...overrides,
})

function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitlab-source-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ eval: { mode: 'auto' }, policy: { sources: { gitlab: { allowed: [{ id: 'alice' }] } } },
    sources: { gitlab: { enabled: true, config: { baseUrl: 'https://gitlab.acme.test', project: 'acme/widgets', cli: '/opt/glab-bot',
      observeIssues: true, observeComments: true } } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(gitlabKind)
  const deployment = gitlabDeployment()
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const outbox = { send: () => {}, status: () => undefined, withdraw: () => {} }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor, outbox })
  const commands = new Commands(() => deployment, {}, new AbortController().signal)
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources, deployment,
    ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  const ctx = sourceContextOf(parts, gitlabKind)
  return { ...parts, ...ctx, store, engine, commands, receive, health: board.all, ctx }
}

describe('gitlab trigger mapping', () => {
  it('maps issues, merge requests and notes, dropping empty and self-authored notes', () => {
    const item = issue()
    const trigger = gitlabItemTrigger(item as never, 'issue', 'agent-bot')
    expect(trigger).toMatchObject({ id: key('gitlab-issue', '101'), source: SOURCE,
      threads: [{ source: SOURCE, id: 'issue:101' }], actor: { source: SOURCE, id: 'alice' }, human: true, addressed: 'mention',
      channel: { source: SOURCE, thread: 'gitlab:issue:101', address: { kind: 'issue', number: '101', url: item.web_url } },
      meta: { number: 101, isPr: false, kind: 'issue' } })
    const mr = gitlabItemTrigger({ ...item, iid: 7, web_url: 'https://gitlab.acme.test/acme/widgets/-/merge_requests/7' } as never, 'mr', 'agent-bot')
    expect(mr).toMatchObject({ id: key('gitlab-mr', '7'), meta: { number: 7, isPr: true, kind: 'mr' },
      channel: { thread: 'gitlab:mr:7', address: { kind: 'mr', number: '7' } } })
    const comment = gitlabNoteTrigger(note() as never, item as never, 'issue', 'agent-bot')
    expect(comment).toMatchObject({ id: key('gitlab-note', 'issue', '101', '55', '2020-01-02T00:10:00Z'),
      threads: [{ source: SOURCE, id: 'issue:101' }], actor: { source: SOURCE, id: 'bob' }, addressed: 'mention',
      channel: { address: { kind: 'issue', number: '101', url: noteUrl(item as never, 55) } }, url: noteUrl(item as never, 55) })
    expect(gitlabNoteTrigger(note(56, { body: '   ' }) as never, item as never, 'issue', 'agent-bot')).toBeUndefined()
    expect(gitlabNoteTrigger(note(57, { system: true, body: 'changed label' }) as never, item as never, 'issue', 'agent-bot')?.text).toBe('changed label')
    const diff = gitlabNoteTrigger(note(58, { type: 'DiffNote', position: { new_path: 'src/a.ts', new_line: 12 }, body: '@agent-bot fix this line' }) as never,
      { ...item, iid: 7, web_url: 'https://gitlab.acme.test/acme/widgets/-/merge_requests/7' } as never, 'mr', 'agent-bot',
      { id: 'disc-1', inline: true, rootId: 58 })
    expect(diff).toMatchObject({ channel: { thread: 'gitlab:mr:7', address: { kind: 'mr', number: '7', discussionId: 'disc-1' } },
      meta: { inline: true, discussionId: 'disc-1', path: 'src/a.ts', line: 12, kind: 'comment', issueKind: 'mr' }, text: expect.stringContaining('src/a.ts:12') })
    expect(gitlabChannel('mr', 7, 'url')).toEqual({ source: SOURCE, thread: 'gitlab:mr:7', address: { kind: 'mr', number: '7', url: 'url' } })
    expect(gitlabThreadKey('issue', 5)).toBe('gitlab:issue:5')
    const pipeline = { id: 500, status: 'failed', sha: 'abcdef1234567', web_url: 'https://gitlab.acme.test/p/500' }
    const jobs = [{ id: 1, name: 'test', status: 'failed' }, { id: 2, name: 'optional', status: 'failed', allow_failure: true },
      { id: 3, name: 'build', status: 'running' }]
    expect(pipelineSummary(pipeline, jobs, 'main', 'gitlab/pipelines/500/jobs')).toContain('CI failed 1/3 on main at abcdef1: test; 1 still running')
    const branchCi = branchCiTrigger('main', pipeline, 1, 'summary', 'url')
    expect(branchCi).toMatchObject({ id: key('gitlab-ci', 'branch:main', '1'), threads: [{ source: SOURCE, id: 'ci:main' }],
      meta: { ci: true, branch: 'main', sha: 'abcdef1234567', pipelineId: 500, revision: 1 } })
  })
})

describe('gitlab deployment selection', () => {
  let dir: string
  const program = (path: string, body: string): string => { path = windows ? path + '.exe' : path; writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); return path }
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'gitlab-deploy-')); mkdirSync(join(dir, 'bin')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })
  it('resolves the bot identity and project through glab and derives the commit email', async () => {
    const cli = program(join(dir, 'bin', 'glab'), 'exit 0')
    const probe: Probe = async (argv, env) => {
      expect(argv.slice(0, 2)).toEqual([cli, 'api'])
      expect(env).toEqual({ GITLAB_HOST: 'gitlab.acme.test', GITLAB_API_HOST: 'gitlab.acme.test', GLAB_API_PROTOCOL: 'https', ...windows ? { GLAB_CONFIG_DIR: botConfig(dir).configDir } : {} })
      const endpoint = argv.at(-1)!
      if (endpoint === 'user') return '{"id":7,"username":"agent-bot","email":"bot@acme.test"}'
      if (endpoint === 'projects/acme%2Fwidgets') return JSON.stringify({ id: 42, path_with_namespace: 'acme/widgets',
        web_url: 'https://gitlab.acme.test/acme/widgets', permissions: { project_access: { access_level: 30 }, group_access: null } })
      throw new Error('unexpected endpoint ' + endpoint)
    }
    const deployment = await resolveGitlabDeployment(testMachine({ stateDir: dir }), { baseUrl: 'https://gitlab.acme.test/', project: 'acme/widgets', cli, ...botConfig(dir) }, probe, join(dir, 'bin'))
    expect(deployment).toMatchObject({ provider: 'gitlab', repository: 'acme/widgets', github: { cli, login: 'agent-bot', noreply: 'bot@acme.test' },
      gitlab: { baseUrl: 'https://gitlab.acme.test', host: 'gitlab.acme.test', projectId: 42, login: 'agent-bot', email: 'bot@acme.test' } })
    const customCalls: { argv: string[]; env?: Record<string, string> }[] = []
    const custom = await resolveGitlabDeployment(testMachine({ stateDir: dir }), { baseUrl: 'http://10.0.0.10:90', project: 'acme/widgets', cli, ...botConfig(dir), email: 'commits@acme.test' },
      async (argv, env) => {
        customCalls.push({ argv, env })
        return argv.at(-1) === 'user' ? '{"id":7,"username":"agent-bot"}' : JSON.stringify({ id: 42, path_with_namespace: 'acme/widgets',
          web_url: 'http://10.0.0.10:90/acme/widgets', permissions: { project_access: { access_level: 40 }, group_access: null } })
      }, join(dir, 'bin'))
    expect(custom.gitlab).toMatchObject({ baseUrl: 'http://10.0.0.10:90', host: '10.0.0.10:90', email: 'commits@acme.test' })
    expect(customCalls[0]).toMatchObject({ argv: [cli, 'api', 'user'], env: { GITLAB_HOST: '10.0.0.10', GITLAB_API_HOST: '10.0.0.10:90', GLAB_API_PROTOCOL: 'http' } })
  })
  it('names missing setup fields and refuses invalid URLs or read-only projects', async () => {
    const cli = program(join(dir, 'bin', 'glab'), 'exit 0')
    const fail = (code: string, gitlab: Record<string, unknown>, probe: Probe = async () => '{}') =>
      expect(resolveGitlabDeployment(testMachine({ stateDir: dir }), { ...botConfig(dir), ...gitlab }, probe, join(dir, 'bin'))).rejects.toEqual(expect.objectContaining({ place: 'gitlab', code }))
    await fail('gitlabUrlUnset', { project: 'acme/widgets', cli })
    await fail('gitlabUrlInvalid', { baseUrl: 'gitlab.acme.test/foo', project: 'acme/widgets', cli })
    await fail('gitlabUrlInvalid', { baseUrl: 'https://gitlab.acme.test/sub', project: 'acme/widgets', cli })
    await fail('gitlabProjectUnset', { baseUrl: 'https://gitlab.acme.test', cli })
    await fail('gitlabProjectInvalid', { baseUrl: 'https://gitlab.acme.test', project: 'widgets', cli })
    await fail('gitlabCliUnset', { baseUrl: 'https://gitlab.acme.test', project: 'acme/widgets' })
    await fail('gitlabCliMissing', { baseUrl: 'https://gitlab.acme.test', project: 'acme/widgets', cli: join(dir, 'missing') })
    const routes = (access: number, user = '{"id":7,"username":"agent-bot"}') => (async (argv: string[]) => {
      const endpoint = argv.at(-1)!
      if (endpoint === 'user') return user
      return JSON.stringify({ id: 42, path_with_namespace: 'acme/widgets', web_url: 'https://gitlab.acme.test/acme/widgets',
        permissions: { project_access: { access_level: access }, group_access: null } })
    }) as Probe
    await fail('gitlabCliSignedOut', { baseUrl: 'https://gitlab.acme.test', project: 'acme/widgets', cli }, async () => { throw new Error('not signed in') })
    await fail('gitlabCliNoAccount', { baseUrl: 'https://gitlab.acme.test', project: 'acme/widgets', cli }, async argv => argv.at(-1) === 'user' ? '{}' : '{}')
    await fail('gitlabProjectReadOnly', { baseUrl: 'https://gitlab.acme.test', project: 'acme/widgets', cli }, routes(20))
    await fail('gitlabCaCertInvalid', { baseUrl: 'https://gitlab.acme.test', project: 'acme/widgets', cli, caCert: 'relative.pem' })
  })
})

describe('gitlab polling and replies', () => {
  afterEach(() => { vi.restoreAllMocks() })
  it('switches providers when toggling GitLab without clearing credentials', () => {
    const enabled = host().store.settings()
    const disabled = { ...enabled, sources: { ...enabled.sources, gitlab: { ...enabled.sources.gitlab!, enabled: false } } }
    expect(gitlabSelected(disabled)).toBe(false)
    expect(gitlabSelected(enabled)).toBe(true)
    expect(setupChanged(enabled, disabled)).toBe(true)
    expect(setupChanged(disabled, enabled)).toBe(true)
  })

  it('retries a failed issue stream without rewinding successful MR reads', async () => {
    const h = host()
    const since = '2020-01-01T00:00:00Z'
    h.state.set(KV.gitlab.since, since)
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    let offline = true
    vi.spyOn(h.commands, 'glabRaw').mockImplementation(async path => {
      if (!path.startsWith('issues?')) return '[]'
      expect(path).toContain(encodeURIComponent(since))
      if (offline) throw new Error('offline')
      return JSON.stringify([issue()])
    })
    await expect(pollRound(h)).rejects.toThrow('offline')
    expect(h.state.get(KV.gitlab.stream('issue'))).toBe(since)
    expect(h.state.get(KV.gitlab.stream('mr'))).not.toBe(since)
    offline = false
    await pollRound(h)
    expect(h.receive).toHaveBeenCalledTimes(1)
    expect(h.state.get(KV.gitlab.stream('issue'))).not.toBe(since)
  })

  it('continues past 5000 notes', async () => {
    const h = host()
    let page = 0
    let id = 1
    vi.spyOn(h.commands, 'glabRaw').mockImplementation(async () =>
      JSON.stringify(++page <= 50 ? Array.from({ length: 100 }, () => note(id++)) : [note(5001)]))
    expect(await h.commands.glabPages(GitlabNoteSchema, 'issues/1/notes')).toHaveLength(5001)
  })

  it('stops when an endpoint ignores pagination and repeats the same page', async () => {
    const h = host()
    const calls: string[] = []
    vi.spyOn(h.commands, 'glabRaw').mockImplementation(async path => {
      calls.push(path)
      return JSON.stringify(Array(100).fill(note()))
    })
    expect(await h.commands.glabPages(GitlabNoteSchema, 'merge_requests/8/discussions')).toHaveLength(100)
    expect(calls).toHaveLength(2)
  })

  it('polls issues, merge requests and notes since the cursor once with stable trigger ids', async () => {
    const h = host()
    h.state.set(KV.gitlab.since, '2020-01-01T00:00:00Z')
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    vi.spyOn(h.commands, 'glabRaw').mockImplementation(async (path) => {
      if (path.startsWith('issues?')) return JSON.stringify([issue()])
      if (path.startsWith('merge_requests?')) return JSON.stringify([{ ...issue(8), web_url: 'https://gitlab.acme.test/acme/widgets/-/merge_requests/8', source_branch: 'fix', target_branch: 'main' }])
      if (path.startsWith('issues/101/notes?')) return JSON.stringify([note(), note(56, { system: true, body: 'label' }), note(57, { author: { id: 7, username: 'agent-bot' }, body: 'mine' })])
      if (path.startsWith('merge_requests/8/notes?')) return JSON.stringify([])
      return '[]'
    })
    await pollRound(h, new AbortController().signal)
    const received = h.receive.mock.calls.map(([trigger]) => trigger)
    expect(received.map(trigger => trigger.id)).toEqual([
      key('gitlab-issue', '101'), key('gitlab-note', 'issue', '101', '55', '2020-01-02T00:10:00Z'),
      key('gitlab-mr', '8'),
    ])
    expect(received[0]).toMatchObject({ text: expect.stringContaining('Fix layout'), addressed: 'mention' })
    expect(received[1]).toMatchObject({ threads: [{ source: SOURCE, id: 'issue:101' }], addressed: 'mention', actor: { id: 'bob' } })
    expect(received[2]).toMatchObject({ meta: { isPr: true, number: 8 } })
    expect(h.health.gitlab).toMatchObject({ state: 'ready' })
    expect(h.state.get(KV.gitlab.since)).toBeDefined()
    expect(h.store.threads.get('gitlab:issue:101')?.meta).toMatchObject({ title: 'Fix layout', number: 101, isPr: false })
    // A second poll with the advanced cursor receives nothing new.
    h.receive.mockClear()
    await pollRound(h, new AbortController().signal)
    expect(h.receive).not.toHaveBeenCalled()
  })
  it('reads a thread conversation page as context with the description first', async () => {
    const commands = new Commands(() => gitlabDeployment(), {}, new AbortController().signal)
    vi.spyOn(commands, 'glabApi').mockImplementation((async (schema: unknown, path: string) => {
      const value = path.startsWith('issues/101/notes') ? [note()] : issue()
      return (schema as { parse(value: unknown): unknown }).parse(value)
    }) as never)
    const body = await readGitlabConversation(commands, 'issue', 101, 1)
    expect(body.messages.map(message => message.from)).toEqual(['alice', 'bob'])
    expect(body.messages[0]).toMatchObject({ id: 'https://gitlab.acme.test/acme/widgets/-/issues/101', text: expect.stringContaining('Fix layout') })
    expect(body.messages[1]).toMatchObject({ id: 'https://gitlab.acme.test/acme/widgets/-/issues/101#note_55', from: 'bob' })
  })
  it('reads a Merge Request for the worker report path', async () => {
    const h = host()
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    vi.spyOn(h.commands, 'glabApi').mockResolvedValue({ iid: 8, title: 'Fix layout', state: 'opened',
      web_url: 'https://gitlab.acme.test/acme/widgets/-/merge_requests/8', author: { id: 7, username: 'agent-bot' },
      source_branch: 'agent/fix-layout', target_branch: 'main' } as never)
    const mr = await readGitlabMr(h, 8)
    expect(mr).toMatchObject({ number: 8, state: 'opened', source_branch: 'agent/fix-layout', author: { username: 'agent-bot' } })
  })
  it('posts a note once with an idempotency marker and drops permanently gone notes', async () => {
    const h = host()
    const commandSpy = vi.spyOn(h.commands, 'glabPages').mockResolvedValue([])
    const apiSpy = vi.spyOn(h.commands, 'glabApi').mockResolvedValue({} as never)
    const message = { id: 'reply-1', channel: gitlabChannel('issue', 101, 'https://gitlab.acme.test/acme/widgets/-/issues/101'), text: 'Fixed', kind: 'reply' as const }
    expect(await sendGitlab(h, message)).toBe('sent')
    expect(commandSpy).toHaveBeenCalledWith(expect.anything(), 'issues/101/notes')
    expect(apiSpy).toHaveBeenCalledWith(expect.anything(), 'issues/101/notes', '--method', 'POST', '--raw-field', 'body=Fixed\n\n<!-- dsh-superagent:reply-1 -->')
    commandSpy.mockResolvedValue([{ id: 1, author: { username: 'agent-bot' }, body: 'Fixed\n\n<!-- dsh-superagent:reply-1 -->' }])
    apiSpy.mockClear()
    expect(await sendGitlab(h, message)).toBe('sent')
    expect(apiSpy).not.toHaveBeenCalled()
    apiSpy.mockRejectedValue(new CliError('Noteable not found', 410))
    commandSpy.mockResolvedValue([])
    expect(await sendGitlab(h, message)).toBe('gone')
    expect(gitlabLink({ kind: 'mr', number: '7', url: 'u' }, {})).toEqual({ url: 'u', label: { zh: 'GitLab MR !7', en: 'GitLab MR !7' } })
  })
  it('replies to a Merge Request diff discussion in that discussion endpoint', async () => {
    const h = host()
    const pagesSpy = vi.spyOn(h.commands, 'glabPages').mockResolvedValue([{ id: 'disc-1', individual_note: false,
      notes: [{ id: 1, author: { username: 'bob' }, body: 'please fix' }] }] as never)
    const apiSpy = vi.spyOn(h.commands, 'glabApi').mockResolvedValue({} as never)
    const message = { id: 'diff-reply', channel: gitlabChannel('mr', 8, 'https://gitlab.acme.test/acme/widgets/-/merge_requests/8#note_70', 'disc-1'),
      text: 'Done', kind: 'reply' as const }
    expect(await sendGitlab(h, message)).toBe('sent')
    expect(pagesSpy).toHaveBeenCalledWith(expect.anything(), 'merge_requests/8/discussions')
    expect(apiSpy).toHaveBeenCalledWith(expect.anything(), 'merge_requests/8/discussions/disc-1/notes', '--method', 'POST', '--raw-field', 'body=Done\n\n<!-- dsh-superagent:diff-reply -->')
    expect(gitlabLink({ kind: 'mr', number: '8', url: 'u', discussionId: 'disc-1' }, {})).toMatchObject({ label: { en: 'Comment thread on GitLab MR !8' } })
  })
  it('polls Merge Request discussions for diff-note mentions and marks their thread', async () => {
    const h = host()
    h.state.set(KV.gitlab.since, '2020-01-01T00:00:00Z')
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    const mr = { ...issue(8), web_url: 'https://gitlab.acme.test/acme/widgets/-/merge_requests/8', source_branch: 'fix', target_branch: 'main' }
    vi.spyOn(h.commands, 'glabRaw').mockImplementation(async (path) => {
      if (path.startsWith('issues?')) return '[]'
      if (path.startsWith('merge_requests?')) return JSON.stringify([mr])
      if (path.startsWith('merge_requests/8/discussions')) return JSON.stringify([{ id: 'disc-1', individual_note: false, notes: [
        { id: 70, body: '@agent-bot fix this line', author: { id: 9, username: 'alice' }, created_at: '2020-01-02T01:00:00Z', updated_at: null,
          type: 'DiffNote', position: { new_path: 'src/a.ts', new_line: 12 } }] }])
      return '[]'
    })
    await pollRound(h, new AbortController().signal)
    const received = h.receive.mock.calls.map(([trigger]) => trigger)
    const comment = received.find(trigger => trigger.id === key('gitlab-note', 'mr', '8', '70', ''))
    expect(comment).toMatchObject({ meta: { inline: true, discussionId: 'disc-1', kind: 'comment', issueKind: 'mr', isPr: true, path: 'src/a.ts', line: 12 },
      channel: { thread: 'gitlab:mr:8', address: { kind: 'mr', number: '8', discussionId: 'disc-1' } }, addressed: 'mention' })
  })
  it.each(['canceled', 'skipped', 'manual', 'failed', 'pending', 'running'])('never calls %s a success with no jobs', status => {
    expect(pipelineSummary({ id: 1, status }, [], 'main', 'jobs')).not.toContain('passed')
  })

  it('sends a default-branch Pipeline trigger only when failing jobs change after the baseline', async () => {
    const h = host()
    const settings = h.store.settings()
    h.store.saveSettings({ ...settings, sources: { ...settings.sources, gitlab: { enabled: true,
      config: { ...settings.sources.gitlab!.config, observeCi: true } } } })
    h.state.set(KV.gitlab.since, '2020-01-01T00:00:00Z')
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    let failed = false
    let status = 'success'
    vi.spyOn(h.commands, 'glabRaw').mockImplementation(async (path) => {
      if (path === '') return JSON.stringify({ default_branch: 'main' })
      if (path.startsWith('pipelines?ref=main')) {
        expect(path).toContain('&per_page=1')
        return JSON.stringify([{ id: 500, status, ref: 'main', sha: 'abcdef1234567',
        web_url: 'https://gitlab.acme.test/acme/widgets/-/pipelines/500' }])
      }
      if (path.startsWith('pipelines/500/jobs')) return JSON.stringify(failed ? [{ id: 1, name: 'test', status: 'failed' }] : [{ id: 1, name: 'test', status: 'success' }])
      return '[]'
    })
    await pollRound(h, new AbortController().signal)
    expect(h.receive).not.toHaveBeenCalled()
    expect(h.state.get(KV.gitlab.branchCi)).toMatchObject({ branch: 'main', failures: [], revision: 0 })
    failed = true
    status = 'failed'
    h.receive.mockClear()
    await pollRound(h, new AbortController().signal)
    const received = h.receive.mock.calls.map(([trigger]) => trigger)
    expect(received).toHaveLength(1)
    expect(received[0]).toMatchObject({ id: key('gitlab-ci', 'branch:main', '1'), threads: [{ source: SOURCE, id: 'ci:main' }],
      meta: { ci: true, branch: 'main', revision: 1 } })
    expect(received[0]!.text).toContain('CI failed 1/1 on main at abcdef1: test')
    expect(h.state.get(KV.gitlab.branchCi)).toMatchObject({ failures: ['test'], revision: 1 })
    failed = false
    for (status of ['running', 'canceled', 'skipped']) await pollRound(h)
    expect(h.receive).toHaveBeenCalledTimes(1)
    status = 'success'
    await pollRound(h)
    expect(h.receive).toHaveBeenCalledTimes(2)
    expect(h.state.get(KV.gitlab.branchCi)?.failures).toEqual([])
  })
  it('updates MR progress without triggering until failures change or recover', async () => {
    const h = host()
    const ticket = { origin: { triggerId: 'origin' }, follows: [{ thread: 'gitlab:mr:8', own: true }] } as Ticket
    vi.spyOn(h.tickets, 'open').mockReturnValue([ticket])
    vi.spyOn(h.triggers, 'get').mockReturnValue(undefined)
    vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
    let status = 'running'
    let id = 1
    vi.spyOn(h.commands, 'glabRaw').mockImplementation(async path => path === 'merge_requests/8'
      ? JSON.stringify({ ...issue(8), source_branch: 'fix', head_pipeline: { id, status } }) : '[]')
    for (status of ['running', 'success', 'failed', 'pending', 'failed', 'canceled', 'success']) {
      id++
      await pollRound(h)
    }
    expect(h.receive.mock.calls.map(([event]) => event.meta.pipelineId)).toEqual([4, 8])
    expect(h.receive.mock.calls[0]?.[0].text).toContain('CI failed')
  })

  it('binds an open agent Merge Request and reports merged/closed states to the ticket', async () => {
    const h = host()
    const item = issue(8, { web_url: 'https://gitlab.acme.test/acme/widgets/-/merge_requests/8' })
    const trigger = gitlabItemTrigger({ ...item, iid: 8 } as never, 'mr', 'agent-bot')
    const ticket = { id: 't1', title: 'Fix', decisionId: 'd1', channels: [], inputs: [], undelivered: [],
      mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'listed', sender: 'alice' }, actor: { source: SOURCE, id: 'alice' }, scope: 'small' },
      assignments: [], createdAt: '2020-01-02T00:00:00Z', updatedAt: '2020-01-02T00:00:00Z',
      origin: { triggerId: trigger.id, triggerIds: [trigger.id] }, execution: { name: 'fix-mr', directory: '/tmp/t1', assignment: '' }, follows: [] } as Ticket
    vi.spyOn(h.tickets, 'get').mockReturnValue(ticket as never)
    vi.spyOn(h.tickets, 'open').mockReturnValue([ticket] as never)
    vi.spyOn(h.triggers, 'get').mockReturnValue(trigger)
    const bind = vi.spyOn(h.tickets, 'bindThread').mockImplementation(() => ticket as never)
    const closed = vi.spyOn(h.tickets, 'threadClosed').mockImplementation(() => {})
    const mr = { iid: 8, number: 8, state: 'opened', web_url: item.web_url, author: { id: 7, username: 'agent-bot', name: 'Bot' },
      source_branch: 'agent/fix-mr', target_branch: 'main', title: 'Fix' }
    expect(claimGitlabMr(h, 't1', mr as never)).toBeUndefined()
    expect(bind).toHaveBeenCalledWith('t1', { source: SOURCE, id: 'mr:8' }, true)
    ticket.follows = [{ thread: 'gitlab:mr:8', own: true }]
    const ended = await observeGitlabMr(h, { ...mr, state: 'merged', merged_at: '2020-01-03T00:00:00Z', closed_at: null } as never)
    expect(ended).toBe(true)
    expect(closed).toHaveBeenCalledWith({ source: SOURCE, id: 'mr:8' }, 'merged', '2020-01-03T00:00:00Z')
    const notices = gitlabPullEndNotices({ ...ticket, ended: { at: '2020-01-03T00:00:00Z', outcome: 'merged', by: 'merge' },
      follows: [{ thread: 'gitlab:mr:8', own: true, closed: { at: '2020-01-03T00:00:00Z' } }],
      channels: [{ source: 'feishu', thread: 'feishu:chat:root', address: { chatId: 'oc_team' } }, { source: SOURCE, thread: 'gitlab:mr:8', address: { kind: 'mr', number: '8' } }] } as never,
      '修复这个按钮', gitlabDeployment().gitlab)
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({ kind: 'notice', channel: { source: 'feishu' }, text: '[MR !8](https://gitlab.acme.test/acme/widgets/-/merge_requests/8) 已合并。' })
  })
})

describe('gitlab prompts and skill', () => {
  it('registers the bundled GitLab skill only on a GitLab deployment', async () => {
    const { Prompts, defaultPrompts } = await import('../src/app/prompts.ts')
    const { Store } = await import('../src/app/store.ts')
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'gitlab-prompt-')), 'db.sqlite'))
    const gitlab = new Prompts(store, () => 100000, () => undefined, () => false, () => true)
    const names = gitlab.skills(defaultPrompts()).map(([name]) => name)
    expect(names).toEqual(['github', 'gitlab'])
    expect(gitlab.skills(defaultPrompts())[1]![1]).toContain('glab api')
    expect(new Prompts(store, () => 100000, () => undefined, () => false).skills(defaultPrompts()).map(([name]) => name)).toEqual(['github'])
    store.close()
  })
})

describe('gitlab worker environment', () => {
  it('injects a glab shim and git credentials for the configured host while keeping the GitHub layout unchanged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gitlab-env-'))
    try {
      const wrapper = join(dir, exeName('glab-bot'))
      if (windows) nativeFixture(wrapper, 'using System; class Fixture { static int Main(string[] args) { foreach (string name in args) Console.WriteLine(Environment.GetEnvironmentVariable(name)); return 0; } }')
      else writeFileSync(wrapper, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const deployment = gitlabDeployment({ stateDir: dir, gitlab: { ...gitlabDeployment().gitlab!, cli: wrapper } })
      await writeEnvironment(deployment, [])
      expect(readdirSync(workerBin(dir)).sort()).toEqual(['gh', 'glab', 'lark-cli'].map(exeName))
      const shim = readFileSync(join(workerBin(dir), exeName('glab')), windows ? 'utf16le' : 'utf8')
      if (!windows) {
      expect(shim).toContain(`exec '${wrapper}'`)
      expect(shim).toContain("GITLAB_HOST='gitlab.acme.test'")
      expect(shim).toContain("GITLAB_API_HOST='gitlab.acme.test'")
      expect(shim).toContain("GLAB_API_PROTOCOL='https'")
      expect(shim).toContain("GLAB_CHECK_UPDATE='false'")
      expect(readFileSync(join(workerBin(dir), 'gh'), 'utf8')).toContain('gh is unavailable in this GitLab installation')
      } else {
        for (const name of ['gh', 'glab', 'lark-cli']) expect(await isWindowsShim(join(workerBin(dir), exeName(name)))).toBe(true)
        const values = execFileSync(join(workerBin(dir), 'glab.exe'), ['GITLAB_HOST', 'GITLAB_API_HOST', 'GLAB_API_PROTOCOL', 'GLAB_CHECK_UPDATE'], { encoding: 'utf8' })
        expect(values.trim().split(/\r?\n/)).toEqual(['gitlab.acme.test', 'gitlab.acme.test', 'https', 'false'])
      }
      const config = readFileSync(workerGitConfig(dir), 'utf8')
      expect(config).toContain('[credential "https://gitlab.acme.test"]')
      expect(config).toContain(`helper = ${JSON.stringify(fixtureCredential(dir, wrapper, 'glab'))}`)
      expect(config).toContain('[url "https://gitlab.acme.test/"]')
      expect(config).toContain('insteadOf = git@gitlab.acme.test:')
      expect(gitCredentialScope(deployment)).toBe('https://gitlab.acme.test')
      expect(gitCredentialScope(testDeployment())).toBe('https://github.com')
      const custom = gitlabDeployment({ stateDir: dir, gitlab: { ...gitlabDeployment().gitlab!, baseUrl: 'http://10.0.0.10:90', cli: wrapper,
        host: '10.0.0.10:90', caCert: '/etc/ssl/internal-ca.pem' } })
      await writeEnvironment(custom, [])
      const customShim = readFileSync(join(workerBin(dir), exeName('glab')), 'utf8')
      if (!windows) {
      expect(customShim).toContain("GITLAB_HOST='10.0.0.10'")
      expect(customShim).toContain("GITLAB_API_HOST='10.0.0.10:90'")
      expect(customShim).toContain("GLAB_API_PROTOCOL='http'")
      expect(customShim).toContain("GLAB_CA_CERT='/etc/ssl/internal-ca.pem'")
      expect(customShim).toContain("SSL_CERT_FILE='/etc/ssl/internal-ca.pem'")
      } else {
        const values = execFileSync(join(workerBin(dir), 'glab.exe'), ['GITLAB_HOST', 'GITLAB_API_HOST', 'GLAB_API_PROTOCOL', 'GLAB_CA_CERT', 'SSL_CERT_FILE'], { encoding: 'utf8' })
        expect(values.trim().split(/\r?\n/)).toEqual(['10.0.0.10', '10.0.0.10:90', 'http', '/etc/ssl/internal-ca.pem', '/etc/ssl/internal-ca.pem'])
      }
      expect(readFileSync(workerGitConfig(dir), 'utf8')).toContain('[credential "http://10.0.0.10:90"]')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }, 60000)
})
