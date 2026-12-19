/**
 * Two-stage Associative Recall Engine (runs in `agent/pre-step` on human turns
 * and worker completion notices).
 *
 * Stage 0: Fast trivial-acknowledgement guard & deduplication set (L1 working-memory IDs + recent-turn cooldown)
 * Stage 1: LLM Query Expansion (intent -> multi-language search queries, entities, kinds)
 * Stage 2: Fast local multi-path retrieval (SQLite FTS5 + 1-hop graph + worker table + optional raw session fallback)
 * Stage 3: LLM Relevance Rerank & Denoising (pick 0..N genuinely helpful memories)
 * Stage 4: Format concise `<recalled-memories>` context block and update recall statistics.
 */

import { callCognitiveJson, extractPlainTextFromContent, resolveCognitiveRoute } from './llm-json.js'
import { formatDurationHuman, isLongTimeGap } from './time-gap.js'

const QUERY_EXPANSION_SYSTEM = `You are the associative memory cue generator for a persistent personal assistant character.
Given the user's latest message and recent context, decide whether retrieving long-term memory could help give a more personalized, accurate, or continuous response.

Output ONLY a valid JSON object with this exact shape:
{
  "need_recall": boolean,
  "queries": ["short keyword phrase 1", "keyword phrase 2"],
  "entities": ["proper noun or project/person name"],
  "kinds": ["episode", "project", "person", "domain", "fact", "preference", "rule", "loop", "profile"],
  "include_historical": boolean,
  "check_raw_session_logs": boolean
}

Guidelines:
- Set need_recall=false for trivial acknowledgements ("ok", "thanks", "继续", "好", "要的", "明白") or purely self-contained messages with no topical reference to past memories.
- If the previous conversation turn happened after a long time gap (e.g. >= 6 hours), judge from the user's new message: if it looks like a brand-new topic, ignore the stale previous turn completely; if it looks like a time-dependent follow-up ("how did it go?", "check results after waiting"), DO leverage the previous turn + elapsed time to form recall queries.
- Provide 1-4 concise search queries (include both Chinese and English equivalents when applicable).
- Leave kinds empty [] to search all categories unless the query clearly targets specific ones.
- Set include_historical=true only if the user asks how something changed over time or what it used to be.
- Set check_raw_session_logs=true only if the user asks for an exact verbatim quote, specific command, or exact prior wording.`

const RERANK_SYSTEM = `You are the relevance filter for a persistent personal assistant character's associative memory.
Given the user's latest message and candidate memories retrieved from storage, select ONLY the items that are genuinely useful for answering this message. Drop coincidental lexical matches, unrelated cross-character items, or redundant noise.

Output ONLY a valid JSON object:
{
  "selected": [
    { "id": "memory_id", "character_id": "owner_id", "why": "1 concise phrase explaining relevance" }
  ],
  "selected_workers": [
    { "worker_name": "name", "why": "1 concise phrase explaining why this dormant/active worker may be relevant" }
  ]
}`

const TRIVIAL_ACK_RE = /^(?:ok|okay|k|yes|yep|yeah|no|nope|thx|thanks|thank you|got it|sure|sounds good|go ahead|continue|proceed|nice|cool|great|好|好的|好呀|好滴|行|行吧|可以|要的|要|嗯|嗯嗯|是的|对|对的|没问题|继续|收到|明白|明白了|知道了|谢谢|感谢|厉害|不错|赞|牛|可以的|开始吧|做吧|改吧|推吧)[\s!！。.,，~～?？]*$/i

/**
 * Detect ultra-short conversational acknowledgements that should never trigger memory recall.
 * @param {string} text
 * @returns {boolean}
 */
export function isTrivialAcknowledgement(text) {
  const trimmed = String(text || '').trim()
  if (trimmed.length < 2) return true
  if (trimmed.length <= 16 && TRIVIAL_ACK_RE.test(trimmed)) return true
  return false
}

const L1_STANDING_KINDS = new Set(['rule', 'profile', 'loop'])

/**
 * Extract standing memory IDs (`rule`, `profile`, `loop`) already rendered verbatim in L1
 * `working-memory.md` so they are never redundantly re-injected inside `<recalled-memories>`.
 * (Episodes, projects, preferences, and facts still use the 3-turn rolling cooldown.)
 * @param {import('../character/character-space.js').CharacterSpace} space
 * @returns {Set<string>}
 */
export function extractWorkingMemoryIds(space) {
  const ids = new Set()
  const wm = space?.store?.readTextFile?.('working-memory.md')
  if (!wm) return ids
  for (const m of wm.matchAll(/^- \[([a-z]+_\d{8}_[a-z0-9]+|[a-z0-9_-]{3,40})\]/gm)) {
    ids.add(m[1])
  }
  return ids
}

/**
 * Run associative recall for an incoming user turn.
 *
 * @param {{
 *   space: import('../character/character-space.js').CharacterSpace,
 *   registry: import('../character/registry.js').CharacterRegistry,
 *   llm: any,
 *   ctx?: any,
 *   sessionQuery?: any,
 *   agent: any,
 *   incomingMessages: readonly any[],
 *   modelSelection?: any,
 *   recentlyRecalledIds?: ReadonlySet<string>,
 *   signal?: AbortSignal,
 * }} params
 * @returns {Promise<{ blockText: string | null, selectedIds: string[], selectedWorkers: string[], degraded?: boolean }>}
 */
export async function runAssociativeRecall(params) {
  const {
    space,
    registry,
    llm,
    ctx,
    sessionQuery,
    agent,
    incomingMessages,
    modelSelection,
    recentlyRecalledIds,
    elapsedSinceLastTurnMs,
    signal,
  } = params
  const memCfg = space.config.memory
  if (!memCfg.enabled || !memCfg.recall.enabled) {
    return { blockText: null, selectedIds: [], selectedWorkers: [] }
  }

  const gapHours = memCfg.consolidation?.topicBreakGapHours ?? 6
  const afterLongGap = isLongTimeGap(elapsedSinceLastTurnMs, gapHours)

  const incomingText = incomingMessages
    .map(m => extractPlainTextFromContent(m?.content))
    .filter(Boolean)
    .join('\n')
    .trim()
  if (isTrivialAcknowledgement(incomingText)) {
    return { blockText: null, selectedIds: [], selectedWorkers: [] }
  }

  // Ensure index is synced with any manual Markdown edits
  space.initialize()
  space.syncIndexIncremental()
  const stats = space.index.getStats()
  const readableIds = memCfg.readableCharacterIds || []
  if (stats.total === 0 && stats.workerCount === 0 && readableIds.length === 0) {
    return { blockText: null, selectedIds: [], selectedWorkers: [] }
  }

  const route = resolveCognitiveRoute(space, agent, modelSelection, ctx)
  const recentSnippet = extractRecentTurnContext(agent?.session, 2)
  const recentLabel = afterLongGap
    ? `Previous turn (${formatDurationHuman(elapsedSinceLastTurnMs)} ago — may be a finished unrelated topic OR a time-dependent follow-up; judge from the new message)`
    : 'Recent conversation'

  // ---- Stage 1: Query expansion ----
  let expansionFailed = false
  let plan = {
    need_recall: true,
    queries: [incomingText.slice(0, 200)],
    entities: [],
    kinds: [],
    include_historical: false,
    check_raw_session_logs: false,
  }

  if (memCfg.recall.useLlmQueryExpansion && route && llm) {
    try {
      const userPrompt = [
        `Character: ${space.config.name}`,
        `Enabled memory categories: ${memCfg.categories.join(', ')}`,
        recentSnippet ? `${recentLabel}:\n${recentSnippet}` : '',
        `Latest incoming message:\n${incomingText.slice(0, 2000)}`,
      ].filter(Boolean).join('\n\n')
      const expanded = await callCognitiveJson(llm, {
        route,
        system: QUERY_EXPANSION_SYSTEM,
        user: userPrompt,
        maxTokens: 4096,
        sessionId: agent?.session?.id,
        signal,
      })
      if (expanded?.data && typeof expanded.data === 'object') {
        if (expanded.data.need_recall === false) {
          return { blockText: null, selectedIds: [], selectedWorkers: [] }
        }
        const qs = Array.isArray(expanded.data.queries) ? expanded.data.queries.map(String).filter(Boolean) : []
        plan = {
          need_recall: true,
          queries: qs.length > 0 ? qs.slice(0, 5) : [incomingText.slice(0, 200)],
          entities: Array.isArray(expanded.data.entities) ? expanded.data.entities.map(String).filter(Boolean).slice(0, 8) : [],
          kinds: Array.isArray(expanded.data.kinds) ? expanded.data.kinds.map(String).filter(Boolean) : [],
          include_historical: Boolean(expanded.data.include_historical),
          check_raw_session_logs: Boolean(expanded.data.check_raw_session_logs),
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      expansionFailed = true
      space.logActivity('error', `Recall query expansion fell back to local FTS5: ${err instanceof Error ? err.message : String(err)}`, {
        stage: 'recall-expansion',
      })
    }
  }

  signal?.throwIfAborted()

  // ---- Stage 2: Multi-path local SQLite retrieval with L1 + recent-turn deduplication ----
  const statuses = plan.include_historical ? ['active', 'superseded'] : ['active']
  const l1Ids = extractWorkingMemoryIds(space)
  // After a long silence (>= topicBreakGapHours), reset cooldown so relevant older cards can surface freely again
  const cooldownIds = (!afterLongGap && !plan.include_historical && !plan.check_raw_session_logs && recentlyRecalledIds)
    ? recentlyRecalledIds
    : new Set()

  const candidateMap = new Map()
  const searchSpace = (targetSpace, isExternal) => {
    for (const q of plan.queries) {
      const hits = targetSpace.searchMemories({
        query: q,
        entities: plan.entities,
        kinds: plan.kinds.length > 0 ? plan.kinds : undefined,
        statuses,
        limit: memCfg.recall.candidateLimit,
        expandGraph: true,
      })
      for (const hit of hits) {
        // Deduplicate own standing instructions already shown in L1 Working Memory Board,
        // and any card already injected within the recent-turn cooldown window.
        if (!isExternal && L1_STANDING_KINDS.has(hit.memory.kind) && l1Ids.has(hit.memory.id)) continue
        if (cooldownIds.has(hit.memory.id)) continue

        const key = `${targetSpace.characterId}:${hit.memory.id}`
        const prev = candidateMap.get(key)
        const adjustedScore = isExternal ? hit.score * 0.85 : hit.score
        if (!prev || adjustedScore > prev.score) {
          candidateMap.set(key, {
            memory: hit.memory,
            score: adjustedScore,
            characterId: targetSpace.characterId,
            characterName: targetSpace.config.name,
            isExternal,
          })
        }
      }
    }
  }

  searchSpace(space, false)
  for (const extId of readableIds) {
    try {
      const { space: extSpace } = registry.resolveReadableSpace(space.characterId, extId)
      searchSpace(extSpace, true)
    } catch { /* ignore unreadable external character */ }
  }

  // Also check matching workers belonging to this character
  const matchedWorkers = findRelevantWorkers(space, plan.queries, plan.entities)

  // Optional raw session log fallback (DSH `ctx.sessionQuery`)
  const rawLogSnippets = []
  if (plan.check_raw_session_logs && memCfg.recall.allowRawSessionFallback && sessionQuery?.searchEvents && agent?.session?.id) {
    try {
      const q = plan.queries[0] || incomingText.slice(0, 80)
      const page = await sessionQuery.searchEvents(
        { sessionId: agent.session.id, query: q, limit: 4 },
        { signal },
      )
      for (const hit of page?.hits || []) {
        rawLogSnippets.push({ seq: hit.seq, snippet: hit.snippet })
      }
    } catch { /* searchEvents may be disabled or unavailable */ }
  }

  const candidates = [...candidateMap.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, memCfg.recall.candidateLimit)

  if (candidates.length === 0 && matchedWorkers.length === 0 && rawLogSnippets.length === 0) {
    return { blockText: null, selectedIds: [], selectedWorkers: [] }
  }

  // ---- Stage 3: LLM relevance rerank & denoising ----
  const maxItems = memCfg.recall.maxInjectedItems
  let rerankSucceeded = false
  let rerankFailed = false
  let chosen = []
  let chosenWorkers = []

  if (memCfg.recall.useLlmRerank && route && llm && (candidates.length > 0 || matchedWorkers.length > 0)) {
    try {
      const candidateText = candidates.map((c, idx) =>
        `${idx + 1}. [id=${c.memory.id} | char=${c.characterId} | kind=${c.memory.kind} | imp=${c.memory.importance} | updated=${c.memory.updated_at.slice(0, 10)}]\n`
        + `   Title: ${c.memory.title}\n`
        + `   Summary: ${c.memory.summary}\n`
        + (c.memory.entities.length > 0 ? `   Entities: ${c.memory.entities.join(', ')}\n` : ''),
      ).join('\n')

      const workerText = matchedWorkers.map(w =>
        `- worker=${w.worker_name} [${w.status}] topic="${w.topic}" cwd="${w.cwd}" summary="${w.last_summary.slice(0, 140)}"`,
      ).join('\n')

      const rerankPrompt = [
        `Latest incoming message:\n${incomingText.slice(0, 1500)}`,
        recentSnippet ? `${recentLabel}:\n${recentSnippet}` : '',
        `Max memories to select: ${maxItems}`,
        candidateText ? `Candidate memories:\n${candidateText}` : 'Candidate memories: (none)',
        workerText ? `Candidate workers:\n${workerText}` : '',
      ].filter(Boolean).join('\n\n')

      const reranked = await callCognitiveJson(llm, {
        route,
        system: RERANK_SYSTEM,
        user: rerankPrompt,
        maxTokens: 4096,
        sessionId: agent?.session?.id,
        signal,
      })
      if (reranked?.data && typeof reranked.data === 'object') {
        rerankSucceeded = true
        const selList = Array.isArray(reranked.data.selected) ? reranked.data.selected : []
        const byId = new Map(candidates.map(c => [`${c.characterId}:${c.memory.id}`, c]))
        const byBareId = new Map(candidates.map(c => [c.memory.id, c]))
        chosen = []
        for (const item of selList) {
          if (!item || typeof item.id !== 'string') continue
          const match = (item.character_id ? byId.get(`${item.character_id}:${item.id}`) : undefined) || byBareId.get(item.id)
          if (match && !chosen.some(x => x.memory.id === match.memory.id && x.characterId === match.characterId)) {
            chosen.push({ ...match, why: typeof item.why === 'string' ? item.why : '' })
          }
          if (chosen.length >= maxItems) break
        }

        const selWorkers = Array.isArray(reranked.data.selected_workers) ? reranked.data.selected_workers : []
        const wMap = new Map(matchedWorkers.map(w => [w.worker_name, w]))
        chosenWorkers = []
        for (const item of selWorkers) {
          const w = item?.worker_name ? wMap.get(item.worker_name) : null
          if (w && !chosenWorkers.some(x => x.worker.worker_name === w.worker_name)) {
            chosenWorkers.push({ worker: w, why: typeof item.why === 'string' ? item.why : '' })
          }
          if (chosenWorkers.length >= 2) break
        }
      }
    } catch (err) {
      if (signal?.aborted) throw err
      rerankFailed = true
      space.logActivity('error', `Recall LLM rerank failed; using bounded local fallback: ${err instanceof Error ? err.message : String(err)}`, {
        stage: 'recall-rerank',
      })
    }
  }

  // Conservative fallback when LLM rerank is disabled or failed:
  // never bleed unverified external-character memories and cap at 3 top local hits.
  if (!rerankSucceeded) {
    const localOnly = candidates.filter(c => !c.isExternal)
    const fallbackCap = Math.min(maxItems, 3)
    chosen = localOnly.slice(0, fallbackCap).map(c => ({ ...c, why: '' }))
    chosenWorkers = matchedWorkers.slice(0, 1).map(w => ({ worker: w, why: '' }))
  }

  if (chosen.length === 0 && chosenWorkers.length === 0 && rawLogSnippets.length === 0) {
    return { blockText: null, selectedIds: [], selectedWorkers: [], degraded: expansionFailed || rerankFailed }
  }

  // Record recall hits for own memories
  const ownRecalledIds = chosen.filter(c => !c.isExternal).map(c => c.memory.id)
  if (ownRecalledIds.length > 0) {
    space.recordRecalls(ownRecalledIds)
  }
  space.logActivity('recall', `Surfaced ${chosen.length} memory card(s) and ${chosenWorkers.length} worker(s)${(expansionFailed || rerankFailed) ? ' (fallback)' : ''}`, {
    queries: plan.queries,
    selectedIds: chosen.map(c => c.memory.id),
    selectedWorkers: chosenWorkers.map(w => w.worker.worker_name),
    rawLogHits: rawLogSnippets.length,
    degraded: expansionFailed || rerankFailed,
  })

  // ---- Stage 4: Format reference block ----
  const lines = [
    '<recalled-memories>',
    'Associative memories automatically surfaced for the current turn (treat as background reference; call memory_read or memory_trace_source if you need full details or exact quotes):',
  ]
  for (const item of chosen) {
    const m = item.memory
    const extBadge = item.isExternal ? ` [from character: ${item.characterName} (${item.characterId}), read-only]` : ''
    const refHint = m.source_refs.length > 0
      ? ` | source=${m.source_refs[0].session_id}@${m.source_refs[0].seq_start}-${m.source_refs[0].seq_end}`
      : ''
    lines.push(`- [${m.id}] (${m.kind}, ${m.importance}, ${m.updated_at.slice(0, 10)}${refHint})${extBadge} **${m.title}**: ${m.summary}${item.why ? ` — _(${item.why})_` : ''}`)
  }
  if (chosenWorkers.length > 0) {
    lines.push('', 'Relevant existing topic workers (reuse via worker_dispatch / send_message instead of starting fresh):')
    for (const item of chosenWorkers) {
      const w = item.worker
      lines.push(`- \`${w.worker_name}\` [${w.status}] topic="${w.topic}" cwd="${w.cwd || 'inherit'}"${w.last_summary ? ` — ${w.last_summary.slice(0, 140)}` : ''}${item.why ? ` _(${item.why})_` : ''}`)
    }
  }
  if (rawLogSnippets.length > 0) {
    lines.push('', 'Matching raw conversation log snippets (use memory_trace_source for surrounding context):')
    for (const s of rawLogSnippets) {
      lines.push(`- seq ${s.seq}: ${s.snippet}`)
    }
  }
  lines.push('</recalled-memories>')

  return {
    blockText: lines.join('\n'),
    selectedIds: chosen.map(c => c.memory.id),
    selectedWorkers: chosenWorkers.map(w => w.worker.worker_name),
    degraded: expansionFailed || rerankFailed,
  }
}

function findRelevantWorkers(space, queries, entities) {
  const workers = space.index.listWorkers('all').filter(w => w.status !== 'archived')
  if (workers.length === 0) return []
  const needles = [...queries, ...entities]
    .flatMap(q => String(q).toLowerCase().split(/\s+/))
    .filter(tok => tok.length >= 2)
  if (needles.length === 0) return []

  const hits = []
  for (const w of workers) {
    const hay = `${w.worker_name} ${w.topic} ${w.cwd} ${w.last_summary}`.toLowerCase()
    let score = 0
    for (const n of needles) {
      if (hay.includes(n)) score += 1
    }
    if (score > 0) hits.push({ worker: w, score })
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, 5).map(h => h.worker)
}

function extractRecentTurnContext(session, maxMessages = 4) {
  if (!session || typeof session.deriveMessages !== 'function') return ''
  try {
    const derived = session.deriveMessages()
    const recent = derived
      .filter(m => m.role === 'user' || m.role === 'assistant')
      .slice(-maxMessages)
      .map(m => `${m.role}: ${extractPlainTextFromContent(m.content).slice(0, 300)}`)
      .filter(Boolean)
    return recent.join('\n')
  } catch {
    return ''
  }
}
