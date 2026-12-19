/**
 * Self-healing worker registry synchronization against DSH's native `subagentCatalog`.
 *
 * When a Character session is resumed across restarts or forks, DSH's persisted
 * subagent catalog is the authoritative record of live/continuable child sessions.
 * Reconciling against it:
 *  - Discovers any continuable direct children missing from SQLite `workers`
 *  - Repairs stale `child_session_id` pointers for existing worker names
 *  - Demotes workers stuck in `active` status when DSH reports `activity === 'inactive'`
 */

/**
 * Reconcile a character's worker registry with DSH's `ctx.subagents.listDescendants()`.
 * Safe no-op when `subagents` or `sessionQuery` is unavailable.
 *
 * @param {any} ctx
 * @param {import('../character/character-space.js').CharacterSpace} space
 * @param {string} parentSessionId
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ added: number, healed: number, demoted: number }>}
 */
export async function syncWorkersFromSubagentCatalog(ctx, space, parentSessionId, signal) {
  const result = { added: 0, healed: 0, demoted: 0 }
  const subagents = ctx?.get?.('subagents')
  if (!subagents || typeof subagents.listDescendants !== 'function' || !parentSessionId) {
    return result
  }

  let entries
  try {
    entries = await subagents.listDescendants(parentSessionId, signal)
  } catch {
    return result
  }
  if (!Array.isArray(entries)) return result

  const directChildren = entries.filter(
    e => e && e.kind === 'child' && e.depth === 1 && typeof e.id === 'string' && e.id.length > 0,
  )

  const seenChildIds = new Set()
  const runningChildIds = new Set()

  for (const child of directChildren) {
    const childId = String(child.id)
    seenChildIds.add(childId)
    if (child.activity === 'running') runningChildIds.add(childId)

    const workerName = normalizeWorkerName(child.name || child.path || childId)
    const byId = space.index.getWorkerByChildSessionId(childId)
    const byName = space.index.getWorker(workerName)
    const expectedStatus = child.activity === 'running' ? 'active' : 'dormant'

    if (!byId && !byName) {
      await space.upsertWorkerRecord({
        worker_name: workerName,
        child_session_id: childId,
        topic: (typeof child.label === 'string' && child.label.trim()) ? child.label.trim() : workerName,
        cwd: '',
        status: expectedStatus,
        last_summary: '',
      })
      result.added += 1
      continue
    }

    const existing = byId || byName
    const needsIdHeal = existing.child_session_id !== childId
    const needsDemote = existing.status === 'active' && child.activity === 'inactive'
    const needsPromote = existing.status === 'dormant' && child.activity === 'running'
    if (needsIdHeal || needsDemote || needsPromote) {
      const nextStatus = existing.status === 'archived'
        ? 'archived'
        : (needsDemote ? 'dormant' : (needsPromote ? 'active' : existing.status))
      await space.upsertWorkerRecord({
        ...existing,
        child_session_id: childId,
        status: nextStatus,
      })
      if (needsIdHeal) result.healed += 1
      if (needsDemote) result.demoted += 1
    }
  }

  // Any worker still marked `active` in SQLite that is NOT running in DSH's live tree -> demote to `dormant`
  for (const w of space.index.listWorkers('active')) {
    if (!runningChildIds.has(w.child_session_id)) {
      await space.upsertWorkerRecord({ ...w, status: 'dormant' })
      result.demoted += 1
    }
  }

  if (result.added > 0 || result.healed > 0 || result.demoted > 0) {
    space.logActivity(
      'worker',
      `Synced worker registry with DSH catalog (added=${result.added}, healed=${result.healed}, demoted=${result.demoted})`,
      result,
    )
  }

  return result
}

function normalizeWorkerName(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return cleaned || 'worker'
}
