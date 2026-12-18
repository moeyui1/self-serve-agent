/**
 * SelfServeCompactionEngine:
 * Subclasses `@deepseek-ai/dsh-compaction-basic`'s `BasicCompactionEngine` so
 * we inherit 100% of DSH's battle-tested lock-bracket transaction protocol
 * (`compaction/start` -> `compaction/summary` -> `user/message replace` -> `compaction/end`),
 * model-switch checks, tool-result pruning, overflow recovery, and `/compact` integration,
 * while overriding `summarize()` to:
 *   1. Accurately compute chronological log seq bounds even on non-monotonic surfaces
 *      (after prior compaction replacements inserted high-seq checkpoints at index 1);
 *   2. Consolidate the shadowed span into the Character's Markdown+SQLite memory in bounded chunks;
 *   3. Emit a crisp, zero-drift "Archived Memory Pointer" checkpoint instead of lossy snowballing prose.
 */

import { importDshPackage } from '../dsh-runtime.js'
import { consolidateSessionSlice } from './consolidator.js'
import { resolveCognitiveRoute } from './llm-json.js'

const { toolPairingBalancedBefore } = await importDshPackage('@deepseek-ai/dsh-compaction')
const { BasicCompactionEngine } = await importDshPackage('@deepseek-ai/dsh-compaction-basic')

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

function collectCoveringEpisodes(space, sessionId, startSeq, endSeq) {
  const allEps = space.index.listMemories({ kinds: ['episode'], statuses: ['active'], limit: 50 })
  const matching = allEps.filter(ep =>
    ep.source_refs.some(r => r.session_id === sessionId && r.seq_end >= startSeq && r.seq_start <= endSeq),
  )
  const chosen = matching.length > 0 ? matching : allEps.slice(0, 5)
  return chosen.map(e => ({ id: e.id, title: e.title, summary: e.summary }))
}

export default SelfServeCompactionEngine
