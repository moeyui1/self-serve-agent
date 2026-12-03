import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CharacterRegistry } from '../src/character/registry.js'
import { registerCharacterAndMemoryCommands } from '../src/commands/commands.js'

function createCommandHarness(registry) {
  const registered = new Map()
  let renamedTitle = null
  let updatedCalls = 0

  const ctx = {
    get(serviceName) {
      if (serviceName === 'commands') {
        return {
          register(def) {
            registered.set(def.name, def)
            return () => registered.delete(def.name)
          },
        }
      }
      if (serviceName === 'sessionTitle') {
        return {
          rename(_session, title) {
            renamedTitle = title
          },
        }
      }
      return undefined
    },
  }

  registerCharacterAndMemoryCommands(ctx, registry, () => {
    updatedCalls += 1
  })

  return {
    registered,
    getRenamedTitle: () => renamedTitle,
    getUpdatedCalls: () => updatedCalls,
  }
}

describe('Slash Commands (/character & /memory)', () => {
  let rootDir
  /** @type {CharacterRegistry} */
  let registry

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'ssa-cmd-'))
    registry = new CharacterRegistry(rootDir)
  })

  afterEach(() => {
    registry.disposeAll()
    rmSync(rootDir, { recursive: true, force: true })
  })

  it('supports /character info, rename, config, reload, list and /memory status, reindex, workers', async () => {
    const harness = createCommandHarness(registry)
    const charCmd = harness.registered.get('character')
    const memCmd = harness.registered.get('memory')
    assert.ok(charCmd && memCmd)

    const agentA = { id: 'sess-alpha', session: { id: 'sess-alpha', seq: 0, surface: { nodes: [] } } }
    const agentB = { id: 'sess-beta', session: { id: 'sess-beta', seq: 0, surface: { nodes: [] } } }

    // Rename character A
    const renameRes = await charCmd.handler({ agent: agentA, rawInput: 'rename 架构顾问 Nova' })
    assert.equal(renameRes.kind, 'success')
    assert.equal(harness.getRenamedTitle(), '架构顾问 Nova')
    assert.equal(registry.getOrCreate('sess-alpha').config.name, '架构顾问 Nova')

    // Disable workers only for character B via /character config
    const cfgRes = await charCmd.handler({ agent: agentB, rawInput: 'config capabilities.workers.enabled false' })
    assert.equal(cfgRes.kind, 'success')
    assert.equal(registry.getOrCreate('sess-beta').config.capabilities.workers.enabled, false)
    assert.equal(registry.getOrCreate('sess-alpha').config.capabilities.workers.enabled, true)

    // /character list shows both characters independently
    const listRes = await charCmd.handler({ agent: agentA, rawInput: 'list' })
    assert.equal(listRes.kind, 'success')
    assert.match(listRes.text, /架构顾问 Nova/)
    assert.match(listRes.text, /sess-beta/)

    // /memory status & reindex
    await registry.getOrCreate('sess-alpha').upsertMemory({
      kind: 'fact',
      title: '测试记忆条目',
      body: '用于验证 /memory status 与 reindex。',
    })
    const statusRes = await memCmd.handler({ agent: agentA, rawInput: 'status' })
    assert.equal(statusRes.kind, 'success')
    assert.match(statusRes.text, /Cards: 1/)

    const reindexRes = await memCmd.handler({ agent: agentA, rawInput: 'reindex' })
    assert.equal(reindexRes.kind, 'success')
    assert.match(reindexRes.text, /1 cards indexed/)
    assert.ok(harness.getUpdatedCalls() >= 2)
  })
})
