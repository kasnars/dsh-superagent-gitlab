import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition as projection, type Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import { initializeRoleModel, modelCatalog } from '../src/app/role-models.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })

async function fixture() {
  const ctx = new Context()
  contexts.push(ctx)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const events: SessionEvent[] = []
  let state: ReturnType<typeof projection.init> = { pending: null, lastUsed: null }
  const session = {
    snapshotEvents: () => events,
    requestHeader: () => events.find(event => event.type === 'request/header')?.data.header,
    append(type: string, data: unknown) {
      const event = { type, data } as SessionEvent
      events.push(event)
      state = projection.apply(state, event)
      return event
    },
  } as unknown as Session
  const model = new AgentModel(() => state, session, { provider: 'host', model: 'default' })
  const agent = { ctx, session, model } as unknown as Agent
  return { ctx, agent, resolve, flush, request: () => model.current() }
}

it('seeds the durable Agent model and respects subsequent manual selection', async () => {
  const { ctx, agent, request, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  expect(request()).toEqual({ provider: 'worker', model: 'one' })
  expect(flush).toHaveBeenCalledOnce()
  agent.model.select({ provider: 'manual', model: 'two' })
  expect(request()).toEqual({ provider: 'manual', model: 'two' })
})

it('keeps the default and available providers if a model adapter fails', async () => {
  const { ctx } = await fixture()
  ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'ok', model: 'one' }) })
  Object.assign(ctx.llm, {
    listProviders: () => [{ id: 'bad' }, { id: 'ok' }],
    listModels: async (provider: string) => {
      if (provider === 'bad') throw new Error('unavailable')
      return [{ id: 'one' }]
    },
  })
  expect(await modelCatalog(ctx)).toMatchObject({ default: { model: 'one' }, groups: [{ id: 'ok' }], failures: [{ provider: 'bad' }] })
})

it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
