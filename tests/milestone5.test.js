import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CharacterRegistry } from '../src/character/registry.js'
import { reconcileSessionTitle } from '../src/character/title-sync.js'
import { syncWorkersFromSubagentCatalog } from '../src/workers/sync.js'

describe('Milestone 5: Entity Auto-Linking, Worker Catalog Self-Healing & Smart Title Sync', () => {
  let rootDir
  /** @type {CharacterRegistry} */
  let registry

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'ssa-m5-'))
    registry = new CharacterRegistry(rootDir)
  })

  afterEach(() => {
    registry.disposeAll()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('auto-links memories sharing entities or workers and expands them via 1-hop graph search', async () => {
    const space = registry.getOrCreate('char-graph-auto')
    const cardA = await space.upsertMemory({
      kind: 'fact',
      title: '路由器硬件规格',
      body: '设备型号 Redmi AX6000，固定内网地址。',
      entities: ['192.168.3.1', 'OpenWrt'],
      related_workers: ['openwrt-opt'],
    })
    const cardB = await space.upsertMemory({
      kind: 'rule',
      title: '出口限速策略',
      body: '采用 CAKE 算法保护上行延迟。',
      entities: ['192.168.3.1'],
      related_workers: ['openwrt-opt'],
    })
    const cardC = await space.upsertMemory({
      kind: 'fact',
      title: '完全无关的菜谱',
      body: '番茄炒蛋做法。',
      entities: ['厨房'],
    })

    // Check auto edges created between cardB and cardA
    const edges = space.index.getEdgesFor(cardB.record.id)
    assert.ok(edges.some(e => e.relation === 'shares_entity' && (e.src_id === cardA.record.id || e.dst_id === cardA.record.id)))
    assert.ok(edges.some(e => e.relation === 'shares_worker' && (e.src_id === cardA.record.id || e.dst_id === cardA.record.id)))
    assert.ok(!edges.some(e => e.src_id === cardC.record.id || e.dst_id === cardC.record.id))

    // Searching only for "CAKE" (present in cardB) should pull cardA via 1-hop auto-linked graph edge!
    const hits = space.searchMemories({ query: 'CAKE', expandGraph: true })
    const ids = hits.map(h => h.memory.id)
    assert.ok(ids.includes(cardB.record.id))
    assert.ok(ids.includes(cardA.record.id), '1-hop auto-linked sibling cardA should surface via shares_entity/shares_worker')
    assert.ok(!ids.includes(cardC.record.id))

    // Deleting cardB cleans up incoming auto edges cleanly
    space.index.deleteMemoryById(cardB.record.id)
    const remainingEdges = space.index.getEdgesFor(cardA.record.id).filter(e => e.dst_id === cardB.record.id || e.src_id === cardB.record.id)
    assert.equal(remainingEdges.length, 0)
  })

  it('self-heals worker registry from DSH subagentCatalog (adds missing, heals id drift, demotes stale active)', async () => {
    const space = registry.getOrCreate('char-workers-heal')
    // Seed a stale `active` worker + a drifted-id worker + an archived worker
    await space.upsertWorkerRecord({
      worker_name: 'stale-job',
      child_session_id: 'child-stale',
      topic: '旧任务',
      status: 'active',
    })
    await space.upsertWorkerRecord({
      worker_name: 'proj-web',
      child_session_id: 'old-wrong-id',
      topic: '前端项目',
      status: 'dormant',
    })
    await space.upsertWorkerRecord({
      worker_name: 'done-task',
      child_session_id: 'child-done',
      topic: '已归档',
      status: 'archived',
    })

    const mockCtx = {
      get: (name) => {
        if (name !== 'subagents') return undefined
        return {
          async listDescendants() {
            return [
              { kind: 'child', depth: 1, id: 'child-web-real', name: 'proj-web', label: '前端重构', activity: 'inactive' },
              { kind: 'child', depth: 1, id: 'child-new-1', name: 'nas-backup', label: 'NAS 备份排查', activity: 'running' },
              { kind: 'child', depth: 1, id: 'child-done', name: 'done-task', label: '已归档', activity: 'inactive' },
              // Depth 2 nested grandchild should be ignored
              { kind: 'child', depth: 2, id: 'grandchild-9', name: 'sub-helper', label: '子辅助', activity: 'inactive' },
            ]
          },
        }
      },
    }

    const res = await syncWorkersFromSubagentCatalog(mockCtx, space, 'char-workers-heal')
    assert.equal(res.added, 1)
    assert.equal(res.healed, 1)
    assert.equal(res.demoted, 1)

    assert.equal(space.index.getWorker('nas-backup')?.child_session_id, 'child-new-1')
    assert.equal(space.index.getWorker('nas-backup')?.status, 'active')
    assert.equal(space.index.getWorker('proj-web')?.child_session_id, 'child-web-real')
    assert.equal(space.index.getWorker('stale-job')?.status, 'dormant')
    assert.equal(space.index.getWorker('done-task')?.status, 'archived', 'Archived workers must stay archived')
    assert.equal(space.index.getWorker('sub-helper'), null, 'Depth-2 grandchildren must not be added as direct workers')
  })

  it('reconciles DSH session titles cleanly: ignores fallback, adopts provider on default, and always honors repeated user renames', async () => {
    const space = registry.getOrCreate('char-title-sync')
    assert.equal(space.config.name, '全能助手')
    assert.equal(space.config.name_source, 'default')

    // 1. Truncated fallback title must NOT overwrite default name
    const r1 = await reconcileSessionTitle(space, { title: '你好我想问一下关于...', source: { kind: 'fallback' } }, registry)
    assert.equal(r1.updated, false)
    assert.equal(space.config.name, '全能助手')

    // 2. LLM provider title IS adopted when character is still default
    const r2 = await reconcileSessionTitle(space, { title: 'Azure 虚拟机代理管理', source: { kind: 'provider' } }, registry)
    assert.equal(r2.updated, true)
    assert.equal(space.config.name, 'Azure 虚拟机代理管理')
    assert.equal(space.config.name_source, 'auto')

    // 3. User renames the session in DSH sidebar -> ALWAYS wins and pins as 'user'
    const r3 = await reconcileSessionTitle(space, { title: '云运维专家', source: { kind: 'user' } }, registry)
    assert.equal(r3.updated, true)
    assert.equal(space.config.name, '云运维专家')
    assert.equal(space.config.name_source, 'user')

    // 4. Later provider title refresh MUST NOT overwrite user's custom name
    const r4 = await reconcileSessionTitle(space, { title: '某个自动标题', source: { kind: 'provider' } }, registry)
    assert.equal(r4.updated, false)
    assert.equal(space.config.name, '云运维专家')

    // 5. User renames the session a SECOND time -> immediately updates again!
    const r5 = await reconcileSessionTitle(space, { title: '小云管家 v2', source: { kind: 'user' } }, registry)
    assert.equal(r5.updated, true)
    assert.equal(space.config.name, '小云管家 v2')
    assert.equal(space.config.name_source, 'user')
  })
})
