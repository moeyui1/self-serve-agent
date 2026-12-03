import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseYaml, stringifyYaml, parseFrontmatter, stringifyFrontmatter } from '../src/memory/frontmatter.js'
import { tokenizeForFts, buildFtsMatchQuery } from '../src/memory/tokenizer.js'
import { CharacterRegistry } from '../src/character/registry.js'
import { computeMainDeniedTools, computeWorkerDeniedTools } from '../src/character/defaults.js'
import { renderWorkingMemoryPromptContext } from '../src/memory/working-memory.js'

describe('Frontmatter & YAML serializer', () => {
  it('round-trips nested objects, arrays of objects, and multiline strings', () => {
    const sample = {
      id: 'ep_001',
      title: '设计评审: 单会话自维护',
      confidence: 0.95,
      enabled: true,
      tags: ['dsh', '记忆系统', 'agent'],
      nested: {
        a: 1,
        b: false,
        emptyArr: [],
      },
      source_refs: [
        { session_id: 'sess-1', seq_start: 1, seq_end: 24 },
        { session_id: 'sess-2', seq_start: 5, seq_end: 10 },
      ],
    }
    const yaml = stringifyYaml(sample)
    const parsed = parseYaml(yaml)
    assert.deepEqual(parsed, sample)
  })

  it('parses and formats Markdown frontmatter tolerantly', () => {
    const md = stringifyFrontmatter({ id: 'fact_1', kind: 'fact', tags: ['a', 'b'] }, '# Title\nHello world')
    const parsed = parseFrontmatter(md)
    assert.equal(parsed.hasFrontmatter, true)
    assert.equal(parsed.frontmatter.id, 'fact_1')
    assert.deepEqual(parsed.frontmatter.tags, ['a', 'b'])
    assert.match(parsed.body, /Hello world/)

    const malformed = '---\nid: broken\nno closing fence'
    const res = parseFrontmatter(malformed)
    assert.equal(res.hasFrontmatter, false)
    assert.ok(res.parseWarning)
  })
})

describe('CJK/English hybrid FTS5 tokenizer', () => {
  it('emits overlapping CJK bigrams and lowercased ASCII words', () => {
    const tokens = tokenizeForFts('DeepSeek Harness 单会话记忆管理 v2.1').split(' ')
    assert.ok(tokens.includes('deepseek'))
    assert.ok(tokens.includes('单会'))
    assert.ok(tokens.includes('会话'))
    assert.ok(tokens.includes('记忆'))
    assert.ok(tokens.includes('v2'))

    const matchQuery = buildFtsMatchQuery('单会话 "OR" 记忆')
    assert.ok(matchQuery.includes('"单会"'))
    assert.ok(matchQuery.includes('"记忆"'))
  })
})

describe('CharacterRegistry & per-session isolation (Session = Character)', () => {
  let rootDir
  /** @type {CharacterRegistry} */
  let registry

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'ssa-mem-'))
    registry = new CharacterRegistry(rootDir)
  })

  afterEach(() => {
    registry.disposeAll()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('creates isolated CharacterSpaces per top-level sessionId with independent configs & memories', async () => {
    const charA = registry.getOrCreate('session-alice')
    const charB = registry.getOrCreate('session-bob')

    await charA.updateCharacter({
      patch: {
        name: '全能管家 Alice',
        capabilities: { workers: { enabled: true } },
      },
    })
    await charB.updateCharacter({
      patch: {
        name: '纯聊天伙伴 Bob',
        capabilities: { workers: { enabled: false }, main: { webSearch: false } },
        memory: { categories: ['profile', 'preference', 'episode'] },
      },
    })

    await charA.upsertMemory({
      kind: 'project',
      title: '自维护 Agent 架构',
      body: '采用 Markdown 真源 + SQLite FTS5 派生索引，支持多角色隔离。',
      entities: ['self-serve-agent'],
      tags: ['architecture', 'sqlite'],
      importance: 'high',
    })

    await charB.upsertMemory({
      kind: 'preference',
      title: '喜欢简洁回答',
      body: '用户偏好先给结论，不要长篇大论。',
      importance: 'pinned',
    })

    // Isolation check: Alice cannot see Bob's memories and vice versa
    const hitsA = charA.searchMemories({ query: '简洁回答' })
    assert.equal(hitsA.length, 0)

    const hitsB = charB.searchMemories({ query: 'SQLite 架构' })
    assert.equal(hitsB.length, 0)

    // Own Chinese hybrid FTS5 search succeeds
    const ownA = charA.searchMemories({ query: '多角色隔离' })
    assert.equal(ownA.length, 1)
    assert.equal(ownA[0].memory.title, '自维护 Agent 架构')

    // Cross-character read denied by default, allowed once whitelisted
    assert.throws(() => registry.resolveReadableSpace('session-alice', 'session-bob'), /Access denied/)
    await charA.updateCharacter({ patch: { memory: { readableCharacterIds: ['session-bob'] } } })
    const resolved = registry.resolveReadableSpace('session-alice', 'session-bob')
    assert.equal(resolved.isExternal, true)
    assert.equal(resolved.space.searchMemories({ query: '简洁回答' }).length, 1)

    // Tool restrictions differ per character
    const allMainTools = ['read', 'read_image', 'web_search', 'web_fetch', 'worker_dispatch', 'send_message', 'memory_search']
    assert.deepEqual(computeMainDeniedTools(charA.config, allMainTools), [])
    const bobDenied = computeMainDeniedTools(charB.config, allMainTools)
    assert.ok(bobDenied.includes('web_search'))
    assert.ok(bobDenied.includes('worker_dispatch'))
    assert.ok(bobDenied.includes('send_message'))
    assert.ok(!bobDenied.includes('memory_search'))

    // Worker tool restrictions honor parent character config
    const workerTools = ['read', 'write', 'pwsh', 'web_search', 'memory_search']
    await charA.updateCharacter({ patch: { capabilities: { workers: { tools: { shell: false } } } } })
    assert.deepEqual(computeWorkerDeniedTools(charA.config, workerTools), ['pwsh'])
  })

  it('detects manual human edits to Markdown files & protects pinned cards from automated overwrites', async () => {
    const space = registry.getOrCreate('session-human-edit')
    const created = await space.upsertMemory({
      id: 'rule_pinned_1',
      kind: 'rule',
      title: '设计阶段不要写代码',
      body: '用户明确要求先完成设计讨论。',
      importance: 'pinned',
    })

    // Automated consolidation attempt must NOT overwrite pinned card
    const autoAttempt = await space.upsertMemory({
      id: 'rule_pinned_1',
      kind: 'rule',
      title: '覆盖标题',
      body: '不该被覆盖',
    }, { automated: true })
    assert.equal(autoAttempt.action, 'skipped_pinned')
    assert.equal(space.getMemory('rule_pinned_1').title, '设计阶段不要写代码')

    // Simulate external human edit on disk
    const absPath = join(space.characterDir, created.record.filePath)
    const raw = readFileSync(absPath, 'utf8')
    const edited = raw.replace('用户明确要求先完成设计讨论。', '人类手动补充了新的架构审阅准则。')
    // Wait briefly or bump mtime so stat detects modification
    writeFileSync(absPath, edited, 'utf8')
    // Force full incremental sync via reindex / mtime check
    const hits = space.searchMemories({ query: '架构审阅准则' })
    // Even if mtime fell in same ms on fast FS, reindexAll guarantees full fidelity; test both
    if (hits.length === 0) {
      await space.reindexAll()
    }
    const afterHits = space.searchMemories({ query: '架构审阅准则' })
    assert.equal(afterHits.length, 1)
    assert.match(afterHits[0].memory.body, /人类手动补充/)

    // Working memory board is rendered cleanly
    const promptCtx = renderWorkingMemoryPromptContext(space)
    assert.match(promptCtx, /设计阶段不要写代码/)
    assert.ok(existsSync(join(space.characterDir, 'working-memory.md')))
  })

  it('supports superseding outdated facts and 1-hop graph expansion', async () => {
    const space = registry.getOrCreate('session-graph')
    const oldFact = await space.upsertMemory({
      id: 'fact_old_fw',
      kind: 'fact',
      title: '前端技术栈',
      body: '目前项目使用 Vue 2。',
      entities: ['ProjectApollo'],
    })
    const newFact = await space.upsertMemory({
      id: 'fact_new_fw',
      kind: 'fact',
      title: '前端技术栈（已迁移）',
      body: '项目已全面迁移到 React 19 + TypeScript。',
      entities: ['ProjectApollo'],
      supersedes: [oldFact.record.id],
    })
    const relatedProj = await space.upsertMemory({
      id: 'proj_apollo',
      kind: 'project',
      title: 'Apollo 控制台',
      body: '核心业务控制台仓库，负责数据可视化。',
      related_ids: [newFact.record.id],
    })

    // Old fact must now be superseded
    assert.equal(space.getMemory(oldFact.record.id).status, 'superseded')
    assert.equal(space.getMemory(oldFact.record.id).superseded_by, newFact.record.id)

    // Searching React should pull in `proj_apollo` via 1-hop graph edge!
    const hits = space.searchMemories({ query: 'React 19', expandGraph: true })
    const ids = hits.map(h => h.memory.id)
    assert.ok(ids.includes(newFact.record.id))
    assert.ok(ids.includes(relatedProj.record.id))
  })
})
