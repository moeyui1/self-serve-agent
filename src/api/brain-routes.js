/**
 * Host authenticated Fetch route for the Character Brain UI panel:
 *   `/api/self-serve` (GET & POST, owner-authenticated via `ctx.connection.fetch.register`)
 *
 * Works identically on both DSH Web and DSH Desktop because `ctx.connection.fetch`
 * automatically routes through the shared `/api` carrier (HTTP or Electron IPC).
 *
 * Supported operations (POST JSON `{ action, sessionId, ... }` or GET `?action=overview&sessionId=...`):
 *   - `overview`       — character config, persona preview, stats, L1 working memory, open loops, pressure, all characters list
 *   - `memories`       — list/search memory cards with kind/status filters
 *   - `memory-detail`  — read full card by id
 *   - `memory-pin`     — toggle `pinned` <-> `high` importance
 *   - `memory-forget`  — soft-archive a memory card (or close an open loop)
 *   - `memory-restore` — restore an archived card to `active`
 *   - `workers`        — list topic workers
 *   - `worker-archive` — archive a worker entry
 *   - `activity`       — read `.index/activity.jsonl` feed
 *   - `consolidate`    — trigger consolidation + safe surface folding on idle live agent
 *   - `deep-sleep`     — trigger Deep Sleep reflection & hygiene
 *   - `reindex`        — full SQLite rebuild from Markdown
 *   - `update-config`  — update character name / toggles (syncs DSH session title & live restrictions)
 */

import { consolidateSessionSlice } from '../cognition/consolidator.js'
import { runDeepSleep } from '../cognition/deep-sleep.js'

export const SELF_SERVE_API_PATH = '/api/self-serve'

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

const MUTATING_ACTIONS = new Set([
  'memory-pin',
  'memory-forget',
  'memory-restore',
  'worker-archive',
  'worker-restore',
  'consolidate',
  'deep-sleep',
  'reindex',
  'update-config',
])

/**
 * Pure dispatcher so unit tests can invoke every API action directly without HTTP.
 * @param {any} ctx
 * @param {import('../character/registry.js').CharacterRegistry} registry
 * @param {Record<string, any>} body
 * @param {AbortSignal} [signal]
 * @param {(characterId: string) => void} [onCharacterUpdated]
 */
export async function handleBrainApiAction(ctx, registry, body, signal, onCharacterUpdated) {
  const action = String(body?.action || 'overview')
  const rawSessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''

  // Resolve whether this session is a child worker of a Self-Serve Character
  let characterId = rawSessionId
  let isWorkerView = false
  if (rawSessionId) {
    const liveAgent = ctx.get('agents')?.get?.(rawSessionId)
    if (liveAgent) {
      try {
        const root = ctx.get('subagents')?.rootOf?.(liveAgent)
        if (root?.id && root.id !== rawSessionId) {
          characterId = root.id
          isWorkerView = true
        }
      } catch { /* ignore */ }
    }
  }

  if (isWorkerView && MUTATING_ACTIONS.has(action)) {
    throw new Error('Read-only in worker view: open the parent character session to modify memory or settings.')
  }

  if (action === 'characters') {
    return { ok: true, characters: registry.listCharacters() }
  }

  if (!characterId) {
    return { ok: true, exists: false, characters: registry.listCharacters() }
  }

  const space = registry.getIfExists(characterId)
  if (!space) {
    // Check if the live session is actually on the `self-serve` preset (blank session not yet messaged)
    let presetId = null
    try {
      const liveSession = ctx.get('sessions')?.get?.(characterId)
      if (liveSession) presetId = ctx.get('agentPresets')?.presetForSession?.(liveSession) ?? null
    } catch { /* ignore */ }
    return {
      ok: true,
      exists: false,
      sessionId: characterId,
      presetId,
      characters: registry.listCharacters(),
    }
  }

  space.reloadConfigIfChanged()
  space.syncIndexIncremental()

  switch (action) {
    case 'overview': {
      const stats = space.index.getStats()
      const workingMemory = space.store.readTextFile('working-memory.md') || ''
      const openLoops = space.index.listMemories({ kinds: ['loop'], statuses: ['active'], limit: 30 })
      const workers = space.index.listWorkers('all')

      let contextPressure = null
      const liveAgent = ctx.get('agents')?.get?.(characterId)
      if (liveAgent?.session) {
        try {
          const meter = ctx.get('tokenMeter')
          if (meter) {
            const m = meter.measure(liveAgent.session)
            const cp = meter.contextPressure?.(liveAgent.session)
            contextPressure = {
              totalTokens: m.totalTokens,
              surfaceTokens: m.surfaceTokens,
              nodeCount: m.nodes.length,
              contextWindow: cp?.contextWindow ?? null,
              status: liveAgent.status || 'idle',
            }
          }
        } catch { /* ignore */ }
      }

      return {
        ok: true,
        exists: true,
        isWorkerView,
        characterId,
        characterDir: space.characterDir,
        config: space.config,
        state: space.state,
        stats,
        workingMemory,
        openLoops,
        workers,
        contextPressure,
      }
    }

    case 'memories': {
      const query = typeof body.query === 'string' ? body.query.trim() : ''
      const kinds = Array.isArray(body.kinds) && body.kinds.length > 0 ? body.kinds : undefined
      const statuses = Array.isArray(body.statuses) && body.statuses.length > 0 ? body.statuses : ['active']
      const limit = Math.min(100, Math.max(1, Number(body.limit) || 50))
      const results = query
        ? space.searchMemories({ query, kinds, statuses, limit, expandGraph: false }).map(h => h.memory)
        : space.index.listMemories({ kinds, statuses, limit })
      return { ok: true, characterId, total: results.length, memories: results }
    }

    case 'memory-detail': {
      const id = String(body.id || '').trim()
      if (!id) throw new Error('Memory id is required')
      const card = space.getMemory(id)
      if (!card) throw new Error(`Memory "${id}" not found`)
      return { ok: true, memory: card }
    }

    case 'memory-pin': {
      const id = String(body.id || '').trim()
      if (!id) throw new Error('Memory id is required')
      const card = space.getMemory(id)
      if (!card) throw new Error(`Memory "${id}" not found`)
      const nextImportance = card.importance === 'pinned' ? 'high' : 'pinned'
      const res = await space.upsertMemory({ id, importance: nextImportance }, { automated: false, rebuildViews: true })
      space.logActivity('memory', `${nextImportance === 'pinned' ? 'Pinned' : 'Unpinned'} [${id}]: ${card.title}`, {
        id,
        importance: nextImportance,
      })
      return { ok: true, memory: res.record }
    }

    case 'memory-forget': {
      const id = String(body.id || '').trim()
      if (!id) throw new Error('Memory id is required')
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'archived from Brain panel'
      const res = await space.forgetMemory(id, reason, { automated: false })
      if (!res) throw new Error(`Memory "${id}" not found`)
      space.logActivity('memory', `Archived [${id}] from UI: ${res.record.title}`, { id, reason })
      return { ok: true, memory: res.record }
    }

    case 'memory-restore': {
      const id = String(body.id || '').trim()
      if (!id) throw new Error('Memory id is required')
      const card = space.getMemory(id)
      if (!card) throw new Error(`Memory "${id}" not found`)
      const res = await space.upsertMemory({ id, status: 'active' }, { automated: false, rebuildViews: true })
      space.logActivity('memory', `Restored [${id}] to active: ${card.title}`, { id })
      return { ok: true, memory: res.record }
    }

    case 'workers': {
      const status = typeof body.status === 'string' ? body.status : 'all'
      return { ok: true, characterId, workers: space.index.listWorkers(status) }
    }

    case 'worker-archive': {
      const name = String(body.workerName || '').trim()
      if (!name) throw new Error('workerName is required')
      const existing = space.index.getWorker(name)
      if (!existing) throw new Error(`Worker "${name}" not found`)
      const updated = await space.upsertWorkerRecord({
        ...existing,
        status: 'archived',
        last_summary: typeof body.finalNote === 'string' && body.finalNote.trim() ? body.finalNote.trim() : existing.last_summary,
      })
      space.logActivity('worker', `Archived worker "${name}" from UI`, { workerName: name })
      return { ok: true, worker: updated }
    }

    case 'worker-restore': {
      const name = String(body.workerName || '').trim()
      if (!name) throw new Error('workerName is required')
      const existing = space.index.getWorker(name)
      if (!existing) throw new Error(`Worker "${name}" not found`)
      const updated = await space.upsertWorkerRecord({
        ...existing,
        status: 'dormant',
      })
      space.logActivity('worker', `Restored worker "${name}" to dormant from UI`, { workerName: name })
      return { ok: true, worker: updated }
    }

    case 'activity': {
      const limit = Math.min(200, Math.max(1, Number(body.limit) || 80))
      const type = typeof body.type === 'string' ? body.type : 'all'
      return { ok: true, characterId, activity: space.listActivity({ limit, type }) }
    }

    case 'reindex': {
      const res = await space.reindexAll()
      space.logActivity('memory', `Rebuilt SQLite index from Markdown (${res.indexed} cards)`, res)
      return { ok: true, ...res, message: `Reindexed ${res.indexed} memory cards.` }
    }

    case 'deep-sleep': {
      const liveAgent = ctx.get('agents')?.get?.(characterId)
      const res = await runDeepSleep({
        space,
        llm: ctx.get('llm'),
        agent: liveAgent,
        ctx,
        signal,
      })
      return {
        ok: true,
        ...res,
        message: `Deep sleep done: promoted=${res.promoted}, merged=${res.merged}, archived=${res.archivedStale}, demotedWorkers=${res.demotedWorkers}.`,
      }
    }

    case 'consolidate': {
      const liveAgent = ctx.get('agents')?.get?.(characterId)
      if (!liveAgent) {
        throw new Error('This character session is not currently active in memory. Send a message or open it first.')
      }
      // Prefer compaction service inside the session's preset if mounted
      const compaction = ctx.get('agentPresets')?.serviceFor?.(liveAgent, 'compaction') ?? ctx.get('compaction')
      if (compaction && typeof compaction.compactNow === 'function') {
        try {
          const cRes = await compaction.compactNow(liveAgent, signal ?? new AbortController().signal)
          if (cRes) {
            return {
              ok: true,
              folded: true,
              shadowedNodes: cRes.shadowedSeqs.length,
              shadowedTokens: cRes.shadowedTokenCount,
              cursor: space.state.last_consolidated_seq,
              message: `Consolidated & folded ${cRes.shadowedSeqs.length} surface nodes (~${cRes.shadowedTokenCount} tokens freed).`,
            }
          }
        } catch { /* fall through to standalone consolidation */ }
      }
      const res = await consolidateSessionSlice({
        space,
        llm: ctx.get('llm'),
        agent: liveAgent,
        ctx,
        forceCut: true,
        signal,
      })
      return {
        ok: true,
        folded: false,
        ...res,
        message: res.consolidated
          ? `Consolidated through seq ${res.cutSeq}: ${res.createdEpisodes.length} episode(s), ${res.knowledgeActions.length} knowledge op(s).`
          : `No new history to consolidate (${res.reason || 'up to date'}).`,
      }
    }

    case 'update-config': {
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : undefined
      if (!patch) throw new Error('patch object is required')
      const updated = await space.updateCharacter({ patch })
      registry.refreshCatalogEntry(space)
      if (typeof patch.name === 'string' && patch.name.trim()) {
        const liveAgent = ctx.get('agents')?.get?.(characterId)
        if (liveAgent?.session) {
          try { ctx.get('sessionTitle')?.rename?.(liveAgent.session, patch.name.trim()) } catch { /* ignore */ }
        }
      }
      space.logActivity('character', `Updated character settings via Brain panel (${Object.keys(patch).join(', ')})`, { patch })
      onCharacterUpdated?.(characterId)
      return { ok: true, config: updated }
    }

    default:
      throw new Error(`Unknown self-serve API action: ${action}`)
  }
}

/**
 * Mount `/api/self-serve` on `ctx.connection.fetch` when the Host connection service is present.
 * @param {any} ctx
 * @param {import('../character/registry.js').CharacterRegistry} registry
 * @param {(characterId: string) => void} [onCharacterUpdated]
 */
export function registerBrainHttpRoute(ctx, registry, onCharacterUpdated) {
  ctx.inject(['connection'], (connCtx) => {
    connCtx.effect(() => connCtx.connection.fetch.register({
      path: SELF_SERVE_API_PATH,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      async fetch(request) {
        try {
          let payload = {}
          if (request.method === 'GET') {
            const url = new URL(request.url)
            for (const [k, v] of url.searchParams.entries()) payload[k] = v
          } else {
            const text = await request.text()
            payload = text.trim() ? JSON.parse(text) : {}
          }
          const result = await handleBrainApiAction(connCtx, registry, payload, request.signal, onCharacterUpdated)
          return jsonResponse(result, 200)
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return jsonResponse({ ok: false, error: message }, 400)
        }
      },
    }), 'self-serve.brain-api')
  })
}
