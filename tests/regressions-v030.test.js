import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CharacterRegistry } from '../src/character/registry.js'
import { buildSliceTranscript, consolidateSessionSlice, selectSafeCandidateCutSeq } from '../src/cognition/consolidator.js'
import { extractEventContent, resolveCognitiveRoute, callCognitiveJson } from '../src/cognition/llm-json.js'
import { isTrivialAcknowledgement, runAssociativeRecall } from '../src/cognition/recall.js'

describe('Field-Audit Regression Tests (P0 & P1 fixes for v0.3.0)', () => {
  let rootDir
  /** @type {CharacterRegistry} */
  let registry

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'ssa-reg-'))
    registry = new CharacterRegistry(rootDir)
  })

  afterEach(() => {
    registry.disposeAll()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('P0-4: never writes "undefined-" into memory card filenames when id is omitted', async () => {
    const space = registry.getOrCreate('char-filename')
    const res = await space.upsertMemory({
      kind: 'fact',
      title: '测试规范文件名',
      body: '应该包含自动生成的真实 ID，而不是 undefined。',
    })
    assert.ok(!res.record.filePath.includes('undefined-'), `Unexpected filename: ${res.record.filePath}`)
    assert.ok(res.record.filePath.includes(res.record.id), `Filename should contain id ${res.record.id}: ${res.record.filePath}`)
  })

  it('P0-1: reads real DSH assistant/message (data.message.content) and ignores noisy context messages in buildSliceTranscript', () => {
    const events = [
      { seq: 0, type: 'system/message', data: { message: { role: 'system', content: [{ type: 'text', text: 'sys' }] } } },
      { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '锅炉供水温度调多少？' }] } },
      { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<system-reminder>huge working memory</system-reminder>' }] } },
      { seq: 3, type: 'user/message', data: { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled...' }] } },
      {
        seq: 4,
        type: 'assistant/message',
        data: {
          turn: 1,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '建议先把非冷凝炉供水温度设在 52°C 观察。' }] },
        },
      },
    ]
    const mockSession = { seq: events.length, eventAt: s => events[Number(s)] }
    assert.ok(extractEventContent(events[4]))
    const slice = buildSliceTranscript(mockSession, 0, 4)
    assert.match(slice.transcript, /USER: 锅炉供水温度调多少/)
    assert.match(slice.transcript, /ASSISTANT: 建议先把非冷凝炉供水温度设在 52°C/)
    assert.ok(!slice.transcript.includes('huge working memory'), 'runtime-context must be excluded')
    assert.ok(!slice.transcript.includes('Time sampled'), 'time-context must be excluded')
  })

  it('P0-2: selectSafeCandidateCutSeq handles non-monotonic surface.nodes after prior compaction checkpoint', () => {
    // Simulates surface after compaction #1 replaced early nodes with checkpoint seq 2158 at index 1
    const bySeq = new Map([
      [0, { seq: 0, type: 'system/message', data: {} }],
      [2158, { seq: 2158, type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'prior checkpoint' }] } }],
      [1201, { seq: 1201, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'turn A' }] } }],
      [1202, { seq: 1202, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'reply A' }] } } }],
      [1203, { seq: 1203, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'turn B' }] } }],
      [1204, { seq: 1204, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'reply B' }] } } }],
    ])
    const mockSession = {
      seq: 2159,
      surface: { nodes: [0, 2158, 1201, 1202, 1203, 1204] },
      eventAt: s => bySeq.get(Number(s)),
    }
    const cut = selectSafeCandidateCutSeq(mockSession, 1)
    assert.equal(cut, 1202)
    const forced = selectSafeCandidateCutSeq(mockSession, 0, { forceUpToSeq: 1202 })
    assert.equal(forced, 1202)
  })

  it('P0-3: callCognitiveJson selects lowest supported reasoningEffort and consolidator chunks huge backlogs', async () => {
    const capturedOpts = []
    const mockLlm = {
      async resolveModelInfo() {
        return {
          provider: 'copilot',
          id: 'gemini-4-neon',
          name: 'Gemini',
          reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }] },
        }
      },
      stream(opts) {
        capturedOpts.push(opts)
        return (async function* () {
          const reply = opts.system.includes('Conflict-Resolution')
            ? JSON.stringify({ decisions: [] })
            : JSON.stringify({ actual_cut_seq: 999, episodes: [], knowledge_candidates: [], loop_ops: [] })
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'finish', reason: { kind: 'completed' } }
        })()
      },
    }

    await callCognitiveJson(mockLlm, {
      route: { provider: 'copilot', model: 'gemini-4-neon' },
      system: 'test',
      user: 'hello',
    })
    assert.equal(capturedOpts[0].reasoningEffort, 'low')

    // Multi-chunk consolidation test
    const space = registry.getOrCreate('char-chunk')
    const events = [{ seq: 0, type: 'system/message', data: {} }]
    for (let i = 1; i <= 12; i += 1) {
      events.push({
        seq: events.length,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第 ${i} 轮讨论：${'详细背景内容与测试数据。'.repeat(25)}` }] },
      })
      events.push({
        seq: events.length,
        type: 'assistant/message',
        data: { message: { content: [{ type: 'text', text: `第 ${i} 轮回复：${'完整分析结论与建议方案。'.repeat(25)}` }] } },
      })
    }
    const agent = {
      id: 'char-chunk',
      options: { provider: 'copilot', model: 'gemini-4-neon' },
      model: { current: () => ({ provider: 'copilot', model: 'gemini-4-neon' }) },
      session: {
        id: 'char-chunk',
        seq: events.length,
        surface: { nodes: events.map(e => e.seq) },
        eventAt: s => events[Number(s)],
        requestHeader: () => ({ config: { provider: 'copilot', model: 'gemini-4-neon' } }),
      },
    }
    const res = await consolidateSessionSlice({
      space,
      llm: mockLlm,
      agent,
      fromSeq: 1,
      toSeq: events.length - 1,
      forceCut: true,
      maxChunkTokens: 800,
      maxChunks: 10,
    })
    assert.equal(res.consolidated, true)
    assert.ok(res.chunksProcessed >= 2, `Expected multi-chunk processing, got ${res.chunksProcessed}`)
    assert.equal(space.state.last_consolidated_seq, events.length - 1)
  })

  it('P1-5: recall skips trivial acknowledgements, L1-resident cards, recent-turn cooldowns, and external cards on fallback', async () => {
    assert.equal(isTrivialAcknowledgement('要的'), true)
    assert.equal(isTrivialAcknowledgement('好的！'), true)
    assert.equal(isTrivialAcknowledgement('ok'), true)
    assert.equal(isTrivialAcknowledgement('帮我看看锅炉供水温度'), false)

    const spaceA = registry.getOrCreate('char-boiler')
    const spaceB = registry.getOrCreate('char-openwrt')
    await spaceA.updateCharacter({ patch: { memory: { readableCharacterIds: ['char-openwrt'] } } })

    // Rule card -> appears directly in L1 working-memory.md
    const l1Rule = await spaceA.upsertMemory({
      kind: 'rule',
      title: '壁挂炉安全阈值规则',
      body: '壁挂炉供水温度绝不超过 65°C。',
      importance: 'high',
    })
    // Fact card -> NOT in L1 working-memory.md (facts are L3 only)
    const l3Fact = await spaceA.upsertMemory({
      kind: 'fact',
      title: '壁挂炉冷凝回水温度实测',
      body: '实测壁挂炉回水温度低于 45°C 会产生冷凝水。',
      importance: 'medium',
    })
    // External card in OpenWrt
    await spaceB.upsertMemory({
      kind: 'rule',
      title: 'OpenWrt 温度告警规则',
      body: '路由器温度告警阈值与 QoS 规则。',
      importance: 'high',
    })

    const failingLlm = {
      stream() {
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        })()
      },
    }
    const agent = {
      id: 'char-boiler',
      options: { provider: 'mock', model: 'mock' },
      session: { id: 'char-boiler', deriveMessages: () => [] },
    }

    // 1. Trivial message -> skipped completely
    const triv = await runAssociativeRecall({
      space: spaceA,
      registry,
      llm: failingLlm,
      agent,
      incomingMessages: [{ role: 'user', content: [{ type: 'text', text: '要的' }] }],
    })
    assert.equal(triv.blockText, null)

    // 2. Fallback mode -> skips L1-resident rule AND excludes external OpenWrt rule, keeps L3 fact
    const first = await runAssociativeRecall({
      space: spaceA,
      registry,
      llm: failingLlm,
      agent,
      incomingMessages: [{ role: 'user', content: [{ type: 'text', text: '壁挂炉冷凝回水温度和规则怎么看？' }] }],
    })
    assert.ok(first.selectedIds.includes(l3Fact.record.id), 'L3 fact should be recalled')
    assert.ok(!first.selectedIds.includes(l1Rule.record.id), 'L1-resident rule must NOT be redundantly recalled')
    assert.ok(!first.blockText.includes('OpenWrt'), 'External character must NOT bleed in un-reranked fallback')
    assert.equal(first.degraded, true)
    assert.ok(spaceA.listActivity({ type: 'error' }).length >= 1, 'Recall LLM failure must be logged to activity.jsonl')

    // 3. Immediately next turn with same fact in cooldown -> deduplicated!
    const second = await runAssociativeRecall({
      space: spaceA,
      registry,
      llm: failingLlm,
      agent,
      recentlyRecalledIds: new Set(first.selectedIds),
      incomingMessages: [{ role: 'user', content: [{ type: 'text', text: '壁挂炉冷凝回水温度再确认一下' }] }],
    })
    assert.ok(!second.selectedIds.includes(l3Fact.record.id), 'Recently recalled card must respect cooldown')
  })

  it('P1-6: resolveCognitiveRoute persists & restores last_model_route and falls back to agentDefaultModel', () => {
    const space = registry.getOrCreate('char-offline')
    // Fallback to DSH default model when completely offline with no prior route
    const mockCtx = {
      get: name => name === 'agentDefaultModel'
        ? { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) }
        : undefined,
    }
    const defRoute = resolveCognitiveRoute(space, undefined, undefined, mockCtx)
    assert.deepEqual(defRoute, { provider: 'deepseek', model: 'deepseek-chat' })

    // Persist conversation model route -> survives offline reload
    space.recordModelRoute({ provider: 'github-copilot', model: 'gemini-4-neon' })
    const route = resolveCognitiveRoute(space, undefined, undefined, mockCtx)
    assert.deepEqual(route, { provider: 'github-copilot', model: 'gemini-4-neon' })
  })
})
