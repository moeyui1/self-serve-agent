import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CharacterRegistry } from '../src/character/registry.js'
import { runAssociativeRecall } from '../src/cognition/recall.js'
import {
  assessConsolidationNeed,
  consolidateSessionSlice,
  consolidateWorkerSettlement,
  selectSafeCandidateCutSeq,
} from '../src/cognition/consolidator.js'
import { runDeepSleep } from '../src/cognition/deep-sleep.js'

/** Build a lightweight mock `ctx.llm` that serves scripted JSON replies in FIFO order. */
function createMockLlm(responses) {
  let idx = 0
  const calls = []
  return {
    calls,
    stream(options) {
      calls.push(options)
      const reply = responses[Math.min(idx, responses.length - 1)]
      idx += 1
      const text = typeof reply === 'string' ? reply : JSON.stringify(reply)
      return (async function* () {
        yield { type: 'text-delta', delta: text }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

/** Build a lightweight mock DSH Session + Agent for testing consolidation & recall. */
function createMockAgent(sessionId, events) {
  const session = {
    id: sessionId,
    seq: events.length,
    surface: {
      nodes: events
        .filter(e => ['system/message', 'user/message', 'assistant/message', 'tool/result'].includes(e.type))
        .map(e => e.seq),
    },
    eventAt: seq => events[Number(seq)],
    requestHeader: () => ({ config: { provider: 'mock', model: 'mock-model' } }),
    deriveMessages: () => events
      .filter(e => e.type === 'user/message' || e.type === 'assistant/message')
      .map(e => ({ role: e.type === 'user/message' ? 'user' : 'assistant', content: e.data.content })),
  }
  return {
    id: sessionId,
    status: 'idle',
    options: { provider: 'mock', model: 'mock-model' },
    model: { current: () => ({ provider: 'mock', model: 'mock-model' }) },
    session,
  }
}

describe('Associative Recall, Background Consolidation & Deep Sleep', () => {
  let rootDir
  /** @type {CharacterRegistry} */
  let registry

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'ssa-cog-'))
    registry = new CharacterRegistry(rootDir)
  })

  afterEach(() => {
    registry.disposeAll()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('runs two-stage Associative Recall (query expansion -> SQLite -> rerank -> inject)', async () => {
    const space = registry.getOrCreate('char-recall')
    const chairMem = await space.upsertMemory({
      id: 'ep_chair_01',
      kind: 'episode',
      title: '人体工学椅调研结论',
      body: '对比了 Herman Miller Aeron 和 Okamura Contessa，最终决定等双十一买 Aeron Remastered。',
      entities: ['Aeron', 'Herman Miller'],
      importance: 'high',
    })
    await space.upsertMemory({
      id: 'fact_unrelated',
      kind: 'fact',
      title: 'Python 虚拟环境路径',
      body: '平时用 uv 管理 Python 虚拟环境。',
    })
    await space.upsertWorkerRecord({
      worker_name: 'ergonomic-chair-research',
      child_session_id: 'child-123',
      topic: '人体工学椅选购对比',
      cwd: 'D:/notes',
      status: 'dormant',
      last_summary: '已整理 Aeron 与 Contessa 价格对比表',
    })

    const mockLlm = createMockLlm([
      // Stage 1: query expansion
      {
        need_recall: true,
        queries: ['人体工学椅', 'Aeron'],
        entities: ['Aeron'],
        kinds: [],
        include_historical: false,
        check_raw_session_logs: false,
      },
      // Stage 3: rerank
      {
        selected: [{ id: chairMem.record.id, character_id: 'char-recall', why: '用户正在回想上次确定要买的椅子型号' }],
        selected_workers: [{ worker_name: 'ergonomic-chair-research', why: '历史调研工位保存了详细对比表' }],
      },
    ])

    const agent = createMockAgent('char-recall', [])
    const result = await runAssociativeRecall({
      space,
      registry,
      llm: mockLlm,
      agent,
      incomingMessages: [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '上次说要买的那款椅子叫啥来着？' }] }],
    })

    assert.ok(result.blockText)
    assert.match(result.blockText, /<recalled-memories>/)
    assert.match(result.blockText, /ep_chair_01/)
    assert.match(result.blockText, /ergonomic-chair-research/)
    assert.deepEqual(result.selectedIds, ['ep_chair_01'])
    assert.deepEqual(result.selectedWorkers, ['ergonomic-chair-research'])
    assert.equal(space.getMemory('ep_chair_01').recall_count, 1)
  })

  it('consolidates conversation slices with topic boundaries, conflict resolution, and tool-pair safety', async () => {
    const space = registry.getOrCreate('char-cons')
    await space.updateCharacter({
      patch: {
        memory: {
          consolidation: { hotTailTurns: 2, minTurns: 2, minTokens: 10 },
        },
      },
    })

    // Seed an existing fact to verify SUPERSEDE during consolidation
    const oldDb = await space.upsertMemory({
      id: 'fact_db_old',
      kind: 'fact',
      title: '项目数据库选型',
      body: '早期考虑使用 PostgreSQL 存储本地记忆。',
      entities: ['self-serve-agent'],
    })

    const events = [
      { seq: 0, type: 'system/message', data: { role: 'system', content: [{ type: 'text', text: 'sys' }] } },
      // Turn 1 (closed topic A)
      { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我们把记忆索引数据库改成 SQLite FTS5，别用 PostgreSQL 了。' }] } },
      { seq: 2, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'read' }] } },
      { seq: 3, type: 'tool/result', data: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'ok' }] } },
      { seq: 4, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: '好的，已改为 node:sqlite FTS5。' }] } },
      // Turn 2 (closed topic B)
      { seq: 5, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '下周记得提醒我买京都机票。' }] } },
      { seq: 6, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: '记下了，下周提醒你订京都机票。' }] } },
      // Turn 3 & 4 (hot tail protected)
      { seq: 7, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '现在我们聊聊今天的晚饭。' }] } },
      { seq: 8, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: '想吃点什么？' }] } },
      { seq: 9, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '寿司不错。' }] } },
      { seq: 10, type: 'assistant/message', data: { role: 'assistant', content: [{ type: 'text', text: '好主意！' }] } },
    ]

    const agent = createMockAgent('char-cons', events)

    // Verify tool-pair safety: forcing cut at seq=2 (mid tool-call) must snap back to seq=1
    const safeMidTool = selectSafeCandidateCutSeq(agent.session, 0, { forceUpToSeq: 2 })
    assert.equal(safeMidTool, 1)

    const need = assessConsolidationNeed(space, agent.session)
    assert.equal(need.eligible, true)
    assert.equal(need.candidateCutSeq, 6)

    const mockLlm = createMockLlm([
      // Pass 1 & 2: extraction
      {
        actual_cut_seq: 6,
        episodes: [
          {
            title: '确定改用 SQLite FTS5 作为记忆索引',
            summary: '决定放弃 PostgreSQL，改用内置 node:sqlite FTS5。',
            body: '用户明确指定用 SQLite FTS5 替代 PostgreSQL，以降低部署复杂度。',
            importance: 'high',
            tags: ['sqlite', 'memory'],
            entities: ['self-serve-agent'],
            seq_start: 1,
            seq_end: 4,
          },
        ],
        knowledge_candidates: [
          {
            kind: 'fact',
            title: '项目数据库选型：SQLite FTS5',
            body: '记忆索引改用 Node 内置 SQLite FTS5，不再使用 PostgreSQL。',
            importance: 'high',
            confidence: 1.0,
            entities: ['self-serve-agent'],
            seq_start: 1,
            seq_end: 4,
          },
        ],
        loop_ops: [
          {
            action: 'open',
            title: '下周提醒买京都机票',
            body: '用户要求下周提醒预订京都机票。',
            importance: 'medium',
            seq_start: 5,
            seq_end: 6,
          },
        ],
      },
      // Pass 3: reconciliation (SUPERSEDE old PostgreSQL fact)
      {
        decisions: [
          {
            candidate_index: 0,
            action: 'SUPERSEDE',
            target_id: oldDb.record.id,
            merged_title: '项目数据库选型：SQLite FTS5',
            merged_body: '记忆索引已正式改为 Node 内置 SQLite FTS5，取代原 PostgreSQL 方案。',
            reason: '数据库方案变更',
          },
        ],
      },
    ])

    const res = await consolidateSessionSlice({ space, llm: mockLlm, agent })
    assert.equal(res.consolidated, true)
    assert.equal(res.cutSeq, 6)
    assert.equal(res.createdEpisodes.length, 1)
    assert.equal(res.knowledgeActions[0].action, 'SUPERSEDE')
    assert.equal(res.loopActions[0].action, 'opened')

    assert.equal(space.state.last_consolidated_seq, 6)
    assert.equal(space.getMemory(oldDb.record.id).status, 'superseded')
    const activeLoops = space.index.listMemories({ kinds: ['loop'], statuses: ['active'] })
    assert.equal(activeLoops.length, 1)
    assert.match(activeLoops[0].title, /京都机票/)
  })

  it('distills worker settlement output and runs Deep Sleep forgetting + promotion', async () => {
    const space = registry.getOrCreate('char-sleep')
    await space.upsertWorkerRecord({
      worker_name: 'proj-web',
      child_session_id: 'worker-sess-1',
      topic: '前端暗色主题改造',
      cwd: 'D:/work/web',
      status: 'active',
    })

    const workerLlm = createMockLlm([
      {
        worker_summary: '完成暗色主题 Token 切换并通过单测。',
        knowledge_candidates: [
          {
            kind: 'project',
            title: 'Web 项目主题系统',
            body: '使用 --dsw-alias-* CSS 变量实现明暗主题切换。',
            importance: 'high',
            confidence: 0.9,
            entities: ['Web'],
          },
        ],
        episode: {
          should_record: true,
          title: '完成暗色主题切换改造',
          summary: '工位 proj-web 完成了明暗主题改造并验证通过。',
          body: '修改 theme.css，全部单测通过。',
          importance: 'medium',
        },
      },
    ])

    const agent = createMockAgent('char-sleep', [])
    const wRes = await consolidateWorkerSettlement({
      space,
      llm: workerLlm,
      parentAgent: agent,
      workerName: 'proj-web',
      childSessionId: 'worker-sess-1',
      outputText: 'Finished dark mode refactor using --dsw-alias-* tokens and verified all tests pass.',
    })
    assert.equal(wRes.updatedWorker, true)
    assert.equal(wRes.knowledgeCount, 1)
    assert.ok(wRes.episodeId)
    assert.equal(space.index.getWorker('proj-web').status, 'dormant')

    // Seed a very old low-importance memory to test forgetting curve
    const staleDate = new Date(Date.now() - 45 * 86_400_000).toISOString()
    const stale = await space.upsertMemory({
      id: 'fact_stale_weather',
      kind: 'fact',
      title: '某天临时天气',
      body: '45天前下过小雨。',
      importance: 'low',
      created_at: staleDate,
      updated_at: staleDate,
    })
    // Backdate updated_at directly in SQLite to simulate untouched 45d-old entry
    space.index.open().prepare('UPDATE memories SET updated_at = ?, last_recalled_at = NULL WHERE id = ?')
      .run(staleDate, stale.record.id)

    // Add a second episode so deep sleep runs reflection too
    await space.upsertMemory({
      kind: 'episode',
      title: '再次强调不要跳过测试',
      body: '用户再次强调每次改动都要跑单元测试。',
      importance: 'medium',
    })

    const sleepLlm = createMockLlm([
      {
        promotions: [
          {
            kind: 'rule',
            title: '每次改动后必须验证测试',
            body: '跨多个情景观察到用户高度重视自动化测试验证。',
            importance: 'high',
            confidence: 0.9,
          },
        ],
        merges: [],
      },
    ])

    const sleepRes = await runDeepSleep({ space, llm: sleepLlm, agent })
    assert.equal(sleepRes.promoted, 1)
    assert.equal(sleepRes.archivedStale, 1)
    assert.equal(space.getMemory('fact_stale_weather').status, 'archived')
    const rules = space.index.listMemories({ kinds: ['rule'], statuses: ['active'] })
    assert.equal(rules.length, 1)
    assert.match(rules[0].title, /测试/)
  })
})
