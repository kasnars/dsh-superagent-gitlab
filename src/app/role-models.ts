/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** DSH 0.3 exposes providers through llm; a broken provider must not hide the rest. */
export async function modelCatalog(ctx: Context) {
  const providers = ctx.llm.listProviders()
  const results = await Promise.allSettled(providers.map(async provider =>
    ({ ...provider, models: await ctx.llm.listModels(provider.id) })))
  return {
    default: ctx.agentDefaultModel.currentSelection(),
    groups: results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []),
    failures: results.flatMap((result, i) => result.status === 'rejected' ? [{ provider: providers[i]!.id, error: String(result.reason) }] : []),
  }
}
export type ModelCatalog = Awaited<ReturnType<typeof modelCatalog>>

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  // The Agent owns this Session's durable choice. The profile default stays untouched.
  agent.model.select(selected)
  await ctx.sessionPersistence.flush()
}
