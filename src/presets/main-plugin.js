/**
 * `self-serve` main Preset plugin (`@local/dsh-self-serve-agent/preset-main`).
 *
 * Mounted inside the `self-serve` preset scope (note: in DSH, a user often opens
 * a blank session on the default preset and then switches it to `self-serve` via
 * `agentPresets.select()` BEFORE the first turn — in that case `agent/created`
 * already fired before rebind!).
 *
 * Therefore we register Preset-scoped prompt sections, dynamic contexts, and
 * `agent/pre-step` / `agent/status` / `session/event` listeners directly on the
 * Preset's own `ctx` (which DSH scope-filters automatically to every Agent
 * currently bound to this preset, whether created on `self-serve` OR switched
 * into `self-serve`), and lazily bind per-agent tool restrictions + idle timers
 * on the first observed event (`agent/created`, prompt assembly, `agent/pre-step`,
 * or `agent/status`).
 */

import { importDshPackage } from '../dsh-runtime.js'
import { renderWorkingMemoryPromptContext } from '../memory/working-memory.js'
import { computeMainDeniedTools } from '../character/defaults.js'
import { reconcileSessionTitle } from '../character/title-sync.js'
import { runAssociativeRecall } from '../cognition/recall.js'
import { assessConsolidationNeed, consolidateSessionSlice, consolidateWorkerSettlement } from '../cognition/consolidator.js'
import { extractPlainTextFromContent } from '../cognition/llm-json.js'
import { buildTimeGapNotice, computeElapsedSinceLastTurn, isLongTimeGap } from '../cognition/time-gap.js'
import { createReadOnlyMemoryTools, createWriteMemoryTools } from '../tools/memory-tools.js'
import { createCharacterConfigureTool } from '../tools/character-tools.js'
import { createWorkerTools } from '../workers/tools.js'
import { syncWorkersFromSubagentCatalog } from '../workers/sync.js'
import { registerCharacterAndMemoryCommands } from '../commands/commands.js'

const { createUserMessage } = await importDshPackage('@deepseek-ai/dsh-llm')

export const name = 'self-serve-main'
export const inject = ['selfServe', 'tools', 'systemPrompt', 'agents', 'sessions']

export function apply(ctx) {
  const selfServe = ctx.selfServe
  const registry = selfServe.registry

  /** @type {Map<any, { space: any, state: any, dispose: () => void, refreshRestrictions: () => void, clearIdleTimer: () => void, scheduleIdle: () => void }>} */
  const liveAgents = new Map()

  const applyMainToolRestrictions = (agent, space, state) => {
    state.restrictionDisposer?.()
    state.restrictionDisposer = undefined

    // On DSH 0.3+ (`tools.getAll` present), `restrict({ deny })` accepts any tool name
    // (including dynamically provided or PTC-bound tools). On DSH 0.2.x, filter by `definitions(agent)`.
    const availableNames = typeof ctx.tools.getAll === 'function'
      ? null
      : (typeof ctx.tools.definitions === 'function' ? ctx.tools.definitions(agent).map(d => d.name) : [])
    const denied = computeMainDeniedTools(space.config, availableNames)
    if (denied.length === 0) return

    try {
      state.restrictionDisposer = agent.ctx.tools.restrict({ deny: denied })
    } catch (err) {
      ctx.logger?.warn?.(`[self-serve:${agent.id}] tool restriction partial skip: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Lazily attach per-agent state (works for both fresh creation and blank-session preset switch). */
  const ensureAttached = (agent) => {
    if (!agent?.id) return null
    const existing = liveAgents.get(agent)
    if (existing) {
      if (existing.space.reloadConfigIfChanged()) {
        existing.refreshRestrictions()
      }
      return existing
    }

    const space = registry.getOrCreate(agent.id)
    const state = {
      restrictionDisposer: undefined,
      idleTimer: undefined,
      consolidating: false,
      disposed: false,
      /** Rolling last 3 turns of recalled memory IDs to suppress repetitive injection. */
      recentRecalls: [],
    }

    // Reconcile any existing DSH session title (user rename always wins; provider title adopted only if still default/auto)
    try {
      const titleSnap = ctx.get('sessionTitle')?.get?.(agent.session)
      if (titleSnap) {
        void reconcileSessionTitle(space, titleSnap, registry).catch(() => {})
      }
    } catch { /* ignore */ }

    // Non-blocking worker catalog self-healing sync on resume/attach
    void syncWorkersFromSubagentCatalog(ctx, space, agent.id).catch(() => {})

    const clearIdleTimer = () => {
      if (state.idleTimer !== undefined) {
        clearTimeout(state.idleTimer)
        state.idleTimer = undefined
      }
    }

    const scheduleIdle = () => {
      clearIdleTimer()
      space.reloadConfigIfChanged()
      const cfg = space.config.memory
      if (!cfg.enabled || !cfg.consolidation.enabled || state.disposed) return

      state.idleTimer = setTimeout(async () => {
        state.idleTimer = undefined
        if (state.disposed || state.consolidating) return
        if (agent.status && agent.status !== 'idle') return

        const check = assessConsolidationNeed(space, agent.session)
        if (!check.eligible) return

        state.consolidating = true
        const controller = new AbortController()
        try {
          const res = await consolidateSessionSlice({
            space,
            llm: ctx.get('llm'),
            agent,
            ctx,
            fromSeq: check.fromSeq,
            toSeq: check.candidateCutSeq,
            forceCut: false,
            maxChunks: 3,
            signal: controller.signal,
          })
          if (res.consolidated && !state.disposed) {
            const compaction = ctx.get('compaction')
            const meter = ctx.get('tokenMeter')
            if (compaction && meter && agent.status === 'idle') {
              try {
                const m = meter.measure(agent.session)
                const header = agent.session.requestHeader()
                const target = header?.config
                if (target?.provider && target?.model) {
                  const info = await ctx.get('llm')?.resolveModelInfo?.(target.provider, target.model, controller.signal)
                  const win = info?.context?.contextWindow
                  if (win && m.totalTokens >= win * space.config.memory.consolidation.softThresholdRatio) {
                    await compaction.compactNow(agent, controller.signal)
                  }
                }
              } catch { /* skip folding if agent became busy; memories are already safely persisted */ }
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          ctx.logger?.warn?.(`[self-serve:${agent.id}] idle consolidation failed: ${msg}`)
          space.logActivity('error', `Idle consolidation failed: ${msg.slice(0, 200)}`, {
            stage: 'idle-consolidation',
            fromSeq: check.fromSeq,
            candidateCutSeq: check.candidateCutSeq,
          })
        } finally {
          state.consolidating = false
        }
      }, cfg.consolidation.idleDelayMs)
    }

    const dispose = agent.ctx.effect(() => {
      applyMainToolRestrictions(agent, space, state)
      return () => {
        state.disposed = true
        clearIdleTimer()
        state.restrictionDisposer?.()
        liveAgents.delete(agent)
      }
    }, 'self-serve.main-agent')

    const entry = {
      space,
      state,
      dispose,
      refreshRestrictions: () => applyMainToolRestrictions(agent, space, state),
      clearIdleTimer,
      scheduleIdle,
    }
    liveAgents.set(agent, entry)
    return entry
  }

  const onCharacterUpdated = (agent) => {
    const entry = ensureAttached(agent)
    if (entry) entry.refreshRestrictions()
  }

  // 1. Register Preset-scoped model tools
  const allTools = [
    ...createReadOnlyMemoryTools(ctx, registry, { isWorker: false }),
    ...createWriteMemoryTools(ctx, registry),
    createCharacterConfigureTool(ctx, registry, onCharacterUpdated),
    ...createWorkerTools(ctx, registry),
  ]
  for (const tool of allTools) {
    ctx.tools.register(tool)
  }

  // 2. Register Preset-scoped `/character` and `/memory` slash commands
  const cmdDisposers = registerCharacterAndMemoryCommands(ctx, registry, onCharacterUpdated)
  ctx.effect(() => () => {
    for (const d of cmdDisposers) {
      try { d() } catch { /* ignore */ }
    }
  })

  // 3. Preset-scoped dynamic persona section & L1 Working Memory context
  //    (automatically applies even when a blank session switches into `self-serve` after `agent/created`)
  ctx.systemPrompt.section({
    name: 'self-serve:character-persona',
    order: 50,
    interpolate: false,
    text: (assembleCtx) => {
      const agent = assembleCtx?.agent
      if (!agent) return ''
      const entry = ensureAttached(agent)
      return entry ? entry.space.readMainPersona() : ''
    },
  })

  ctx.systemPrompt.context({
    name: 'self-serve:working-memory',
    order: 150,
    interpolate: false,
    text: (assembleCtx) => {
      const agent = assembleCtx?.agent
      if (!agent) return ''
      const entry = ensureAttached(agent)
      if (!entry) return ''
      entry.space.syncIndexIncremental()
      return renderWorkingMemoryPromptContext(entry.space)
    },
  })

  // 4. Preset-scoped lifecycle listeners (DSH scope-filters these to every agent bound to this preset!)
  ctx.on('agent/created', ({ agent }) => {
    ensureAttached(agent)
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, messages, signal, modelSelection } = payload
    const entry = ensureAttached(agent)
    if (entry) {
      entry.clearIdleTimer()
      if (modelSelection?.provider && modelSelection?.model) {
        entry.space.recordModelRoute(modelSelection)
      }
    }

    const decision = await next()
    if (decision.kind !== 'enter' || !entry) return decision

    const hasTriggerInput = messages.some((m) => {
      const k = m?.source?.kind
      return k === 'user' || k === 'subagent-notice' || k === 'agent-message'
    })
    if (!hasTriggerInput || signal?.aborted) return decision

    try {
      const gapHours = entry.space.config.memory.consolidation?.topicBreakGapHours ?? 6
      const gapInfo = computeElapsedSinceLastTurn(agent.session)
      const afterLongGap = Boolean(gapInfo && isLongTimeGap(gapInfo.elapsedMs, gapHours))

      // Reset rolling 3-turn cooldown after a long silence so relevant memories can surface freely again
      if (afterLongGap) {
        entry.state.recentRecalls = []
      }

      const recentlyRecalledIds = new Set(entry.state.recentRecalls.flat())
      const recalled = await runAssociativeRecall({
        space: entry.space,
        registry,
        llm: ctx.get('llm'),
        ctx,
        sessionQuery: ctx.get('sessionQuery'),
        agent,
        incomingMessages: messages,
        modelSelection,
        recentlyRecalledIds,
        elapsedSinceLastTurnMs: gapInfo?.elapsedMs,
        signal,
      })
      // Advance 3-turn cooldown window on every human/trigger turn
      entry.state.recentRecalls.push(recalled.selectedIds || [])
      if (entry.state.recentRecalls.length > 3) entry.state.recentRecalls.shift()

      const timeGapText = afterLongGap ? buildTimeGapNotice(gapInfo.elapsedMs) : null
      const combinedText = [timeGapText, recalled.blockText].filter(Boolean).join('\n\n')

      if (combinedText) {
        const recallMsg = createUserMessage({
          content: [{ type: 'text', text: combinedText }],
          source: { kind: 'self-serve-recall', form: recalled.blockText ? 'recall' : 'time-gap' },
        })
        return {
          ...decision,
          messages: [...decision.messages, recallMsg],
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      ctx.logger?.warn?.(`[self-serve:${agent.id}] associative recall skipped: ${msg}`)
      entry.space.logActivity('error', `Associative recall skipped: ${msg.slice(0, 200)}`, { stage: 'recall' })
    }
    return decision
  })

  ctx.on('agent/status', ({ agent, status }) => {
    const entry = ensureAttached(agent)
    if (!entry) return
    if (status === 'idle') entry.scheduleIdle()
    else entry.clearIdleTimer()
  })

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'session/title') return
    const agent = ctx.agents.get(session.id)
    if (!agent) return
    const entry = ensureAttached(agent)
    if (!entry) return
    void reconcileSessionTitle(entry.space, event.data, registry).catch(() => {})
  })

  // Also observe `subagent/end` so resumed/cold-woken workers still distill takeaways upon settlement!
  ctx.on('subagent/end', (info) => {
    if (!info?.local || !info.parentSessionId || !info.id) return
    const parentAgent = ctx.agents.get(info.parentSessionId)
    if (!parentAgent) return
    const entry = liveAgents.get(parentAgent)
    if (!entry) return
    const workerRec = entry.space.index.getWorkerByChildSessionId(String(info.id))
    if (!workerRec) return
    const outputText = extractPlainTextFromContent(info.lastAssistantMessage)
    if (!outputText) return
    void consolidateWorkerSettlement({
      space: entry.space,
      llm: ctx.get('llm'),
      parentAgent,
      workerName: workerRec.worker_name,
      childSessionId: String(info.id),
      outputText,
    }).catch((err) => {
      ctx.logger?.warn?.(`[self-serve:${parentAgent.id}] resumed worker settlement consolidation failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  })

  // Subscribe to host-level character updates (e.g. toggles from the Character Brain UI panel)
  if (typeof selfServe.onCharacterUpdated === 'function') {
    ctx.effect(() => selfServe.onCharacterUpdated((characterId) => {
      for (const [agent, entry] of liveAgents.entries()) {
        if (agent.id === characterId) {
          entry.space.reloadConfig()
          entry.refreshRestrictions()
        }
      }
    }), 'self-serve.character-update-sync')
  }

  // Double-owned cleanup on plugin unload
  ctx.effect(() => () => {
    for (const entry of [...liveAgents.values()]) {
      try { entry.dispose() } catch { /* ignore */ }
    }
    liveAgents.clear()
  })
}
