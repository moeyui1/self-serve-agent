import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CharacterRegistry } from '../src/character/registry.js'
import {
  buildTimeGapNotice,
  computeElapsedSinceLastTurn,
  formatDurationHuman,
  isLongTimeGap,
} from '../src/cognition/time-gap.js'
import {
  assessConsolidationNeed,
  buildSliceTranscript,
  selectSafeCandidateCutSeq,
} from '../src/cognition/consolidator.js'
import { runAssociativeRecall } from '../src/cognition/recall.js'

const HOUR = 3_600_000

describe('Time-Gap & Topic-Continuity Awareness (v0.5.0, default 6h)', () => {
  let rootDir
  /** @type {CharacterRegistry} */
  let registry

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'ssa-gap-'))
    registry = new CharacterRegistry(rootDir)
  })

  afterEach(() => {
    registry.disposeAll()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('formats durations, detects 6h threshold, and builds balanced notice covering both new topics and time-dependent follow-ups', () => {
    assert.equal(formatDurationHuman(35 * 60_000), '35m')
    assert.equal(formatDurationHuman(6 * HOUR + 15 * 60_000), '6h 15m')
    assert.equal(formatDurationHuman(28 * HOUR), '1d 4h')
    assert.equal(isLongTimeGap(5.5 * HOUR, 6), false)
    assert.equal(isLongTimeGap(6 * HOUR, 6), true)

    const notice = buildTimeGapNotice(14 * HOUR + 20 * 60_000)
    assert.match(notice, /<time-gap-notice>/)
    assert.match(notice, /14h 20m/)
    assert.match(notice, /new or unrelated topic/i)
    assert.match(notice, /time-dependent/i)
  })

  it('inserts [TIME GAP] markers into consolidator transcripts for pauses >= 2h', () => {
    const base = Date.parse('2026-12-18T22:00:00+08:00')
    const events = [
      { seq: 0, time: base, type: 'system/message', data: {} },
      { seq: 1, time: base + 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '把锅炉调到 55 度，先观察一晚。' }] } },
      { seq: 2, time: base + 5000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的，明早我们再看室温和耗气量。' }] } } },
      { seq: 3, time: base + 11 * HOUR, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '早安，昨晚观察结果如何？' }] } },
    ]
    const session = { seq: events.length, surface: { nodes: [0, 1, 2, 3] }, eventAt: s => events[Number(s)] }
    const slice = buildSliceTranscript(session, 1, 3)
    assert.match(slice.transcript, /--- \[TIME GAP: 10h 59m \| resumed at 2026-12-19 09:00\] ---/)
    const gapInfo = computeElapsedSinceLastTurn(session, base + 18 * HOUR)
    assert.equal(gapInfo.formatted, '7h')
  })

  it('treats turns older than topicBreakGapHours (6h) as cooled so short yesterday threads become eligible for consolidation', () => {
    const space = registry.getOrCreate('char-cool-tail')
    assert.equal(space.config.memory.consolidation.topicBreakGapHours, 6)

    const now = Date.parse('2026-12-19T10:00:00+08:00')
    const yesterday = now - 12 * HOUR
    const events = [
      { seq: 0, time: yesterday, type: 'system/message', data: {} },
      { seq: 1, time: yesterday + 1000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '昨晚讨论话题 1' }] } },
      { seq: 2, time: yesterday + 2000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '昨晚回复 1' }] } } },
      { seq: 3, time: yesterday + 3000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '昨晚讨论话题 2' }] } },
      { seq: 4, time: yesterday + 4000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '昨晚回复 2' }] } } },
      // Today: only 1 hot turn (total 3 turns < hotTailTurns=6!)
      { seq: 5, time: now - 5 * 60_000, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天换个新话题聊旅行' }] } },
      { seq: 6, time: now - 4 * 60_000, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '好的，想去哪里？' }] } } },
    ]
    const session = { seq: events.length, surface: { nodes: events.map(e => e.seq) }, eventAt: s => events[Number(s)] }

    // Without time decay, 3 turns < hotTailTurns (6) -> returns null
    assert.equal(selectSafeCandidateCutSeq(session, 6), null)

    // With 6h time decay, yesterday's 2 turns (seq 1..4) are cooled and immediately eligible while today's seq 5..6 remain hot!
    const cut = selectSafeCandidateCutSeq(session, 6, { hotTailMaxAgeMs: 6 * HOUR, nowMs: now })
    assert.equal(cut, 4)

    const assessment = assessConsolidationNeed(space, session, now)
    assert.equal(assessment.eligible, true)
    assert.equal(assessment.candidateCutSeq, 4)
  })

  it('passes explicit elapsed time label to recall prompts and bypasses stale cooldown after >= 6h gap', async () => {
    const space = registry.getOrCreate('char-gap-recall')
    const fact = await space.upsertMemory({
      kind: 'fact',
      title: '壁挂炉 55°C 夜间观察计划',
      body: '昨晚将供水温度调至 55°C，约定次日早起复查回水温差。',
      entities: ['壁挂炉'],
    })

    const seenPrompts = []
    const mockLlm = {
      stream(opts) {
        const userText = opts.messages[0].content[0].text
        seenPrompts.push(userText)
        const reply = opts.system.includes('cue generator')
          ? JSON.stringify({ need_recall: true, queries: ['壁挂炉 55°C 观察'], entities: ['壁挂炉'], kinds: [], include_historical: false, check_raw_session_logs: false })
          : JSON.stringify({ selected: [{ id: fact.record.id, character_id: 'char-gap-recall', why: '昨晚约定的观察任务' }], selected_workers: [] })
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: reply }
          yield { type: 'finish', reason: { kind: 'completed' } }
        })()
      },
    }
    const agent = {
      id: 'char-gap-recall',
      options: { provider: 'mock', model: 'mock' },
      session: {
        id: 'char-gap-recall',
        deriveMessages: () => [
          { role: 'user', content: [{ type: 'text', text: '把锅炉设到 55 度观察一晚' }] },
          { role: 'assistant', content: [{ type: 'text', text: '已记录，明早一起看数据。' }] },
        ],
      },
    }

    // Even though `fact.record.id` was in yesterday's cooldown set, a 12h gap resets cooldown AND annotates previous turn age!
    const res = await runAssociativeRecall({
      space,
      registry,
      llm: mockLlm,
      agent,
      recentlyRecalledIds: new Set([fact.record.id]),
      elapsedSinceLastTurnMs: 12 * HOUR,
      incomingMessages: [{ role: 'user', content: [{ type: 'text', text: '现在看看昨晚的效果怎么样？' }] }],
    })
    assert.ok(res.selectedIds.includes(fact.record.id), 'After 12h gap, cooldown must be cleared so follow-up recalls the card')
    assert.ok(seenPrompts[0].includes('Previous turn (12h ago'), 'Query expansion prompt must explicitly carry elapsed gap duration')
  })
})
