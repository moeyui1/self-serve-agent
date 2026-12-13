/**
 * `self-serve-worker` Preset plugin (`@local/dsh-self-serve-agent/preset-worker`).
 *
 * Mounted inside the `self-serve-worker` preset scope. Uses preset-scoped
 * prompt section + lazy per-agent restriction attachment so it works reliably
 * for fresh spawns, cold resumes, and blank-session preset switches alike.
 */

import { computeWorkerDeniedTools } from '../character/defaults.js'
import { createReadOnlyMemoryTools } from '../tools/memory-tools.js'

export const name = 'self-serve-worker-plugin'
export const inject = ['selfServe', 'tools', 'systemPrompt', 'agents']

export function apply(ctx) {
  const registry = ctx.selfServe.registry
  /** @type {Map<any, { parentSpace: any, dispose: () => void }>} */
  const liveWorkers = new Map()

  // Register read-only memory tools for workers
  for (const tool of createReadOnlyMemoryTools(ctx, registry, { isWorker: true })) {
    ctx.tools.register(tool)
  }

  const resolveParentCharacterId = (agent) => {
    try {
      const root = ctx.get('subagents')?.rootOf?.(agent)
      if (root?.id) return root.id
    } catch { /* fall through */ }
    return agent.session?.header?.parentSession || agent.id
  }

  const ensureAttached = (agent) => {
    if (!agent?.id) return null
    const existing = liveWorkers.get(agent)
    if (existing) {
      existing.parentSpace.reloadConfigIfChanged()
      return existing
    }
    const parentId = resolveParentCharacterId(agent)
    const parentSpace = registry.getIfExists(parentId) || registry.getOrCreate(parentId)

    const dispose = agent.ctx.effect(() => {
      let disposeRestriction
      try {
        const availableNames = typeof ctx.tools.getAll === 'function'
          ? null
          : (typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions(agent).map(d => d.name) : [])
        const denied = computeWorkerDeniedTools(parentSpace.config, availableNames)
        if (denied.length > 0) {
          disposeRestriction = agent.ctx.tools.restrict({ deny: denied })
        }
      } catch (err) {
        ctx.logger?.warn?.(`[self-serve-worker:${agent.id}] tool restriction skip: ${err instanceof Error ? err.message : String(err)}`)
      }
      return () => {
        disposeRestriction?.()
        liveWorkers.delete(agent)
      }
    }, 'self-serve.worker-agent')

    const entry = { parentSpace, dispose }
    liveWorkers.set(agent, entry)
    return entry
  }

  ctx.systemPrompt.section({
    name: 'self-serve:worker-persona',
    order: 50,
    interpolate: false,
    text: (assembleCtx) => {
      const agent = assembleCtx?.agent
      if (!agent) return ''
      const entry = ensureAttached(agent)
      return entry ? entry.parentSpace.readWorkerPersona() : ''
    },
  })

  ctx.on('agent/created', ({ agent }) => {
    ensureAttached(agent)
  })

  ctx.effect(() => () => {
    for (const entry of [...liveWorkers.values()]) {
      try { entry.dispose() } catch { /* ignore */ }
    }
    liveWorkers.clear()
  })
}
