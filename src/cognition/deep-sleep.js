/**
 * Deep Sleep Consolidation & Garbage Collection (per-character).
 *
 * Performs higher-order cognitive maintenance:
 * 1. Cross-episode reflection: lifts recurring patterns across recent episodes into durable rules/preferences/knowledge.
 * 2. Deduplication & contradiction audit across active knowledge cards.
 * 3. Forgetting-curve archival: moves stale, low-importance, unpinned, rarely recalled entries to `archived`.
 * 4. Worker health hygiene: demotes stale `active` workers to `dormant`.
 * 5. Full index reconciliation + Working Memory Board rebuild.
 */

import { callCognitiveJson, resolveCognitiveRoute } from './llm-json.js'
import { localIsoNow, MEMORY_IMPORTANCES, MEMORY_KINDS } from '../memory/types.js'
import { rebuildWorkingMemoryViews } from '../memory/working-memory.js'

const DEEP_SLEEP_REFLECTION_SYSTEM = `You are performing a "Deep Sleep" memory reflection & hygiene pass for a persistent personal assistant character.
Given recent episodic memories and current active semantic/procedural memories, identify:
1. Recurring themes, patterns, or lessons across episodes that should be promoted into durable rules, preferences, or knowledge.
2. Duplicate or contradictory active memories that should be merged or superseded.

Output ONLY valid JSON:
{
  "promotions": [
    {
      "kind": "rule" | "preference" | "profile" | "project" | "domain" | "fact",
      "title": "Short title",
      "body": "Durable principle or consolidated knowledge",
      "importance": "medium" | "high",
      "confidence": 0.85,
      "tags": ["tag"],
      "entities": ["entity"],
      "related_ids": ["ep_xxx"]
    }
  ],
  "merges": [
    {
      "keep_id": "id_to_keep",
      "absorb_ids": ["id_to_supersede"],
      "merged_title": "Consolidated title",
      "merged_body": "Merged Markdown body preserving all still-valid details"
    }
  ]
}

Rules:
- Be conservative: only emit promotions or merges that clearly improve signal-to-noise.
- Never absorb or overwrite any memory with importance=pinned.`

/**
 * Run a Deep Sleep pass for one CharacterSpace.
 *
 * @param {{
 *   space: import('../character/character-space.js').CharacterSpace,
 *   llm?: any,
 *   agent?: any,
 *   signal?: AbortSignal,
 * }} params
 * @returns {Promise<{
 *   promoted: number,
 *   merged: number,
 *   archivedStale: number,
 *   demotedWorkers: number,
 *   reindexed: number,
 * }>}
 */
export async function runDeepSleep(params) {
  const { space, llm, agent, ctx, signal } = params
  space.initialize()
  const cfg = space.config.memory
  if (!cfg.enabled) {
    return { promoted: 0, merged: 0, archivedStale: 0, demotedWorkers: 0, reindexed: 0 }
  }

  space.syncIndexIncremental()
  const ds = cfg.deepSleep
  const now = new Date()
  const lookbackIso = new Date(now.getTime() - ds.reflectionLookbackDays * 86_400_000).toISOString()

  let promoted = 0
  let merged = 0

  // 1 & 2. LLM reflection & deduplication (when a route is available, including persisted last_model_route & default model)
  const route = resolveCognitiveRoute(space, agent, undefined, ctx)
  const recentEpisodes = space.index.listMemories({
    kinds: ['episode'],
    statuses: ['active'],
    timeFrom: lookbackIso,
    limit: 30,
  })
  const activeKnowledge = space.index.listMemories({
    kinds: ['profile', 'preference', 'rule', 'project', 'person', 'domain', 'fact'],
    statuses: ['active'],
    limit: 60,
  })

  if (route && llm && (recentEpisodes.length >= 2 || activeKnowledge.length >= 4)) {
    try {
      const epText = recentEpisodes.map(e => `- [${e.id}] (${e.created_at.slice(0, 10)}) ${e.title}: ${e.summary}`).join('\n') || '(none)'
      const knText = activeKnowledge.map(k => `- [${k.id} | ${k.kind} | ${k.importance}] ${k.title}: ${k.summary}`).join('\n') || '(none)'
      const res = await callCognitiveJson(llm, {
        route,
        system: DEEP_SLEEP_REFLECTION_SYSTEM,
        user: [
          `Character: ${space.config.name}`,
          `Allowed categories: ${cfg.categories.join(', ')}`,
          `Recent episodes (last ${ds.reflectionLookbackDays} days):\n${epText}`,
          `Current active knowledge:\n${knText}`,
        ].join('\n\n'),
        maxTokens: 8192,
        sessionId: agent?.session?.id,
        signal,
      })

      const allowed = new Set(cfg.categories)
      const promotions = Array.isArray(res?.data?.promotions) ? res.data.promotions : []
      for (const p of promotions) {
        if (!p || typeof p.title !== 'string' || typeof p.body !== 'string') continue
        if (!allowed.has(p.kind) || !MEMORY_KINDS.includes(p.kind)) continue
        await space.upsertMemory({
          kind: p.kind,
          title: p.title.trim(),
          body: p.body.trim(),
          importance: MEMORY_IMPORTANCES.includes(p.importance) ? p.importance : 'medium',
          confidence: Number(p.confidence) || 0.85,
          tags: Array.isArray(p.tags) ? p.tags : [],
          entities: Array.isArray(p.entities) ? p.entities : [],
          related_ids: Array.isArray(p.related_ids) ? p.related_ids : [],
        }, { automated: true, rebuildViews: false })
        promoted += 1
      }

      const merges = Array.isArray(res?.data?.merges) ? res.data.merges : []
      for (const m of merges) {
        if (!m || typeof m.keep_id !== 'string' || !Array.isArray(m.absorb_ids) || m.absorb_ids.length === 0) continue
        const keep = space.getMemory(m.keep_id)
        if (!keep || keep.status !== 'active' || keep.importance === 'pinned') continue
        const validAbsorb = m.absorb_ids.filter((aid) => {
          if (aid === keep.id) return false
          const other = space.getMemory(aid)
          return other && other.status === 'active' && other.importance !== 'pinned'
        })
        if (validAbsorb.length === 0) continue
        await space.upsertMemory({
          id: keep.id,
          title: typeof m.merged_title === 'string' && m.merged_title.trim() ? m.merged_title.trim() : keep.title,
          body: typeof m.merged_body === 'string' && m.merged_body.trim() ? m.merged_body.trim() : keep.body,
          supersedes: [...new Set([...keep.supersedes, ...validAbsorb])],
        }, { automated: true, rebuildViews: false })
        merged += validAbsorb.length
      }
    } catch (err) {
      space.logActivity('error', `Deep sleep LLM reflection failed (deterministic hygiene still ran): ${err instanceof Error ? err.message : String(err)}`, {
        stage: 'deep-sleep-reflection',
      })
    }
  }

  // 3. Deterministic forgetting-curve archival for low-importance stale entries
  let archivedStale = 0
  if (ds.forgetAfterDays > 0) {
    const cutoffMs = now.getTime() - ds.forgetAfterDays * 86_400_000
    const openLoopRefs = new Set()
    for (const loop of space.index.listMemories({ kinds: ['loop'], statuses: ['active'], limit: 100 })) {
      for (const rid of loop.related_ids) openLoopRefs.add(rid)
    }
    const candidates = space.index.listMemories({ statuses: ['active'], limit: 500 })
    for (const item of candidates) {
      if (item.importance !== 'low') continue
      if (item.kind === 'rule' || item.kind === 'profile' || item.kind === 'loop') continue
      if (openLoopRefs.has(item.id)) continue
      const lastTouchMs = Date.parse(item.last_recalled_at || item.updated_at || item.created_at)
      if (!Number.isFinite(lastTouchMs) || lastTouchMs > cutoffMs) continue
      const res = await space.forgetMemory(item.id, `deep-sleep forgetting curve (low importance, untouched > ${ds.forgetAfterDays}d)`, { automated: true })
      if (res?.action === 'archived') archivedStale += 1
    }
  }

  // 4. Demote stale `active` workers (untouched > 24h) to `dormant`
  let demotedWorkers = 0
  const staleWorkerCutoff = now.getTime() - 24 * 3_600_000
  for (const w of space.index.listWorkers('active')) {
    const lastMs = Date.parse(w.last_active_at || w.created_at)
    if (Number.isFinite(lastMs) && lastMs < staleWorkerCutoff) {
      await space.upsertWorkerRecord({ ...w, status: 'dormant' })
      demotedWorkers += 1
    }
  }

  // 5. Consistency sync & record watermark
  const syncRes = space.syncIndexIncremental()
  await space.recordDeepSleepDone(localIsoNow(now).slice(0, 10))
  rebuildWorkingMemoryViews(space)

  const summary = {
    promoted,
    merged,
    archivedStale,
    demotedWorkers,
    reindexed: syncRes.addedOrUpdated + syncRes.removed,
  }
  space.logActivity(
    'deep-sleep',
    `Deep sleep completed: promoted=${promoted}, merged=${merged}, archived=${archivedStale}, demotedWorkers=${demotedWorkers}`,
    summary,
  )

  return summary
}
