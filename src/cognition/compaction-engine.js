/**
 * SelfServeCompactionEngine:
 * Subclasses `@deepseek-ai/dsh-compaction-basic`'s `BasicCompactionEngine` so
 * we inherit DSH's lock-bracket transaction protocol, model-switch checks,
 * tool-result pruning, and context-overflow recovery, while customizing:
 *   1. Per-character `softThresholdRatio`, `retainRatio`, and `hotTailTurns`
 *      read live from each character's `character.yaml`.
 *   2. Hot-tail protection during BOTH automatic pressure compaction and manual
 *      `/memory consolidate` / `/compact` idle compaction (preserving recent
 *      human turns verbatim instead of folding the active conversation away).
 *   3. Accurate chronological log seq bounds on non-monotonic `surface.nodes`
 *      after prior compaction replacements.
 *   4. Consolidation into Markdown + SQLite before folding into a compact
 *      "Archived Conversation Pointer" checkpoint.
 */

import { randomUUID } from 'node:crypto'
import { importDshPackage } from '../dsh-runtime.js'
import { consolidateSessionSlice } from './consolidator.js'
import { resolveCognitiveRoute } from './llm-json.js'
import { parseEventTime } from './time-gap.js'

const {
  CompactionId,
  ManualCompactionError,
  compactCheckpointSource,
  toolPairingBalancedBefore,
  toolPairingBalancedAfter,
} = await importDshPackage('@deepseek-ai/dsh-compaction')
const { BasicCompactionEngine } = await importDshPackage('@deepseek-ai/dsh-compaction-basic')
const { createUserMessage } = await importDshPackage('@deepseek-ai/dsh-llm')

const CHECKPOINT_PREAMBLE =
  'This is an automatically generated archive pointer condensing an earlier span of the conversation that has already been persisted into long-term memory. Treat it as established background and continue seamlessly from the messages that follow.'

/**
 * Resolve the true chronological `[minSeq, maxSeq]` span of non-checkpoint surface nodes
 * covered by the compaction input. Handles non-monotonic `session.surface.nodes` produced
 * by earlier compaction replacements (where node 1 has a higher seq than nodes 2..N).
 *
 * @param {any} session
 * @param {{ messages: readonly any[] }} input
 * @returns {{ startSeq: number, endSeq: number, hasNonCheckpointNodes: boolean }}
 */
export function resolveChronologicalSpan(session, input) {
  const nodes = session?.surface?.nodes || []
  if (nodes.length === 0) {
    const tail = Math.max(0, Number(session?.seq ?? 1) - 1)
    return { startSeq: 0, endSeq: tail, hasNonCheckpointNodes: false }
  }
  const firstEv = session.eventAt(nodes[0])
  const firstIdx = firstEv?.type === 'system/message' ? 1 : 0
  const hasLeadingSystem = firstIdx === 1 && input?.messages?.[0]?.role === 'system'
  const spanLen = Math.max(0, (input?.messages?.length ?? 0) - (hasLeadingSystem ? 1 : 0))
  const selectedNodes = spanLen > 0
    ? nodes.slice(firstIdx, Math.min(nodes.length, firstIdx + spanLen))
    : nodes.slice(firstIdx)

  const realSeqs = []
  for (const seq of selectedNodes) {
    let ev
    try { ev = session.eventAt(seq) } catch { continue }
    if (!ev) continue
    if (ev.type === 'system/message') continue
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'compact-checkpoint') continue
    realSeqs.push(Number(seq))
  }

  if (realSeqs.length > 0) {
    return {
      startSeq: Math.min(...realSeqs),
      endSeq: Math.max(...realSeqs),
      hasNonCheckpointNodes: true,
    }
  }
  const numeric = selectedNodes.map(Number)
  return {
    startSeq: numeric.length > 0 ? Math.min(...numeric) : 0,
    endSeq: numeric.length > 0 ? Math.max(...numeric) : 0,
    hasNonCheckpointNodes: false,
  }
}

/**
 * Select an inclusive surface range `[start, end]` starting at the first non-system node
 * that preserves BOTH `retainTokens` AND at least `hotTailTurns` recent human turns verbatim,
 * aligned to balanced tool-call/result boundaries.
 *
 * @param {any} session
 * @param {{ nodes: readonly { seq: any, tokens: number, heuristicTokens: number }[] }} measurement
 * @param {{ retainTokens?: number, hotTailTurns?: number, manual?: boolean, isBalancedBefore?: (s: any, seq: any) => boolean }} opts
 * @returns {{ start: any, end: any, startIdx: number, endIdx: number, shadowedSeqs: any[] } | null}
 */
export function selectHotTailProtectedSurfaceRange(session, measurement, opts = {}) {
  const surfaceNodes = session?.surface?.nodes
  const pricedNodes = measurement?.nodes
  if (!Array.isArray(surfaceNodes) || !Array.isArray(pricedNodes) || surfaceNodes.length === 0) return null
  if (surfaceNodes.length !== pricedNodes.length) return null

  const checkBalancedBefore = opts.isBalancedBefore || toolPairingBalancedBefore
  let firstIdx = 0
  try {
    if (session.eventAt(surfaceNodes[0])?.type === 'system/message') firstIdx = 1
  } catch { /* ignore */ }
  if (firstIdx >= surfaceNodes.length) return null

  // 1. Token-budget retention boundary
  const retainTokens = Math.max(0, Number(opts.retainTokens) || 0)
  let tokenKeepFromIdx = surfaceNodes.length
  if (retainTokens > 0) {
    let acc = 0
    for (let i = pricedNodes.length - 1; i >= firstIdx; i -= 1) {
      acc += Number(pricedNodes[i]?.tokens || 0)
      tokenKeepFromIdx = i
      if (acc >= retainTokens) break
    }
  }

  // 2. Human-turn hot-tail retention boundary (respecting both turn count AND time decay)
  const configuredHotTail = Math.max(0, Math.trunc(Number(opts.hotTailTurns) || 0))
  const maxAgeMs = typeof opts.hotTailMaxAgeMs === 'number' && opts.hotTailMaxAgeMs > 0
    ? opts.hotTailMaxAgeMs
    : Infinity
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()
  const cutoffTime = Number.isFinite(maxAgeMs) ? nowMs - maxAgeMs : -Infinity

  const humanTurnIndices = []
  const hotHumanTurnIndices = []
  for (let i = firstIdx; i < surfaceNodes.length; i += 1) {
    let ev
    try { ev = session.eventAt(surfaceNodes[i]) } catch { continue }
    if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
      humanTurnIndices.push(i)
      const evTime = parseEventTime(ev.time)
      if (evTime === null || evTime >= cutoffTime) {
        hotHumanTurnIndices.push(i)
      }
    }
  }

  let effectiveHotTail = configuredHotTail
  if (opts.manual && configuredHotTail > 0 && hotHumanTurnIndices.length > 0 && hotHumanTurnIndices.length <= configuredHotTail && humanTurnIndices.length === hotHumanTurnIndices.length) {
    // Manual `/memory consolidate` on a shorter all-hot session still protects at least the latest turn
    // (or up to N-2 turns) so explicit user requests make progress without wiping the active turn.
    effectiveHotTail = hotHumanTurnIndices.length >= 3 ? Math.max(1, hotHumanTurnIndices.length - 2) : 0
  }

  let turnKeepFromIdx = surfaceNodes.length
  if (effectiveHotTail > 0) {
    if (hotHumanTurnIndices.length > effectiveHotTail) {
      turnKeepFromIdx = hotHumanTurnIndices[hotHumanTurnIndices.length - effectiveHotTail]
    } else if (hotHumanTurnIndices.length > 0) {
      // Protect only the still-hot turns; any cooled turns BEFORE hotHumanTurnIndices[0] are compactable!
      turnKeepFromIdx = hotHumanTurnIndices[0]
    }
    // If hotHumanTurnIndices.length === 0 (all turns are cooled past topicBreakGapHours), turnKeepFromIdx stays surfaceNodes.length
  }

  // Keep the MORE protective (earlier) boundary of token-budget and hot-tail turns
  let keepFromIdx = Math.min(tokenKeepFromIdx, turnKeepFromIdx)
  if (keepFromIdx <= firstIdx) return null

  while (keepFromIdx > firstIdx) {
    let ok = true
    try { ok = checkBalancedBefore(session, surfaceNodes[keepFromIdx]) } catch { ok = true }
    if (ok) break
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  const endIdx = keepFromIdx - 1
  return {
    start: surfaceNodes[firstIdx],
    end: surfaceNodes[endIdx],
    startIdx: firstIdx,
    endIdx,
    shadowedSeqs: surfaceNodes.slice(firstIdx, endIdx + 1),
  }
}

export class SelfServeCompactionEngine extends BasicCompactionEngine {
  static inject = [
    ...new Set([
      ...(Array.isArray(BasicCompactionEngine.inject)
        ? BasicCompactionEngine.inject
        : ['llm', 'tokenMeter', 'sessions', 'sessionProjections']),
      'selfServe',
    ]),
  ]

  constructor(ctx, config = {}) {
    super(ctx, {
      thresholdRatio: 0.55,
      retainRatio: 0.20,
      ...config,
    })
  }

  /**
   * Honor each character's own `softThresholdRatio`, `retainRatio`, and `hotTailTurns`
   * from `character.yaml` during automatic step-pressure compaction.
   * Context-overflow recovery delegates directly to `super.compactIfNeeded`.
   */
  async compactIfNeeded(agent, trigger, signal) {
    if (trigger !== 'pressure') {
      return super.compactIfNeeded(agent, trigger, signal)
    }
    const selfServe = this.ctx.get('selfServe')
    const session = agent?.session
    if (!selfServe || !session) {
      return super.compactIfNeeded(agent, trigger, signal)
    }
    const space = selfServe.registry.getOrCreate(session.id)
    space.reloadConfigIfChanged()
    const memCfg = space.config.memory
    if (!memCfg.enabled || !memCfg.consolidation.enabled) {
      return super.compactIfNeeded(agent, trigger, signal)
    }

    const header = session.requestHeader?.()
    const target = header?.config
    if (!target?.provider || !target?.model) return null

    let info
    try {
      info = await this.ctx.llm.resolveModelInfo(target.provider, target.model, signal)
    } catch {
      return super.compactIfNeeded(agent, trigger, signal)
    }
    const contextWindow = info?.context?.contextWindow
    if (!contextWindow || contextWindow <= 0) {
      return super.compactIfNeeded(agent, trigger, signal)
    }

    const reservedOut = header.config.maxTokens ?? info.defaultMaxTokens ?? 0
    const headroom = this.config?.headroomTokens ?? 65536
    const softRatio = memCfg.consolidation.softThresholdRatio
    const retainRatio = memCfg.consolidation.retainRatio
    const hotTailTurns = memCfg.consolidation.hotTailTurns

    const thresholdTokens = Math.max(
      1024,
      Math.floor(Math.min(contextWindow * softRatio, Math.max(contextWindow * 0.5, contextWindow - reservedOut - headroom))),
    )
    const retainTokens = Math.max(0, Math.floor(Math.max(0, contextWindow - reservedOut) * retainRatio))

    const meter = this.ctx.tokenMeter
    let measurement = meter.measure(session, header)
    if (measurement.totalTokens < thresholdTokens) return null

    // Model-free pruning pass first
    const prune = this.ctx.get('toolResultPruner')
    if (prune !== undefined) {
      prune.pruneSession(session)
      measurement = meter.measure(session, header)
    }
    if (measurement.totalTokens < thresholdTokens) return null

    // Select range respecting BOTH character's retainTokens AND hotTailTurns (with time decay)
    const hotTailMaxAgeMs = (memCfg.consolidation.topicBreakGapHours ?? 6) * 3_600_000
    let range = selectHotTailProtectedSurfaceRange(session, measurement, {
      retainTokens,
      hotTailTurns,
      hotTailMaxAgeMs,
      manual: false,
    })
    // If hotTailTurns prevented freeing space above soft threshold, fall back to token-only retention
    if (range === null) {
      range = selectHotTailProtectedSurfaceRange(session, measurement, {
        retainTokens,
        hotTailTurns: 0,
        manual: false,
      })
    }
    if (range === null) return null

    return this.compactRegion(range.start, range.end, agent, signal)
  }

  /**
   * Idle-session manual/background compaction that protects the character's recent
   * `hotTailTurns` verbatim while durably committing DSH's standalone compaction bracket.
   */
  compactNow(agent, signal, sourceCommandId) {
    signal?.throwIfAborted()
    const selfServe = this.ctx.get('selfServe')
    const session = agent?.session
    if (!selfServe || !session) {
      return super.compactNow(agent, signal, sourceCommandId)
    }
    const space = selfServe.registry.getOrCreate(session.id)
    space.reloadConfigIfChanged()
    if (!space.config.memory.enabled || space.config.memory.consolidation.hotTailTurns <= 0) {
      return super.compactNow(agent, signal, sourceCommandId)
    }

    const hotTailTurns = space.config.memory.consolidation.hotTailTurns
    try {
      return agent.runMaintenance(async (agentSignal) => {
        const opSignal = signal ? AbortSignal.any([agentSignal, signal]) : agentSignal
        try {
          opSignal.throwIfAborted()
          const meter = this.ctx.tokenMeter
          const measurement = meter.measure(session)
          const selection = selectHotTailProtectedSurfaceRange(session, measurement, {
            retainTokens: 0,
            hotTailTurns,
            hotTailMaxAgeMs: (space.config.memory.consolidation.topicBreakGapHours ?? 6) * 3_600_000,
            manual: true,
          })
          if (selection === null) return null

          // Verify balanced end boundary
          if (!toolPairingBalancedBefore(session, selection.start) || !toolPairingBalancedAfter(session, selection.end)) {
            return null
          }

          const selectedNodes = measurement.nodes.slice(selection.startIdx, selection.endIdx + 1)
          const shadowedTokenCount = selectedNodes.reduce((sum, n) => sum + Number(n.heuristicTokens || 0), 0)
          const shadowedRouteTokenCount = selectedNodes.reduce((sum, n) => sum + Number(n.tokens || 0), 0)
          const input = buildReplayInput(session, selection.shadowedSeqs)

          const compactionId = CompactionId(randomUUID())
          const lifecycle = {
            compactionId,
            ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
            turn: null,
          }
          const startEvent = session.append('compaction/start', lifecycle)
          let closed = false
          try {
            const summaryResult = await this.summarize(input, agent, opSignal)
            opSignal.throwIfAborted()

            const checkpointMessage = createUserMessage({
              content: [
                { type: 'text', text: `${CHECKPOINT_PREAMBLE}\n\n<compacted-summary>` },
                ...summaryResult.summary,
                { type: 'text', text: '</compacted-summary>' },
              ],
              source: compactCheckpointSource(compactionId, sourceCommandId),
            })

            const framedTokens = meter.estimateMessage(checkpointMessage)
            if (framedTokens >= shadowedRouteTokenCount) {
              throw new Error(`archive pointer is not smaller than shadowed span (${framedTokens} >= ${shadowedRouteTokenCount})`)
            }

            // Re-verify selected span remained stable during async consolidation
            const liveNodes = session.surface.nodes
            const curStartIdx = liveNodes.indexOf(selection.start)
            const curEndIdx = liveNodes.indexOf(selection.end)
            if (curStartIdx === -1 || curEndIdx === -1 || curEndIdx < curStartIdx
              || (curEndIdx - curStartIdx + 1) !== selection.shadowedSeqs.length) {
              throw new ManualCompactionError('changed', 'the compacted history changed during manual compaction')
            }

            const summaryEvent = session.append('compaction/summary', {
              compactionId,
              ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
              summary: summaryResult.summary,
              shadowedRange: { start: selection.start, end: selection.end },
              shadowedSeqs: [...selection.shadowedSeqs],
              shadowedTokenCount,
              provider: summaryResult.provider,
              model: summaryResult.model,
            })
            session.append('user/message', checkpointMessage, {
              surfaceOp: { op: 'replace', startSeq: selection.start, endSeq: selection.end },
              sourceEventSeqs: [startEvent.seq, summaryEvent.seq, ...selection.shadowedSeqs],
            })
            const endEvent = session.append('compaction/end', lifecycle)
            closed = true
            await this.ctx.sessions.flush(session)

            return {
              compactionId,
              ...(sourceCommandId === undefined ? {} : { sourceCommandId }),
              startSeq: startEvent.seq,
              summarySeq: summaryEvent.seq,
              endSeq: endEvent.seq,
              summary: summaryResult.summary,
              shadowedRange: { start: selection.start, end: selection.end },
              shadowedSeqs: [...selection.shadowedSeqs],
              shadowedTokenCount,
            }
          } catch (err) {
            if (!closed) {
              try {
                session.append('compaction/end', {
                  ...lifecycle,
                  error: err instanceof Error ? err.message : String(err),
                })
                await this.ctx.sessions.flush(session)
              } catch { /* ignore close error */ }
            }
            if (err instanceof ManualCompactionError) throw err
            throw new ManualCompactionError('summary', err instanceof Error ? err.message : String(err), { cause: err })
          }
        } catch (err) {
          if (agentSignal.aborted && opSignal.reason === agentSignal.reason) {
            throw new ManualCompactionError('cancelled', 'manual compaction was cancelled', { cause: err })
          }
          opSignal.throwIfAborted()
          throw err
        }
      })
    } catch (error) {
      throw new ManualCompactionError(
        'busy',
        'manual compaction requires an idle agent with no waking queued work',
        { cause: error },
      )
    }
  }

  /**
   * Override the sole documented subclass hook of `BasicCompactionEngine`.
   * Consolidates the shadowed span into the character's permanent Markdown+SQLite
   * memory bank and returns a compact, lossless-reference archive pointer checkpoint.
   */
  async summarize(input, agent, signal) {
    const selfServe = this.ctx.get('selfServe')
    const session = agent?.session
    if (!selfServe || !session) {
      return super.summarize(input, agent, signal)
    }

    const space = selfServe.registry.getOrCreate(session.id)
    if (!space.config.memory.enabled) {
      return super.summarize(input, agent, signal)
    }

    const { startSeq, endSeq, hasNonCheckpointNodes } = resolveChronologicalSpan(session, input)
    const route = resolveCognitiveRoute(space, agent, undefined, this.ctx)
    const provider = route?.provider || session.requestHeader()?.config?.provider || agent.options?.provider || 'self-serve'
    const model = route?.model || session.requestHeader()?.config?.model || agent.options?.model || 'memory-archive'

    // 1. Ensure the shadowed range is durably consolidated into Markdown+SQLite memory
    let consolidationResult = null
    const alreadyConsolidatedThrough = Number(space.state.last_consolidated_seq ?? -1)
    if (hasNonCheckpointNodes && endSeq > alreadyConsolidatedThrough) {
      const fromSeq = Math.max(startSeq, alreadyConsolidatedThrough + 1)
      if (fromSeq <= endSeq) {
        try {
          consolidationResult = await consolidateSessionSlice({
            space,
            llm: this.ctx.llm,
            agent,
            ctx: this.ctx,
            fromSeq,
            toSeq: endSeq,
            forceCut: true,
            maxChunks: 6,
            isBalancedBefore: toolPairingBalancedBefore,
            signal,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          this.ctx.logger?.warn?.(`[self-serve:${session.id}] consolidation during compaction failed, falling back to basic summarizer: ${msg}`)
          space.logActivity('error', `Compaction consolidation failed (seq ${fromSeq}..${endSeq}): ${msg.slice(0, 200)}`, {
            stage: 'compaction-consolidate',
            fromSeq,
            endSeq,
          })
          return super.summarize(input, agent, signal)
        }
      }
    }

    // 2. Collect episode pointers covering this archived span (including newly created ones)
    const episodes = consolidationResult?.createdEpisodes?.length
      ? consolidationResult.createdEpisodes
      : collectCoveringEpisodes(space, session.id, startSeq, endSeq)

    const lines = [
      `## Archived Conversation Pointer (${space.config.name} | seq ${startSeq}..${endSeq})`,
      'This earlier conversation span has been consolidated and persisted into your long-term Markdown + SQLite memory bank. The verbatim raw transcript remains preserved in the session log.',
      '',
    ]
    if (episodes.length > 0) {
      lines.push('### Archived Episodes')
      for (const ep of episodes.slice(0, 8)) {
        lines.push(`- \`${ep.id}\` **${ep.title}**: ${ep.summary}`)
      }
      lines.push('')
    }
    if (consolidationResult?.knowledgeActions?.length) {
      const saved = consolidationResult.knowledgeActions.filter(a => a.action !== 'NOOP' && a.action !== 'SKIPPED_PINNED')
      if (saved.length > 0) {
        lines.push(`### Updated Long-Term Knowledge (${saved.length} items)`)
        for (const a of saved.slice(0, 8)) {
          lines.push(`- [${a.action}] ${a.id ? `\`${a.id}\` ` : ''}${a.title}`)
        }
        lines.push('')
      }
    }
    lines.push('Use `memory_search`, `memory_read`, or `memory_trace_source` whenever you need exact quotes or deeper background from archived spans.')

    const pointerText = lines.join('\n').trim()
    space.logActivity('compact', `Folded surface seq ${startSeq}..${endSeq} into archive pointer (${episodes.length} episode ref(s))`, {
      startSeq,
      endSeq,
      episodes: episodes.map(e => e.id),
    })
    return {
      summary: [{ type: 'text', text: pointerText }],
      provider,
      model,
    }
  }
}

function buildReplayInput(session, shadowedSeqs) {
  const header = session.requestHeader?.()
  const head = session.surface.nodes[0] !== undefined ? session.eventAt(session.surface.nodes[0]) : undefined
  const sysMsg = head?.type === 'system/message' ? session.deriveEventMessage(head) : null
  const regionMessages = shadowedSeqs
    .map(seq => session.deriveEventMessage(session.eventAt(seq)))
    .filter(m => m !== null && m !== undefined)
  return {
    ...(header?.tools ? { tools: header.tools } : {}),
    messages: sysMsg ? [sysMsg, ...regionMessages] : regionMessages,
  }
}

function collectCoveringEpisodes(space, sessionId, startSeq, endSeq) {
  const allEps = space.index.listMemories({ kinds: ['episode'], statuses: ['active'], limit: 50 })
  const matching = allEps.filter(ep =>
    ep.source_refs.some(r => r.session_id === sessionId && r.seq_end >= startSeq && r.seq_start <= endSeq),
  )
  const chosen = matching.length > 0 ? matching : allEps.slice(0, 5)
  return chosen.map(e => ({ id: e.id, title: e.title, summary: e.summary }))
}

export default SelfServeCompactionEngine
