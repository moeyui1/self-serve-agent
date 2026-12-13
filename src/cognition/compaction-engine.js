/**
 * SelfServeCompactionEngine:
 * Subclasses `@deepseek-ai/dsh-compaction-basic`'s `BasicCompactionEngine` so
 * we inherit 100% of DSH's battle-tested lock-bracket transaction protocol
 * (`compaction/start` -> `compaction/summary` -> `user/message replace` -> `compaction/end`),
 * model-switch checks, tool-result pruning, overflow recovery, and `/compact` integration,
 * while overriding `summarize()` to:
 *   1. First consolidate the selected history span into the Character's Markdown+SQLite memory;
 *   2. Emit a crisp, zero-drift "Archived Memory Pointer" checkpoint instead of lossy snowballing prose.
 */

import { importDshPackage } from '../dsh-runtime.js'
import { consolidateSessionSlice } from './consolidator.js'
import { resolveCognitiveRoute } from './llm-json.js'

const { toolPairingBalancedBefore } = await importDshPackage('@deepseek-ai/dsh-compaction')
const { BasicCompactionEngine } = await importDshPackage('@deepseek-ai/dsh-compaction-basic')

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
    // Use softer default threshold (0.55) and 20% tail retention matching our design;
    // per-character overrides still apply dynamically inside compactIfNeeded/summarize.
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

    // Determine exact seq bounds from the session's current surface nodes corresponding to input
    const nodes = session.surface?.nodes || []
    let startSeq = 0
    let endSeq = Math.max(0, session.seq - 1)
    if (nodes.length > 0) {
      const firstEv = session.eventAt(nodes[0])
      const firstIdx = firstEv?.type === 'system/message' ? 1 : 0
      const spanLen = Math.max(0, input.messages.length - (firstIdx === 1 && input.messages[0]?.role === 'system' ? 1 : 0))
      if (spanLen > 0 && firstIdx < nodes.length) {
        startSeq = Number(nodes[firstIdx])
        endSeq = Number(nodes[Math.min(nodes.length - 1, firstIdx + spanLen - 1)])
      }
    }

    const route = resolveCognitiveRoute(space, agent)
    const provider = route?.provider || session.requestHeader()?.config?.provider || agent.options?.provider || 'self-serve'
    const model = route?.model || session.requestHeader()?.config?.model || agent.options?.model || 'memory-archive'

    // 1. Ensure the shadowed range is durably consolidated into Markdown+SQLite memory
    let consolidationResult = null
    const alreadyConsolidatedThrough = Number(space.state.last_consolidated_seq ?? -1)
    if (endSeq > alreadyConsolidatedThrough) {
      try {
        consolidationResult = await consolidateSessionSlice({
          space,
          llm: this.ctx.llm,
          agent,
          fromSeq: Math.max(startSeq, alreadyConsolidatedThrough + 1),
          toSeq: endSeq,
          forceCut: true,
          isBalancedBefore: toolPairingBalancedBefore,
          signal,
        })
      } catch (err) {
        this.ctx.logger?.warn?.(`[self-serve:${session.id}] consolidation during compaction failed, falling back to basic summarizer: ${err instanceof Error ? err.message : String(err)}`)
        return super.summarize(input, agent, signal)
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
