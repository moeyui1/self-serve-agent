import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CharacterRegistry } from '../src/character/registry.js'
import { handleBrainApiAction } from '../src/api/brain-routes.js'

function createMockHostCtx(opts = {}) {
  const renamed = []
  return {
    renamed,
    get(serviceName) {
      if (serviceName === 'agents') {
        return { get: id => opts.agents?.get(id) }
      }
      if (serviceName === 'subagents') {
        return { rootOf: agent => opts.roots?.get(agent.id) || agent }
      }
      if (serviceName === 'sessionTitle') {
        return { rename: (session, title) => renamed.push({ sessionId: session.id, title }) }
      }
      if (serviceName === 'llm') return opts.llm
      return undefined
    },
  }
}

describe('Character Brain API & Activity Log (Milestone 4)', () => {
  let rootDir
  /** @type {CharacterRegistry} */
  let registry

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'ssa-brain-'))
    registry = new CharacterRegistry(rootDir)
  })

  afterEach(() => {
    registry.disposeAll()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('serves overview, memories CRUD (pin/forget/restore), workers, activity log, and config toggles', async () => {
    const space = registry.getOrCreate('char-brain-1')
    const mem = await space.upsertMemory({
      kind: 'preference',
      title: '偏好深色模式',
      body: '在所有工具中默认使用深色主题。',
      importance: 'medium',
      tags: ['ui', 'theme'],
    })
    await space.upsertMemory({
      kind: 'loop',
      title: '准备周末分享大纲',
      body: '周六前整理出 10 页提纲。',
      importance: 'high',
    })
    await space.upsertWorkerRecord({
      worker_name: 'slides-prep',
      child_session_id: 'worker-child-99',
      topic: '制作分享 PPT',
      cwd: '/work/slides',
      status: 'active',
      last_summary: '已生成初稿结构',
    })
    space.logActivity('recall', 'Surfaced 1 memory card(s)', { selectedIds: [mem.record.id] })

    const liveMainAgent = { id: 'char-brain-1', status: 'idle', session: { id: 'char-brain-1' } }
    const liveWorkerAgent = { id: 'worker-child-99', status: 'idle', session: { id: 'worker-child-99' } }
    const ctx = createMockHostCtx({
      agents: new Map([
        ['char-brain-1', liveMainAgent],
        ['worker-child-99', liveWorkerAgent],
      ]),
      roots: new Map([['worker-child-99', liveMainAgent]]),
    })

    // 1. Overview for main character
    const ov = await handleBrainApiAction(ctx, registry, { action: 'overview', sessionId: 'char-brain-1' })
    assert.equal(ov.ok, true)
    assert.equal(ov.exists, true)
    assert.equal(ov.isWorkerView, false)
    assert.equal(ov.stats.total, 2)
    assert.equal(ov.openLoops.length, 1)
    assert.equal(ov.workers.length, 1)
    assert.ok(ov.workingMemory.includes('准备周末分享大纲'))

    // 2. Worker session automatically resolves to parent character in read-only view
    const workerOv = await handleBrainApiAction(ctx, registry, { action: 'overview', sessionId: 'worker-child-99' })
    assert.equal(workerOv.exists, true)
    assert.equal(workerOv.isWorkerView, true)
    assert.equal(workerOv.characterId, 'char-brain-1')

    // 2b. Mutating actions from a worker session MUST be rejected server-side
    await assert.rejects(
      () => handleBrainApiAction(ctx, registry, { action: 'memory-pin', sessionId: 'worker-child-99', id: mem.record.id }),
      /Read-only in worker view/,
    )

    // 3. Pin -> Forget -> Restore memory card
    const pinned = await handleBrainApiAction(ctx, registry, { action: 'memory-pin', sessionId: 'char-brain-1', id: mem.record.id })
    assert.equal(pinned.memory.importance, 'pinned')

    const archived = await handleBrainApiAction(ctx, registry, { action: 'memory-forget', sessionId: 'char-brain-1', id: mem.record.id })
    assert.equal(archived.memory.status, 'archived')

    const restored = await handleBrainApiAction(ctx, registry, { action: 'memory-restore', sessionId: 'char-brain-1', id: mem.record.id })
    assert.equal(restored.memory.status, 'active')

    // 4. Search memories through API
    const searchRes = await handleBrainApiAction(ctx, registry, { action: 'memories', sessionId: 'char-brain-1', query: '深色主题' })
    assert.equal(searchRes.memories.length, 1)
    assert.equal(searchRes.memories[0].id, mem.record.id)

    // 5. Update config & sync session title & fire onCharacterUpdated callback
    const updatedNotified = []
    const cfgRes = await handleBrainApiAction(ctx, registry, {
      action: 'update-config',
      sessionId: 'char-brain-1',
      patch: { name: '大脑助手', memory: { recall: { enabled: false } } },
    }, undefined, id => updatedNotified.push(id))
    assert.equal(cfgRes.config.name, '大脑助手')
    assert.equal(cfgRes.config.memory.recall.enabled, false)
    assert.equal(ctx.renamed.length, 1)
    assert.equal(ctx.renamed[0].title, '大脑助手')
    assert.deepEqual(updatedNotified, ['char-brain-1'])

    // 6. Archive & restore worker
    const wArch = await handleBrainApiAction(ctx, registry, {
      action: 'worker-archive',
      sessionId: 'char-brain-1',
      workerName: 'slides-prep',
      finalNote: '已交付完成',
    })
    assert.equal(wArch.worker.status, 'archived')

    const wRest = await handleBrainApiAction(ctx, registry, {
      action: 'worker-restore',
      sessionId: 'char-brain-1',
      workerName: 'slides-prep',
    })
    assert.equal(wRest.worker.status, 'dormant')

    // 7. Activity log captured all actions in reverse chronological order
    const actRes = await handleBrainApiAction(ctx, registry, { action: 'activity', sessionId: 'char-brain-1' })
    assert.ok(actRes.activity.length >= 6)
    assert.equal(actRes.activity[0].type, 'worker')

    // 8. Reindex & Deep sleep
    const reindexRes = await handleBrainApiAction(ctx, registry, { action: 'reindex', sessionId: 'char-brain-1' })
    assert.equal(reindexRes.indexed, 2)

    const sleepRes = await handleBrainApiAction(ctx, registry, { action: 'deep-sleep', sessionId: 'char-brain-1' })
    assert.equal(sleepRes.ok, true)

    // 9. Unknown non-self-serve session returns exists: false cleanly
    const unknown = await handleBrainApiAction(ctx, registry, { action: 'overview', sessionId: 'plain-session-xyz' })
    assert.equal(unknown.ok, true)
    assert.equal(unknown.exists, false)
  })
})
