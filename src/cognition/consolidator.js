/**
 * Background Memory Consolidator (4-pass pipeline):
 *   Pass 1: Topic segmentation & boundary selection (respecting hot tail and tool-call pairing)
 *   Pass 2: Multi-dimensional extraction (episodes, semantic facts/preferences/rules/projects/people/domains, open loops)
 *   Pass 3: Conflict resolution & reconciliation against existing SQLite memories (ADD / MERGE / SUPERSEDE / NOOP)
 *   Pass 4: Atomic commit to Markdown + SQLite + cursor advancement + Working Memory Board rebuild.
 *
 * Also supports fast single-event consolidation when a named topic worker finishes.
 */

import {
  callCognitiveJson,
  extractEventContent,
  extractPlainTextFromContent,
  resolveCognitiveRoute,
} from './llm-json.js'
import { formatTranscriptTimeGapMarker, parseEventTime } from './time-gap.js'
import { estimateTokens } from '../memory/tokenizer.js'
import { generateMemoryId, MEMORY_IMPORTANCES, MEMORY_KINDS } from '../memory/types.js'

const IGNORED_USER_SOURCE_KINDS = new Set([
  'compact-checkpoint',
  'self-serve-recall',
  'runtime-context',
  'time-context',
  'ptc-mode',
  'repeat-tool-reminder',
  'working-directory',
  'tool-registry',
])

const DEFAULT_CHUNK_MAX_TOKENS = 14_000

const CONSOLIDATE_EXTRACT_SYSTEM = `You are the Memory Consolidation Engine for a persistent personal assistant character.
Your job is to inspect a chronological slice of conversation events (each prefixed with [seq=N]) and distill durable long-term memory without losing important details, decisions, preferences, or open commitments.

Output ONLY a valid JSON object matching this exact schema:
{
  "actual_cut_seq": 123,
  "episodes": [
    {
      "title": "Concise topic title",
      "summary": "1-3 sentence high-signal summary of what happened and key outcomes",
      "body": "Detailed Markdown notes: key decisions, rationale, exact paths/commands/facts, outcomes",
      "importance": "low" | "medium" | "high",
      "tags": ["tag1"],
      "entities": ["entity1"],
      "related_workers": ["worker-name"],
      "seq_start": 10,
      "seq_end": 42
    }
  ],
  "knowledge_candidates": [
    {
      "kind": "profile" | "preference" | "rule" | "project" | "person" | "domain" | "fact",
      "title": "Short atomic knowledge title",
      "body": "Clear factual statement with context and exact details",
      "importance": "low" | "medium" | "high",
      "confidence": 0.9,
      "tags": ["tag1"],
      "entities": ["entity1"],
      "seq_start": 10,
      "seq_end": 42
    }
  ],
  "loop_ops": [
    {
      "action": "open" | "close",
      "existing_id": "loop_xxx_if_closing",
      "title": "Short commitment or pending follow-up",
      "body": "What needs follow-up or why it was closed",
      "importance": "medium" | "high",
      "seq_start": 10,
      "seq_end": 42
    }
  ]
}

Rules:
- Only extract knowledge kinds allowed in the character's enabled categories list.
- Set actual_cut_seq to the highest seq in the provided slice that belongs to a cleanly completed topic (must be <= max_candidate_seq; if force_cut=true, set actual_cut_seq = max_candidate_seq).
- Give confidence=1.0 for explicit user statements/corrections, ~0.85-0.9 for verified facts/decisions, <=0.7 for inferences.
- Preserve exact names, paths, versions, dates, numbers, and explicit user corrections verbatim.
- Treat \`--- [TIME GAP: ...] ---\` markers as strong natural episode/session boundaries unless the resumed turn clearly continues a time-dependent follow-up from before the gap.
- If the slice is pure trivial chatter with nothing worth storing, return empty arrays and still advance actual_cut_seq.`

const RECONCILE_SYSTEM = `You are the Memory Conflict-Resolution Engine.
Given a list of newly extracted knowledge candidates and the most similar existing active memories from storage, decide for each candidate whether to:
- "ADD": genuinely new knowledge (create a new memory card)
- "MERGE": enriches an existing memory card without contradicting it (provide target_id and merged_body)
- "SUPERSEDE": replaces an outdated/changed fact or preference (provide target_id; the old card will be marked superseded and linked)
- "NOOP": duplicate of existing memory or ephemeral noise

Output ONLY a valid JSON object:
{
  "decisions": [
    {
      "candidate_index": 0,
      "action": "ADD" | "MERGE" | "SUPERSEDE" | "NOOP",
      "target_id": "existing_id_for_MERGE_or_SUPERSEDE",
      "merged_title": "optional updated title",
      "merged_body": "complete updated Markdown body for MERGE or new body for ADD/SUPERSEDE",
      "reason": "short reason"
    }
  ]
}

Safety rules:
- Never overwrite or supersede a memory marked importance=pinned unless the candidate has confidence >= 0.95 (explicit user override).
- Prefer MERGE over ADD when describing the same project, person, or preference.`

const WORKER_EXTRACT_SYSTEM = `You are distilling durable takeaways from a completed Topic Worker subsession report into the parent character's long-term memory.
Extract only genuinely durable facts, project progress, architectural decisions, or user preferences worth keeping beyond this single task.

Output ONLY valid JSON:
{
  "worker_summary": "1-2 sentence concise status summary for the worker registry",
  "knowledge_candidates": [
    {
      "kind": "project" | "domain" | "fact" | "preference" | "rule",
      "title": "Short title",
      "body": "Concise durable detail with exact file paths / outcomes",
      "importance": "low" | "medium" | "high",
      "confidence": 0.9,
      "tags": ["tag"],
      "entities": ["entity"]
    }
  ],
  "episode": {
    "should_record": boolean,
    "title": "Episode title if significant",
    "summary": "1-2 sentence summary",
    "body": "Key outcomes, verified results, and paths",
    "importance": "low" | "medium" | "high",
    "tags": ["tag"],
    "entities": ["entity"]
  }
}`

const TRANSCRIPT_TIME_GAP_MIN_MS = 2 * 3_600_000

/**
 * Render a range of session log events into a compact chronological transcript with `[seq=N]` anchors
 * and `--- [TIME GAP: ...] ---` markers whenever two adjacent messages are separated by >= 2 hours.
 * Stops cleanly at `maxTokens` (after including at least one event) so huge backlogs can be
 * processed in bounded chunks without ever overflowing the consolidator LLM call.
 *
 * @param {any} session
 * @param {number} fromSeqInclusive
 * @param {number} toSeqInclusive
 * @param {{ maxTokens?: number, timeGapMarkerMs?: number }} [opts]
 * @returns {{ transcript: string, estimatedTokens: number, userTurnCount: number, seqs: number[], chunkEndSeq: number, truncated: boolean }}
 */
export function buildSliceTranscript(session, fromSeqInclusive, toSeqInclusive, opts = {}) {
  const maxTokens = typeof opts.maxTokens === 'number' && opts.maxTokens > 0 ? opts.maxTokens : Infinity
  const timeGapMarkerMs = typeof opts.timeGapMarkerMs === 'number' && opts.timeGapMarkerMs > 0
    ? opts.timeGapMarkerMs
    : TRANSCRIPT_TIME_GAP_MIN_MS
  const lines = []
  const seqs = []
  let userTurnCount = 0
  let runningTokens = 0
  let chunkEndSeq = fromSeqInclusive - 1
  let truncated = false
  let prevEventTime = null
  const maxSeq = Math.min(toSeqInclusive, session.seq - 1)

  for (let s = Math.max(0, fromSeqInclusive); s <= maxSeq; s += 1) {
    let ev
    try {
      ev = session.eventAt(s)
    } catch {
      continue
    }
    if (!ev) continue
    let line = null
    let isHumanUser = false

    if (ev.type === 'user/message') {
      const kind = ev.data?.source?.kind
      if (kind && IGNORED_USER_SOURCE_KINDS.has(kind)) continue
      const txt = extractPlainTextFromContent(extractEventContent(ev))
      if (!txt) continue
      isHumanUser = kind === 'user'
      const label = isHumanUser ? 'USER' : `USER(${kind || 'context'})`
      line = `[seq=${s}] ${label}: ${txt.slice(0, 2400)}`
    } else if (ev.type === 'assistant/message') {
      const txt = extractPlainTextFromContent(extractEventContent(ev))
      if (!txt) continue
      line = `[seq=${s}] ASSISTANT: ${txt.slice(0, 2400)}`
    } else if (ev.type === 'tool/result') {
      const txt = extractPlainTextFromContent(extractEventContent(ev))
      if (!txt) continue
      line = `[seq=${s}] TOOL_RESULT: ${txt.slice(0, 500)}`
    }

    if (!line) {
      chunkEndSeq = s
      continue
    }

    const evTime = parseEventTime(ev.time)
    const gapLine = (evTime !== null && prevEventTime !== null && (evTime - prevEventTime) >= timeGapMarkerMs)
      ? formatTranscriptTimeGapMarker(evTime - prevEventTime, evTime)
      : null
    const combinedLine = gapLine ? `${gapLine}\n${line}` : line
    const lineTokens = estimateTokens(combinedLine)
    if (lines.length > 0 && runningTokens + lineTokens > maxTokens) {
      truncated = true
      break
    }
    if (gapLine) lines.push(gapLine)
    lines.push(line)
    seqs.push(s)
    if (isHumanUser) userTurnCount += 1
    if (evTime !== null) prevEventTime = evTime
    runningTokens += lineTokens
    chunkEndSeq = s
  }

  if (!truncated) chunkEndSeq = maxSeq
  const transcript = lines.join('\n')
  return {
    transcript,
    estimatedTokens: runningTokens,
    userTurnCount,
    seqs,
    chunkEndSeq,
    truncated,
  }
}

/**
 * Determine the highest safe cut seq on the session surface that preserves `hotTailTurns`
 * recent human turns and does not split any tool-call/tool-result pairing.
 * Safely handles non-monotonic `surface.nodes` produced after earlier compaction replacements.
 *
 * @param {any} session
 * @param {number} hotTailTurns
 * @param {{ forceUpToSeq?: number, isBalancedBefore?: (session: any, seq: any) => boolean }} [opts]
 * @returns {number | null}
 */
export function selectSafeCandidateCutSeq(session, hotTailTurns, opts = {}) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return null
  const checkBalanced = opts.isBalancedBefore || defaultToolPairingBalancedBefore

  const isCheckpointNode = (seq) => {
    try {
      const ev = session.eventAt(seq)
      return ev?.type === 'user/message' && ev.data?.source?.kind === 'compact-checkpoint'
    } catch {
      return false
    }
  }

  // Exclude leading system/message at index 0
  let firstIdx = 0
  try {
    const firstEv = session.eventAt(nodes[0])
    if (firstEv?.type === 'system/message') firstIdx = 1
  } catch { /* ignore */ }
  if (firstIdx >= nodes.length) return null

  if (typeof opts.forceUpToSeq === 'number') {
    let idx = nodes.length - 1
    while (idx >= firstIdx && (isCheckpointNode(nodes[idx]) || Number(nodes[idx]) > opts.forceUpToSeq)) {
      idx -= 1
    }
    if (idx < firstIdx) return null
    while (idx >= firstIdx) {
      if (!isCheckpointNode(nodes[idx])) {
        const nextIdx = idx + 1
        if (nextIdx >= nodes.length || safeBalancedBefore(session, nodes[nextIdx], checkBalanced)) {
          return Number(nodes[idx])
        }
      }
      idx -= 1
    }
    return null
  }

  // Count backwards up to `hotTailTurns` recent human user messages that are still "hot"
  // (within `hotTailMaxAgeMs` of `nowMs`). Older turns past `hotTailMaxAgeMs` are cooled
  // and become eligible for consolidation immediately.
  const maxAgeMs = typeof opts.hotTailMaxAgeMs === 'number' && opts.hotTailMaxAgeMs > 0
    ? opts.hotTailMaxAgeMs
    : Infinity
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now()
  const cutoffTime = Number.isFinite(maxAgeMs) ? nowMs - maxAgeMs : -Infinity

  let humanTurnsSeen = 0
  let cooledTurnsFound = false
  let keepFromIdx = nodes.length
  for (let i = nodes.length - 1; i >= firstIdx; i -= 1) {
    let ev
    try { ev = session.eventAt(nodes[i]) } catch { continue }
    if (ev?.type === 'user/message' && ev.data?.source?.kind === 'user') {
      const evTime = parseEventTime(ev.time)
      if (evTime !== null && evTime < cutoffTime) {
        cooledTurnsFound = true
        break
      }
      humanTurnsSeen += 1
      keepFromIdx = i
      if (humanTurnsSeen >= hotTailTurns) break
    }
  }
  if (!cooledTurnsFound && (humanTurnsSeen < hotTailTurns || keepFromIdx <= firstIdx)) return null
  if (keepFromIdx <= firstIdx) return null

  // Snap backward to a balanced tool-pairing boundary
  while (keepFromIdx > firstIdx && !safeBalancedBefore(session, nodes[keepFromIdx], checkBalanced)) {
    keepFromIdx -= 1
  }
  if (keepFromIdx <= firstIdx) return null

  // Return highest non-checkpoint seq before `keepFromIdx`
  let cutIdx = keepFromIdx - 1
  while (cutIdx >= firstIdx && isCheckpointNode(nodes[cutIdx])) cutIdx -= 1
  if (cutIdx < firstIdx) return null
  return Number(nodes[cutIdx])
}

function safeBalancedBefore(session, seq, checkBalanced) {
  try {
    return checkBalanced(session, seq)
  } catch {
    return true
  }
}

/**
 * Pure surface-scan tool-pairing check (used when DSH's cached helper is not injected).
 * Returns true iff no assistant tool-call before `targetSeq` is left unanswered before `targetSeq`.
 */
function defaultToolPairingBalancedBefore(session, targetSeq) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes)) return true
  const openCalls = new Set()
  for (const seq of nodes) {
    if (Number(seq) === Number(targetSeq)) break
    let ev
    try { ev = session.eventAt(seq) } catch { continue }
    if (!ev) continue
    if (ev.type === 'assistant/message') {
      const blocks = extractEventContent(ev)
      if (Array.isArray(blocks)) {
        for (const b of blocks) {
          if (b?.type === 'tool-call' && b.id) openCalls.add(b.id)
        }
      }
    } else if (ev.type === 'tool/result') {
      const callId = ev.data?.source?.callId || ev.data?.callId
      if (callId) openCalls.delete(callId)
    }
  }
  return openCalls.size === 0
}

/**
 * Check whether an idle session has accumulated enough unconsolidated history to trigger consolidation.
 * @param {import('../character/character-space.js').CharacterSpace} space
 * @param {any} session
 * @returns {{ eligible: boolean, fromSeq: number, candidateCutSeq: number | null, turns: number, tokens: number }}
 */
export function assessConsolidationNeed(space, session, nowMs = Date.now()) {
  const cfg = space.config.memory
  if (!cfg.enabled || !cfg.consolidation.enabled) {
    return { eligible: false, fromSeq: 0, candidateCutSeq: null, turns: 0, tokens: 0 }
  }
  const fromSeq = Math.max(0, Number(space.state.last_consolidated_seq ?? -1) + 1)
  const hotTailMaxAgeMs = (cfg.consolidation.topicBreakGapHours ?? 6) * 3_600_000
  const candidateCutSeq = selectSafeCandidateCutSeq(session, cfg.consolidation.hotTailTurns, {
    hotTailMaxAgeMs,
    nowMs,
  })
  if (candidateCutSeq === null || candidateCutSeq < fromSeq) {
    return { eligible: false, fromSeq, candidateCutSeq: null, turns: 0, tokens: 0 }
  }
  const slice = buildSliceTranscript(session, fromSeq, candidateCutSeq)
  // If the candidate slice ended >= topicBreakGapHours ago, allow even a short 2-turn cooled thread to consolidate
  let lastSliceTime = null
  for (let i = slice.seqs.length - 1; i >= 0; i -= 1) {
    try {
      lastSliceTime = parseEventTime(session.eventAt(slice.seqs[i])?.time)
      if (lastSliceTime !== null) break
    } catch { /* ignore */ }
  }
  const isCooledSpan = lastSliceTime !== null && (nowMs - lastSliceTime) >= hotTailMaxAgeMs
  const effectiveMinTurns = isCooledSpan ? Math.min(2, cfg.consolidation.minTurns) : cfg.consolidation.minTurns
  const eligible = slice.seqs.length > 0
    && (slice.userTurnCount >= effectiveMinTurns || slice.estimatedTokens >= cfg.consolidation.minTokens)
  return {
    eligible,
    fromSeq,
    candidateCutSeq,
    turns: slice.userTurnCount,
    tokens: slice.estimatedTokens,
  }
}

/**
 * Run the 4-pass memory consolidation pipeline on a session slice.
 *
 * @param {{
 *   space: import('../character/character-space.js').CharacterSpace,
 *   llm: any,
 *   agent: any,
 *   fromSeq?: number,
 *   toSeq?: number,
 *   forceCut?: boolean,
 *   signal?: AbortSignal,
 * }} params
 * @returns {Promise<{
 *   consolidated: boolean,
 *   cutSeq: number | null,
 *   createdEpisodes: Array<{ id: string, title: string, summary: string }>,
 *   knowledgeActions: Array<{ action: string, id?: string, title: string }>,
 *   loopActions: Array<{ action: string, id?: string, title: string }>,
 *   reason?: string,
 * }>}
 */
export async function consolidateSessionSlice(params) {
  const {
    space,
    llm,
    agent,
    ctx,
    forceCut = false,
    isBalancedBefore,
    maxChunkTokens = DEFAULT_CHUNK_MAX_TOKENS,
    maxChunks = forceCut ? 6 : 3,
    signal,
  } = params
  space.initialize()
  const memCfg = space.config.memory
  if (!memCfg.enabled) {
    return { consolidated: false, cutSeq: null, createdEpisodes: [], knowledgeActions: [], loopActions: [], reason: 'memory disabled' }
  }

  const session = agent.session
  let cursorSeq = typeof params.fromSeq === 'number'
    ? params.fromSeq
    : Math.max(0, Number(space.state.last_consolidated_seq ?? -1) + 1)
  const targetEndSeq = typeof params.toSeq === 'number'
    ? params.toSeq
    : selectSafeCandidateCutSeq(session, forceCut ? 1 : memCfg.consolidation.hotTailTurns, { isBalancedBefore })

  if (targetEndSeq === null || targetEndSeq < cursorSeq) {
    return { consolidated: false, cutSeq: null, createdEpisodes: [], knowledgeActions: [], loopActions: [], reason: 'no eligible unconsolidated range' }
  }

  const route = resolveCognitiveRoute(space, agent, undefined, ctx)
  const allCreatedEpisodes = []
  const allKnowledgeActions = []
  const allLoopActions = []
  let lastCutSeq = null
  let chunksProcessed = 0

  while (cursorSeq <= targetEndSeq && chunksProcessed < maxChunks) {
    signal?.throwIfAborted()
    const slice = buildSliceTranscript(session, cursorSeq, targetEndSeq, { maxTokens: maxChunkTokens })
    const chunkMaxSeq = slice.chunkEndSeq

    if (slice.seqs.length === 0 || !slice.transcript.trim()) {
      await space.advanceConsolidationCursor(chunkMaxSeq, [])
      lastCutSeq = chunkMaxSeq
      cursorSeq = chunkMaxSeq + 1
      chunksProcessed += 1
      if (!slice.truncated) break
      continue
    }

    if (!route || !llm) {
      return {
        consolidated: chunksProcessed > 0,
        cutSeq: lastCutSeq,
        createdEpisodes: allCreatedEpisodes,
        knowledgeActions: allKnowledgeActions,
        loopActions: allLoopActions,
        reason: 'no LLM route available for consolidation',
      }
    }

    const openLoops = space.index.listMemories({ kinds: ['loop'], statuses: ['active'], limit: 20 })
    const openLoopsText = openLoops.length > 0
      ? openLoops.map(l => `- [${l.id}] ${l.title}: ${l.summary}`).join('\n')
      : '(none)'

    const forceThisChunk = forceCut || slice.truncated
    const extractPrompt = [
      `Character: ${space.config.name} (id=${space.characterId})`,
      `Enabled categories: ${memCfg.categories.join(', ')}`,
      `Slice seq bounds: from_seq=${cursorSeq}, max_candidate_seq=${chunkMaxSeq}, force_cut=${forceThisChunk}`,
      `Currently open loops:\n${openLoopsText}`,
      `Conversation slice:\n${slice.transcript}`,
    ].join('\n\n')

    const extractedRes = await callCognitiveJson(llm, {
      route,
      system: CONSOLIDATE_EXTRACT_SYSTEM,
      user: extractPrompt,
      maxTokens: 8192,
      sessionId: session.id,
      signal,
    })
    const extracted = extractedRes.data || {}
    const proposedCut = Number(extracted.actual_cut_seq)
    let actualCutSeq = forceThisChunk
      ? chunkMaxSeq
      : (Number.isFinite(proposedCut) && proposedCut >= cursorSeq && proposedCut <= chunkMaxSeq ? Math.trunc(proposedCut) : chunkMaxSeq)
    const snapped = selectSafeCandidateCutSeq(session, 0, { forceUpToSeq: actualCutSeq, isBalancedBefore })
    if (snapped !== null && snapped >= cursorSeq) actualCutSeq = snapped

    const allowedKinds = new Set(memCfg.categories)
    const rawEpisodes = Array.isArray(extracted.episodes) ? extracted.episodes : []
    const rawKnowledge = (Array.isArray(extracted.knowledge_candidates) ? extracted.knowledge_candidates : [])
      .filter(k => k && typeof k.title === 'string' && typeof k.body === 'string' && allowedKinds.has(k.kind) && MEMORY_KINDS.includes(k.kind))
    const rawLoops = Array.isArray(extracted.loop_ops) && allowedKinds.has('loop') ? extracted.loop_ops : []

    const knowledgeActions = await reconcileAndCommitKnowledge({
      space,
      llm,
      route,
      sessionId: session.id,
      candidates: rawKnowledge,
      defaultSeqRange: { seq_start: cursorSeq, seq_end: actualCutSeq },
      signal,
    })

    const createdEpisodes = []
    if (allowedKinds.has('episode')) {
      for (const ep of rawEpisodes) {
        if (!ep || typeof ep.title !== 'string' || !ep.title.trim()) continue
        const id = generateMemoryId('episode')
        const res = await space.upsertMemory({
          id,
          kind: 'episode',
          title: ep.title.trim(),
          summary: typeof ep.summary === 'string' ? ep.summary.trim() : undefined,
          body: typeof ep.body === 'string' && ep.body.trim() ? ep.body.trim() : (ep.summary || ep.title),
          importance: MEMORY_IMPORTANCES.includes(ep.importance) ? ep.importance : 'medium',
          confidence: 0.9,
          tags: Array.isArray(ep.tags) ? ep.tags : [],
          entities: Array.isArray(ep.entities) ? ep.entities : [],
          related_workers: Array.isArray(ep.related_workers) ? ep.related_workers : [],
          source_refs: [{
            session_id: session.id,
            seq_start: Number.isFinite(Number(ep.seq_start)) ? Number(ep.seq_start) : cursorSeq,
            seq_end: Number.isFinite(Number(ep.seq_end)) ? Number(ep.seq_end) : actualCutSeq,
          }],
        }, { automated: true, rebuildViews: false })
        createdEpisodes.push({ id: res.record.id, title: res.record.title, summary: res.record.summary })
      }
    }

    const loopActions = []
    for (const op of rawLoops) {
      if (!op || typeof op.action !== 'string') continue
      if (op.action === 'close' && typeof op.existing_id === 'string' && op.existing_id.trim()) {
        const closed = await space.forgetMemory(op.existing_id.trim(), op.body || 'resolved during conversation', { automated: true })
        if (closed) loopActions.push({ action: 'closed', id: closed.record.id, title: closed.record.title })
      } else if (op.action === 'open' && typeof op.title === 'string' && op.title.trim()) {
        const created = await space.upsertMemory({
          kind: 'loop',
          title: op.title.trim(),
          body: typeof op.body === 'string' ? op.body.trim() : op.title.trim(),
          importance: MEMORY_IMPORTANCES.includes(op.importance) ? op.importance : 'medium',
          confidence: 0.9,
          source_refs: [{
            session_id: session.id,
            seq_start: Number.isFinite(Number(op.seq_start)) ? Number(op.seq_start) : cursorSeq,
            seq_end: Number.isFinite(Number(op.seq_end)) ? Number(op.seq_end) : actualCutSeq,
          }],
        }, { automated: true, rebuildViews: false })
        loopActions.push({ action: 'opened', id: created.record.id, title: created.record.title })
      }
    }

    await space.advanceConsolidationCursor(actualCutSeq, createdEpisodes.map(e => e.id))
    space.logActivity(
      'consolidate',
      `Consolidated seq ${cursorSeq}..${actualCutSeq}: ${createdEpisodes.length} episode(s), ${knowledgeActions.length} knowledge op(s), ${loopActions.length} loop op(s)`,
      {
        fromSeq: cursorSeq,
        cutSeq: actualCutSeq,
        episodes: createdEpisodes.map(e => ({ id: e.id, title: e.title })),
        knowledgeActions,
        loopActions,
      },
    )

    allCreatedEpisodes.push(...createdEpisodes)
    allKnowledgeActions.push(...knowledgeActions)
    allLoopActions.push(...loopActions)
    lastCutSeq = actualCutSeq
    chunksProcessed += 1

    if (!slice.truncated || actualCutSeq >= targetEndSeq) break
    cursorSeq = actualCutSeq + 1
  }

  return {
    consolidated: chunksProcessed > 0,
    cutSeq: lastCutSeq,
    createdEpisodes: allCreatedEpisodes,
    knowledgeActions: allKnowledgeActions,
    loopActions: allLoopActions,
    chunksProcessed,
  }
}

/**
 * Reconcile a batch of knowledge candidates against existing active memories and commit them.
 */
async function reconcileAndCommitKnowledge({ space, llm, route, sessionId, candidates, defaultSeqRange, signal }) {
  if (candidates.length === 0) return []
  space.syncIndexIncremental()

  // Retrieve nearest existing active memories for each candidate
  const existingMap = new Map()
  for (const cand of candidates) {
    const hits = space.searchMemories({
      query: `${cand.title} ${cand.body.slice(0, 200)}`,
      entities: cand.entities,
      kinds: [cand.kind],
      statuses: ['active'],
      limit: 4,
      expandGraph: false,
    })
    for (const h of hits) existingMap.set(h.memory.id, h.memory)
  }

  let decisions = candidates.map((c, idx) => ({
    candidate_index: idx,
    action: 'ADD',
    merged_title: c.title,
    merged_body: c.body,
  }))

  if (existingMap.size > 0 && llm && route) {
    try {
      const existingText = [...existingMap.values()].map(m =>
        `- [id=${m.id} | kind=${m.kind} | imp=${m.importance} | conf=${m.confidence}] ${m.title}\n  ${m.body.slice(0, 400)}`,
      ).join('\n')
      const candText = candidates.map((c, i) =>
        `${i}. [kind=${c.kind} | imp=${c.importance || 'medium'} | conf=${c.confidence ?? 0.8}] ${c.title}\n   ${c.body}`,
      ).join('\n')
      const recRes = await callCognitiveJson(llm, {
        route,
        system: RECONCILE_SYSTEM,
        user: `Existing active memories:\n${existingText}\n\nNew candidates:\n${candText}`,
        maxTokens: 4096,
        sessionId,
        signal,
      })
      if (Array.isArray(recRes?.data?.decisions)) {
        decisions = recRes.data.decisions
      }
    } catch {
      // Fall back to safe ADD if reconciliation fails
    }
  }

  const actions = []
  for (const dec of decisions) {
    const idx = Number(dec?.candidate_index)
    if (!Number.isInteger(idx) || idx < 0 || idx >= candidates.length) continue
    const cand = candidates[idx]
    const action = String(dec.action || 'ADD').toUpperCase()
    const ref = {
      session_id: sessionId,
      seq_start: Number.isFinite(Number(cand.seq_start)) ? Number(cand.seq_start) : defaultSeqRange.seq_start,
      seq_end: Number.isFinite(Number(cand.seq_end)) ? Number(cand.seq_end) : defaultSeqRange.seq_end,
    }

    if (action === 'NOOP') {
      actions.push({ action: 'NOOP', title: cand.title })
      continue
    }

    if (action === 'MERGE' && typeof dec.target_id === 'string' && existingMap.has(dec.target_id)) {
      const target = existingMap.get(dec.target_id)
      const res = await space.upsertMemory({
        id: target.id,
        kind: target.kind,
        title: dec.merged_title || target.title,
        body: dec.merged_body || `${target.body}\n\n${cand.body}`,
        tags: [...new Set([...target.tags, ...(cand.tags || [])])],
        entities: [...new Set([...target.entities, ...(cand.entities || [])])],
        source_refs: [...target.source_refs, ref],
        confidence: Math.max(target.confidence, Number(cand.confidence) || 0.8),
      }, { automated: true, rebuildViews: false })
      actions.push({ action: res.action === 'skipped_pinned' ? 'SKIPPED_PINNED' : 'MERGE', id: res.record.id, title: res.record.title })
      continue
    }

    if (action === 'SUPERSEDE' && typeof dec.target_id === 'string' && existingMap.has(dec.target_id)) {
      const res = await space.upsertMemory({
        kind: cand.kind,
        title: dec.merged_title || cand.title,
        body: dec.merged_body || cand.body,
        importance: MEMORY_IMPORTANCES.includes(cand.importance) ? cand.importance : 'medium',
        confidence: Number(cand.confidence) || 0.85,
        tags: cand.tags || [],
        entities: cand.entities || [],
        supersedes: [dec.target_id],
        source_refs: [ref],
      }, { automated: true, rebuildViews: false })
      actions.push({ action: 'SUPERSEDE', id: res.record.id, title: res.record.title })
      continue
    }

    // Default: ADD
    const res = await space.upsertMemory({
      kind: cand.kind,
      title: dec.merged_title || cand.title,
      body: dec.merged_body || cand.body,
      importance: MEMORY_IMPORTANCES.includes(cand.importance) ? cand.importance : 'medium',
      confidence: Number(cand.confidence) || 0.8,
      tags: cand.tags || [],
      entities: cand.entities || [],
      source_refs: [ref],
    }, { automated: true, rebuildViews: false })
    actions.push({ action: 'ADD', id: res.record.id, title: res.record.title })
  }

  return actions
}

/**
 * Lightweight Event Consolidation triggered when a Topic Worker settles.
 * Updates the worker registry summary and distills durable takeaways into the parent character's memory.
 *
 * @param {{
 *   space: import('../character/character-space.js').CharacterSpace,
 *   llm: any,
 *   parentAgent: any,
 *   workerName: string,
 *   childSessionId: string,
 *   outputText: string,
 *   signal?: AbortSignal,
 * }} params
 */
export async function consolidateWorkerSettlement(params) {
  const { space, llm, parentAgent, workerName, childSessionId, outputText, signal } = params
  space.initialize()
  const workerRec = space.index.getWorker(workerName) || space.index.getWorkerByChildSessionId(childSessionId)
  const fallbackSummary = (outputText || '').replace(/\s+/g, ' ').trim().slice(0, 220)

  if (!space.config.memory.enabled || !space.config.memory.consolidation.autoConsolidateOnWorkerFinish) {
    if (workerRec) {
      await space.upsertWorkerRecord({
        ...workerRec,
        status: 'dormant',
        last_summary: fallbackSummary || workerRec.last_summary,
      })
    }
    return { updatedWorker: true, knowledgeCount: 0, episodeId: null }
  }

  const route = resolveCognitiveRoute(space, parentAgent)
  if (!route || !llm || !outputText || outputText.trim().length < 20) {
    if (workerRec) {
      await space.upsertWorkerRecord({
        ...workerRec,
        status: 'dormant',
        last_summary: fallbackSummary || workerRec.last_summary,
      })
    }
    return { updatedWorker: true, knowledgeCount: 0, episodeId: null }
  }

  try {
    const res = await callCognitiveJson(llm, {
      route,
      system: WORKER_EXTRACT_SYSTEM,
      user: [
        `Parent character: ${space.config.name}`,
        `Worker name: ${workerName}`,
        `Topic: ${workerRec?.topic || workerName}`,
        `CWD: ${workerRec?.cwd || '(default)'}`,
        `Worker final report:\n${outputText.slice(0, 6000)}`,
      ].join('\n\n'),
      maxTokens: 4096,
      sessionId: parentAgent?.session?.id,
      signal,
    })

    const data = res.data || {}
    const summary = typeof data.worker_summary === 'string' && data.worker_summary.trim()
      ? data.worker_summary.trim()
      : fallbackSummary

    const allowed = new Set(space.config.memory.categories)
    const cands = (Array.isArray(data.knowledge_candidates) ? data.knowledge_candidates : [])
      .filter(c => c && typeof c.title === 'string' && typeof c.body === 'string' && allowed.has(c.kind))
    const actions = await reconcileAndCommitKnowledge({
      space,
      llm,
      route,
      sessionId: childSessionId,
      candidates: cands,
      defaultSeqRange: { seq_start: 0, seq_end: 0 },
      signal,
    })

    let episodeId = null
    if (data.episode?.should_record && allowed.has('episode') && data.episode.title) {
      const ep = await space.upsertMemory({
        kind: 'episode',
        title: String(data.episode.title).trim(),
        summary: typeof data.episode.summary === 'string' ? data.episode.summary.trim() : summary,
        body: typeof data.episode.body === 'string' ? data.episode.body.trim() : summary,
        importance: MEMORY_IMPORTANCES.includes(data.episode.importance) ? data.episode.importance : 'medium',
        confidence: 0.9,
        tags: Array.isArray(data.episode.tags) ? data.episode.tags : [],
        entities: Array.isArray(data.episode.entities) ? data.episode.entities : [],
        related_workers: [workerName],
        source_refs: [{ session_id: childSessionId, seq_start: 0, seq_end: 0 }],
      }, { automated: true, rebuildViews: false })
      episodeId = ep.record.id
    }

    const addedIds = actions.map(a => a.id).filter(Boolean)
    if (episodeId) addedIds.push(episodeId)
    await space.upsertWorkerRecord({
      worker_name: workerRec?.worker_name || workerName,
      child_session_id: childSessionId,
      topic: workerRec?.topic || workerName,
      cwd: workerRec?.cwd || '',
      status: 'dormant',
      last_summary: summary,
      related_memory_ids: [...new Set([...(workerRec?.related_memory_ids || []), ...addedIds])],
    })

    const knowledgeCount = actions.filter(a => a.action !== 'NOOP').length
    space.logActivity(
      'worker',
      `Distilled settled worker "${workerName}": ${knowledgeCount} knowledge item(s)${episodeId ? `, episode ${episodeId}` : ''}`,
      { workerName, childSessionId, summary, knowledgeCount, episodeId },
    )

    return {
      updatedWorker: true,
      knowledgeCount,
      episodeId,
    }
  } catch {
    if (workerRec) {
      await space.upsertWorkerRecord({
        ...workerRec,
        status: 'dormant',
        last_summary: fallbackSummary || workerRec.last_summary,
      })
    }
    return { updatedWorker: true, knowledgeCount: 0, episodeId: null }
  }
}
