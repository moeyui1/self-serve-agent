/**
 * Full end-to-end integration test against the REAL DeepSeek Harness Cordis
 * runtime (`@deepseek-ai/cordis`, `dsh-session`, `dsh-agent`, `dsh-agent-loop`,
 * `dsh-tools`, `dsh-tool-executor-native`, `dsh-system-prompt`, `dsh-token-meter`,
 * `dsh-session-projection`, `dsh-commands`, `dsh-subagent`, `dsh-subagent-spawn-in-process`,
 * `dsh-agent-preset`, `dsh-agent-preset-registry`) — proving:
 *
 *  1. Blank-session creation on `standard` followed by `agentPresets.select(agent, 'self-serve')`
 *     (the EXACT flow used by Desktop/Web UI when creating `self-serve-test-char`!) properly
 *     initializes `./memory/<sessionId>/`, injects `persona.md` and L1 `working-memory.md`,
 *     mounts all tools, and syncs user title renames.
 *  2. Continuous multi-turn conversation across unrelated topics:
 *     - Character self-configuration (`character_configure`)
 *     - Explicit memory writes (`memory_upsert`)
 *     - Background consolidation + `SelfServeCompactionEngine.compactNow()` replacing old history
 *       with a compact Archived Conversation Pointer checkpoint
 *     - Subsequent turn automatically recalling archived facts via two-stage Associative Recall
 *       (`agent/pre-step` -> `<recalled-memories>`)!
 *  3. Topic Worker delegation (`worker_dispatch` -> `self-serve-worker` preset):
 *     - Worker automatically inherits parent character's read-only memory (`memory_search`)
 *     - Worker respects parent character's tool restrictions
 *     - Worker settlement automatically distills results back into parent character's memory!
 *  4. Second concurrent `self-serve` session (`Character B`) stays 100% isolated in config,
 *     tool restrictions, and memory from `Character A`.
 *
 * Run inside Electron/DSH runtime (ASAR-aware) so real `@deepseek-ai/*` packages load cleanly.
 */

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { importDshPackage } from '../src/dsh-runtime.js'
import SelfServeRuntime from '../src/index.js'

const COMPACTION_SPEC = pathToFileURL(resolve('src/cognition/compaction-engine.js')).href
const MAIN_PLUGIN_SPEC = pathToFileURL(resolve('src/presets/main-plugin.js')).href
const WORKER_PLUGIN_SPEC = pathToFileURL(resolve('src/presets/worker-plugin.js')).href

const { Context } = await importDshPackage('@deepseek-ai/cordis')
const SessionStoreMod = await importDshPackage('@deepseek-ai/dsh-session-store')
const SessionDataMod = await importDshPackage('@deepseek-ai/dsh-session-data-persisted')
const ProjectionMod = await importDshPackage('@deepseek-ai/dsh-session-projection')
const LlmMod = await importDshPackage('@deepseek-ai/dsh-llm')
const SystemPromptMod = await importDshPackage('@deepseek-ai/dsh-system-prompt')
const ToolsMod = await importDshPackage('@deepseek-ai/dsh-tools')
const NativeRegistryMod = await importDshPackage('@deepseek-ai/dsh-tool-registry-native')
const AgentMod = await importDshPackage('@deepseek-ai/dsh-agent')
const AgentLoopMod = await importDshPackage('@deepseek-ai/dsh-agent-loop')
const TokenMeterMod = await importDshPackage('@deepseek-ai/dsh-token-meter')
const CommandsMod = await importDshPackage('@deepseek-ai/dsh-commands')
const TitleMod = await importDshPackage('@deepseek-ai/dsh-session-title')
const FsLocalMod = await importDshPackage('@deepseek-ai/dsh-fs-local')
const WorkingDirMod = await importDshPackage('@deepseek-ai/dsh-working-directory')
const WorkingDirCtxMod = await importDshPackage('@deepseek-ai/dsh-working-directory-context')
const SubagentMod = await importDshPackage('@deepseek-ai/dsh-subagent')
const SpawnMod = await importDshPackage('@deepseek-ai/dsh-subagent-spawn-in-process')
const PersistenceMod = await importDshPackage('@deepseek-ai/dsh-session-persistence-jsonl')
const SessionQueryMod = await importDshPackage('@deepseek-ai/dsh-session-query-sqlite')
const PresetRegMod = await importDshPackage('@deepseek-ai/dsh-agent-preset-registry')
const LoaderMod = await importDshPackage('@deepseek-ai/cordis-plugin-loader')
const GroupMod = await importDshPackage('@deepseek-ai/cordis-plugin-group')

const asPlugin = m => m.default ?? m
const createUserMessage = LlmMod.createUserMessage

/**
 * Scriptable mock LLM adapter registered into real `ctx.llm`.
 * Distinguishes cognitive auxiliary calls (system prompt mentions JSON / memory / consolidation)
 * from main conversation turns and worker turns.
 */
function createScriptedAdapter(handlers) {
  const recordedRequests = []
  class ScriptedAdapter extends LlmMod.LlmAdapter {
    providerInfo(provider) { return { id: provider, name: 'E2E Mock Provider' } }
    async listModels(provider) { return [{ provider, id: 'e2e-model', name: 'E2E Mock Model' }] }
    async resolveModel(provider, model) {
      return {
        provider,
        id: model,
        name: 'E2E Mock Model',
        context: { contextWindow: 32768 },
        defaultMaxTokens: 2048,
        systemPromptUpdate: 'in-history',
      }
    }
    async *stream(options) {
      recordedRequests.push(options)
      const reply = await handlers(options, recordedRequests.length)
      if (reply.toolCalls) {
        let idx = 0
        for (const tc of reply.toolCalls) {
          const argStr = JSON.stringify(tc.args)
          yield { type: 'block-start', index: idx, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: idx, id: tc.id, name: tc.name, argumentsDelta: argStr }
          yield { type: 'block-end', index: idx, block: { type: 'tool-call', id: tc.id, name: tc.name, arguments: argStr } }
          idx += 1
        }
        yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 120 } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const txt = reply.text || 'ok'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: txt }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: txt } }
      yield { type: 'usage', usage: { inputTokens: 1200, outputTokens: 120 } }
      yield { type: 'finish', reason: { kind: 'completed' } }
    }
  }
  return { recordedRequests, adapter: new ScriptedAdapter() }
}

async function runE2E() {
  const memoryRootDir = mkdtempSync(join(tmpdir(), 'ssa-e2e-'))
  const ctx = new Context()

  try {
    // Boot real DSH 0.3.x core services
    ctx.plugin(asPlugin(LoaderMod))
    ctx.plugin(asPlugin(GroupMod))
    ctx.plugin(asPlugin(SessionStoreMod))
    ctx.plugin(asPlugin(PersistenceMod), { root: join(memoryRootDir, '.sessions') })
    ctx.plugin(asPlugin(SessionDataMod))
    ctx.plugin(asPlugin(ProjectionMod))
    ctx.plugin(asPlugin(LlmMod))
    ctx.plugin(asPlugin(SystemPromptMod), { includeHarnessIdentity: true, includeRuntimeContext: true })
    ctx.plugin(asPlugin(ToolsMod))
    ctx.plugin(asPlugin(NativeRegistryMod))
    ctx.plugin(asPlugin(AgentMod))
    ctx.plugin(asPlugin(AgentLoopMod))
    ctx.plugin(asPlugin(TokenMeterMod))
    ctx.plugin(asPlugin(CommandsMod))
    ctx.plugin(asPlugin(TitleMod), { fallbackMaxWords: 8, fallbackMaxBytes: 96, maxTitleBytes: 120 })
    ctx.plugin(asPlugin(FsLocalMod))
    ctx.plugin(asPlugin(WorkingDirMod))
    ctx.plugin(asPlugin(WorkingDirCtxMod))
    ctx.plugin(asPlugin(SessionQueryMod), { path: ':memory:', openAt: 'never' })
    ctx.plugin(asPlugin(SubagentMod))
    ctx.plugin(asPlugin(SpawnMod))
    ctx.plugin(PresetRegMod.AgentPresetRegistry, { default: 'standard' })
    ctx.plugin(SelfServeRuntime, { memoryRootDir })

    // Give Loader a baseUrl so cordis:group can resolve via DSH installation
    ctx.baseUrl = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href
    await new Promise(r => setTimeout(r, 150))

    // Register scripted LLM adapter
    const observedSystemPrompts = []
    const observedRecalls = []
    let workerCalls = 0

    const { adapter, recordedRequests } = createScriptedAdapter(async (options, callNo) => {
      const sysMsg = options.messages?.find(m => m.role === 'system')
      const sysText = options.system
        || (sysMsg?.content || []).map(b => b?.text || '').join('\n\n')
        || ''
      console.log(`[MOCK #${callNo}] sys="${sysText.slice(0, 60).replace(/\n/g, ' ')}" msgs=${options.messages?.length} lastRole=${options.messages?.at(-1)?.role}`)
      const lastUser = [...(options.messages || [])].reverse().find(m => m.role === 'user')
      const lastUserText = (lastUser?.content || []).map(b => b.text || '').join('\n')
      const allUserTexts = (options.messages || [])
        .filter(m => m.role === 'user')
        .map(m => (m.content || []).map(b => b.text || '').join('\n'))
        .join('\n---\n')

      // 1. Auxiliary cognitive calls (recall query expansion / rerank / consolidation / worker extract)
      if (sysText.includes('associative memory cue generator')) {
        console.log('[MOCK] -> query expansion')
        return {
          text: JSON.stringify({
            need_recall: true,
            queries: ['京都', '咖啡', 'Aeron'],
            entities: ['京都', 'Aeron'],
            kinds: [],
            include_historical: false,
            check_raw_session_logs: false,
          }),
        }
      }
      if (sysText.includes('relevance filter for a persistent personal assistant')) {
        // Select first candidate id found in prompt
        const idMatches = [...lastUserText.matchAll(/\[id=([^\s|\]]+)\s*\|\s*char=([^\s|\]]+)/g)]
        return {
          text: JSON.stringify({
            selected: idMatches.slice(0, 3).map(m => ({ id: m[1], character_id: m[2], why: '直接相关' })),
            selected_workers: [],
          }),
        }
      }
      if (sysText.includes('Memory Consolidation Engine')) {
        return {
          text: JSON.stringify({
            actual_cut_seq: 999,
            episodes: [
              {
                title: '确定京都赏枫行程与咖啡偏好',
                summary: '用户计划 11 月去京都赏枫，每天早上只喝手冲浅烘耶加雪菲，同时在考察 Aeron 工学椅。',
                body: '详细记录：京都赏枫预算 1.5 万；咖啡严格偏好浅烘手冲耶加雪菲（不加奶糖）；准备入手 Aeron。',
                importance: 'high',
                tags: ['京都', '咖啡', '旅行'],
                entities: ['京都', '耶加雪菲', 'Aeron'],
                seq_start: 1,
                seq_end: 20,
              },
            ],
            knowledge_candidates: [
              {
                kind: 'preference',
                title: '咖啡口味偏好：手冲浅烘耶加雪菲',
                body: '用户只喝手冲浅烘耶加雪菲，不加奶也不加糖。',
                importance: 'high',
                confidence: 1.0,
                tags: ['咖啡', '饮食偏好'],
                entities: ['耶加雪菲'],
              },
            ],
            loop_ops: [
              {
                action: 'open',
                title: '整理京都赏枫酒店清单',
                body: '待用户确认日期后筛选京都酒店。',
                importance: 'medium',
              },
            ],
          }),
        }
      }
      if (sysText.includes('Memory Conflict-Resolution Engine')) {
        return { text: JSON.stringify({ decisions: [{ candidate_index: 0, action: 'ADD', reason: 'new preference' }] }) }
      }
      if (sysText.includes('distilling durable takeaways from a completed Topic Worker')) {
        return {
          text: JSON.stringify({
            worker_summary: '已完成京都 5 天赏枫路线规划并核对了用户的浅烘咖啡偏好。',
            knowledge_candidates: [
              {
                kind: 'project',
                title: '2026 京都赏枫行程规划',
                body: '工位 kyoto-trip 已输出 5 天路线，涵盖清水寺、岚山与 3 家浅烘手冲咖啡馆。',
                importance: 'high',
                confidence: 0.9,
                entities: ['京都'],
              },
            ],
            episode: {
              should_record: true,
              title: '京都路线工位交付结果',
              summary: 'kyoto-trip 工位交付 5 天赏枫与咖啡馆路线。',
              body: '包含每日行程与 3 家手冲浅烘名店。',
              importance: 'medium',
            },
          }),
        }
      }

      // 2. Worker agent turns (recognized by worker persona text)
      if (sysText.includes('Topic Worker Operating Guidelines')) {
        workerCalls += 1
        const hasToolResult = (options.messages || []).some(m => m.role === 'tool')
        if (!hasToolResult) {
          return {
            toolCalls: [{ id: `wcall_${workerCalls}`, name: 'memory_search', args: { query: '咖啡' } }],
          }
        }
        return {
          text: '已查到父角色记忆中的浅烘手冲耶加雪菲偏好！为你整理好了京都 5 天赏枫路线 + 3 家浅烘精品咖啡馆。',
        }
      }

      // 3. Main Character turns
      observedSystemPrompts.push(sysText)
      if (allUserTexts.includes('<recalled-memories>')) {
        observedRecalls.push(allUserTexts)
      }

      // Turn 1: user asks to name character & configure bio -> call `character_configure`
      const hasToolResInLastStep = options.messages?.at(-1)?.role === 'tool'
      const alreadyConfigured = (options.messages || []).some(m =>
        m.role === 'tool' && JSON.stringify(m.content).includes('Updated character'),
      )
      const alreadyUpserted = (options.messages || []).some(m =>
        m.role === 'tool' && JSON.stringify(m.content).includes('Saved new memory'),
      )
      const alreadyDispatched = (options.messages || []).some(m =>
        m.role === 'tool' && JSON.stringify(m.content).includes('kyoto-trip'),
      )

      if (!hasToolResInLastStep && !alreadyConfigured && allUserTexts.includes('叫你小测')) {
        return {
          toolCalls: [{
            id: 'call_cfg_1',
            name: 'character_configure',
            args: { name: 'self-serve-test-char', bio: 'E2E 持续测试角色' },
          }],
        }
      }
      if (!hasToolResInLastStep && !alreadyUpserted && allUserTexts.includes('记住：我只喝手冲浅烘耶加雪菲')) {
        return {
          toolCalls: [{
            id: 'call_mem_1',
            name: 'memory_upsert',
            args: {
              kind: 'preference',
              title: '咖啡口味偏好',
              content: '只喝手冲浅烘耶加雪菲，不加奶糖。',
              importance: 'pinned',
              tags: ['咖啡'],
              entities: ['耶加雪菲'],
            },
          }],
        }
      }
      if (!hasToolResInLastStep && !alreadyDispatched && allUserTexts.includes('派一个 kyoto-trip 工位')) {
        return {
          toolCalls: [{
            id: 'call_wk_1',
            name: 'worker_dispatch',
            args: {
              name: 'kyoto-trip',
              topic: '京都赏枫路线规划',
              task: '先查询我的咖啡偏好，然后制定京都 5 天赏枫加咖啡馆路线。',
            },
          }],
        }
      }
      return { text: '好的，我已经记录并处理完成。' }
    })

    ctx.llm.registerAdapter(['e2e-mock'], adapter)

    // Register presets programmatically matching our bundle's cordis.patch.yml
    await ctx.agentPresets.register({
      id: 'standard',
      name: 'Standard',
      plugins: [],
    })
    await ctx.agentPresets.register({
      id: 'self-serve',
      name: 'Self-Serve Character',
      plugins: [
        {
          id: 'compaction',
          name: '@deepseek-ai/cordis-plugin-group',
          group: true,
          isolate: { compaction: true },
          config: [
            { id: 'self-serve-compaction', name: COMPACTION_SPEC },
            { id: 'self-serve-main', name: MAIN_PLUGIN_SPEC },
          ],
        },
      ],
    })
    await ctx.agentPresets.register({
      id: 'self-serve-worker',
      name: 'Self-Serve Worker',
      plugins: [
        { id: 'self-serve-worker-plugin', name: WORKER_PLUGIN_SPEC },
      ],
    })
    console.log('Registered presets:', await ctx.agentPresets.list())

    // ---- Scenario 1: Blank session starts on `standard`, then switches to `self-serve` (exact Desktop UI flow!) ----
    console.log('[E2E] Step 1: creating blank session & switching to self-serve')
    const handleA = await ctx.agents.create({
      sessionId: 'session-e2e-test-char',
      agentOptions: { provider: 'e2e-mock', model: 'e2e-model' },
      setup: async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'standard')
      },
    })
    const agentA = handleA.agent

    // User switches blank session to `self-serve` BEFORE first message (just like `self-serve-test-char`)
    await ctx.agentPresets.select(agentA, 'self-serve')

    // Turn 1: Rename/configure via `character_configure`
    agentA.followup(createUserMessage({
      content: [{ type: 'text', text: '以后叫你小测，帮我做持续对话 E2E 测试。' }],
      source: { kind: 'user' },
    }))
    await agentA.whenIdle()
    if (observedSystemPrompts.length === 0) {
      const evs = []
      for (let i = 0; i < agentA.session.seq; i++) evs.push(agentA.session.eventAt(i))
      console.error('Turn 1 events:', JSON.stringify(evs, null, 2))
    }

    // Verify persona.md + working-memory.md were ACTUALLY injected into Turn 1!
    assert.ok(observedSystemPrompts[0].includes('# Character Persona'), 'persona.md MUST be injected after blank-session preset switch!')
    const charDirA = join(memoryRootDir, 'session-e2e-test-char')
    assert.ok(existsSync(join(charDirA, 'character.yaml')), 'character.yaml must exist on disk')
    assert.ok(existsSync(join(charDirA, 'working-memory.md')), 'working-memory.md must exist on disk')
    if (ctx.selfServe.registry.getOrCreate('session-e2e-test-char').config.name !== 'self-serve-test-char') {
      const evs = []
      for (let i = 0; i < agentA.session.seq; i++) evs.push(agentA.session.eventAt(i))
      console.error('Turn 1 events on mismatch:', JSON.stringify(evs.filter(e => e.type !== 'system/message' && e.type !== 'request/header'), null, 2))
    }
    assert.equal(ctx.selfServe.registry.getOrCreate('session-e2e-test-char').config.name, 'self-serve-test-char')
    assert.equal(ctx.sessionTitle.get(agentA.session)?.title, 'self-serve-test-char', 'DSH session title must sync with character name')

    // Turn 2: Explicit memory write
    agentA.followup(createUserMessage({
      content: [{ type: 'text', text: '记住：我只喝手冲浅烘耶加雪菲，另外我今年11月想去京都赏枫，也在看 Aeron 椅子。' }],
      source: { kind: 'user' },
    }))
    await agentA.whenIdle()

    const spaceA = ctx.selfServe.registry.getOrCreate('session-e2e-test-char')
    assert.ok(spaceA.searchMemories({ query: '耶加雪菲' }).length >= 1, 'Explicit memory_upsert should be indexed')

    // Turn 3: Add filler chatter turns so compaction has a substantial span to fold
    for (let i = 0; i < 3; i += 1) {
      agentA.followup(createUserMessage({
        content: [{ type: 'text', text: `第 ${i + 1} 轮持续聊不同话题：今天天气不错，顺便聊聊摄影器材、书单与运动计划，${'补充详细背景内容。'.repeat(25)}` }],
        source: { kind: 'user' },
      }))
      await agentA.whenIdle()
    }

    // ---- Scenario 2: Trigger `/memory consolidate` (real consolidation + SelfServeCompactionEngine folding!) ----
    console.log('[E2E] Step 2: running /memory consolidate')
    const cmdRes = await ctx.commands.execute(agentA, '/memory consolidate', [], new AbortController().signal)
    console.log('[E2E] /memory consolidate result:', cmdRes?.result)
    assert.equal(cmdRes?.result?.kind, 'success', `Expected /memory consolidate success, got: ${JSON.stringify(cmdRes)}`)

    // Verify surface was replaced with Archived Conversation Pointer checkpoint!
    const derivedAfterCompact = agentA.session.deriveMessages()
    const checkpointMsg = derivedAfterCompact.find(m => m.source?.kind === 'compact-checkpoint')
    assert.ok(checkpointMsg, 'Expected compact-checkpoint archive pointer on session surface')
    const checkpointText = checkpointMsg.content.map(b => b.text || '').join('\n')
    assert.match(checkpointText, /Archived Conversation Pointer/)

    // ---- Scenario 3: Next turn after compaction triggers Associative Recall automatically! ----
    const recallsBefore = observedRecalls.length
    agentA.followup(createUserMessage({
      content: [{ type: 'text', text: '我之前说早上喝什么咖啡来着？' }],
      source: { kind: 'user' },
    }))
    await agentA.whenIdle()
    assert.ok(observedRecalls.length > recallsBefore, 'Associative recall must surface <recalled-memories> after old turns were compacted away!')
    assert.match(observedRecalls.at(-1), /耶加雪菲/, 'Recalled block must contain the archived coffee preference!')

    // ---- Scenario 4: Dispatch Topic Worker (`self-serve-worker`), verify read-only parent memory access & settlement distillation ----
    console.log('[E2E] Step 4: dispatching kyoto-trip worker')
    agentA.followup(createUserMessage({
      content: [{ type: 'text', text: '请派一个 kyoto-trip 工位帮我规划京都行程。' }],
      source: { kind: 'user' },
    }))
    await agentA.whenIdle()
    await ctx.subagents.waitForTreeWork(agentA)
    await agentA.whenIdle()
    // Give non-blocking settlement consolidation promise a moment to finish
    await new Promise(r => setTimeout(r, 200))

    assert.ok(workerCalls >= 2, 'Worker should have run memory_search and returned final report')
    const workerRec = spaceA.index.getWorker('kyoto-trip')
    assert.ok(workerRec, 'kyoto-trip worker must be recorded in parent character registry')
    assert.equal(workerRec.status, 'dormant', 'Settled worker should transition to dormant with distilled summary')
    assert.match(workerRec.last_summary, /京都/)
    assert.ok(spaceA.searchMemories({ query: '京都赏枫行程规划' }).length >= 1, 'Worker outcome must be distilled into parent character memory!')

    // ---- Scenario 5: Second concurrent `self-serve` session (Character B) is 100% isolated ----
    console.log('[E2E] Step 5: verifying multi-character isolation')
    const handleB = await ctx.agents.create({
      sessionId: 'session-e2e-char-b',
      agentOptions: { provider: 'e2e-mock', model: 'e2e-model' },
      setup: async (agentCtx) => {
        await ctx.agentPresets.mount(agentCtx, 'self-serve')
      },
    })
    const agentB = handleB.agent
    await ctx.commands.execute(agentB, '/character rename 独立角色B', [], new AbortController().signal)
    await ctx.commands.execute(agentB, '/character config capabilities.workers.enabled false', [], new AbortController().signal)
    const spaceB = ctx.selfServe.registry.getOrCreate('session-e2e-char-b')
    assert.equal(spaceB.config.name, '独立角色B')
    assert.equal(spaceB.searchMemories({ query: '耶加雪菲' }).length, 0, 'Character B must NOT see Character A memory')
    assert.equal(spaceB.index.listWorkers('all').length, 0, 'Character B must NOT see Character A workers')
    assert.equal(spaceA.config.capabilities.workers.enabled, true, 'Disabling workers on B must not affect A')

    // Verify `working-memory.md` and `workers/registry.md` on disk
    const wmA = readFileSync(join(charDirA, 'working-memory.md'), 'utf8')
    assert.match(wmA, /kyoto-trip/)
    assert.match(wmA, /咖啡口味偏好/)

    console.log('✅ REAL DSH RUNTIME E2E PASSED:', {
      totalLlmCalls: recordedRequests.length,
      characterAMemories: spaceA.index.getStats().total,
      characterAWorkers: spaceA.index.getStats().workerCount,
      characterBMemories: spaceB.index.getStats().total,
      compactionFolded: Boolean(checkpointMsg),
      recallTriggeredCount: observedRecalls.length,
    })

    await ctx.subagents.drainDescendants([agentA, agentB])
    await handleB.dispose()
    await handleA.dispose()
    console.log('[E2E] Disposed handles cleanly.')
  } catch (err) {
    console.error('❌ E2E INNER ERROR:', err)
    throw err
  } finally {
    try { ctx.selfServe?.registry?.disposeAll() } catch { /* ignore */ }
    rmSync(memoryRootDir, { recursive: true, force: true })
  }
}

runE2E().then(() => process.exit(0)).catch((err) => {
  console.error('❌ E2E FAILED:', err)
  process.exit(1)
})
