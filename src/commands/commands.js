/**
 * Human-facing slash commands registered via `@deepseek-ai/dsh-commands`:
 *  - `/character [info | rename <name> | config <key> <value> | reload | list]`
 *  - `/memory    [status | consolidate | sleep | reindex | workers]`
 *
 * Commands act directly on the current session's CharacterSpace without entering model history.
 */

import { consolidateSessionSlice } from '../cognition/consolidator.js'
import { runDeepSleep } from '../cognition/deep-sleep.js'

/**
 * Parse a dotted config key path and scalar/JSON value into a nested patch object.
 * e.g. `memory.recall.enabled` + `false` -> `{ memory: { recall: { enabled: false } } }`
 */
function buildNestedPatch(dottedKey, rawVal) {
  const parts = dottedKey.split('.').map(s => s.trim()).filter(Boolean)
  if (parts.length === 0) throw new Error('Config key must not be empty.')
  if (parts[0] === 'id') throw new Error('Cannot modify immutable character id.')

  let parsedVal = rawVal.trim()
  if (parsedVal === 'true') parsedVal = true
  else if (parsedVal === 'false') parsedVal = false
  else if (parsedVal === 'null') parsedVal = null
  else if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(parsedVal)) parsedVal = Number(parsedVal)
  else if ((parsedVal.startsWith('[') && parsedVal.endsWith(']')) || (parsedVal.startsWith('{') && parsedVal.endsWith('}'))) {
    parsedVal = JSON.parse(parsedVal)
  }

  const root = {}
  let cur = root
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur[parts[i]] = {}
    cur = cur[parts[i]]
  }
  cur[parts[parts.length - 1]] = parsedVal
  return root
}

/**
 * Register `/character` and `/memory` commands on the calling scoped context.
 * @param {any} ctx
 * @param {import('../character/registry.js').CharacterRegistry} registry
 * @param {(agent: any, space: import('../character/character-space.js').CharacterSpace) => void} onCharacterUpdated
 * @returns {Array<() => void>}
 */
export function registerCharacterAndMemoryCommands(ctx, registry, onCharacterUpdated) {
  const commands = ctx.get('commands')
  if (!commands) return []
  const disposers = []

  disposers.push(commands.register({
    name: 'character',
    description: 'Inspect or configure this session\'s Character (info | rename <name> | config <key> <value> | reload | list)',
    input: { hint: '[info | rename <name> | config <key> <value> | reload | list]' },
    async handler({ agent, rawInput }) {
      const input = String(rawInput || '').trim()
      const [sub = 'info', ...rest] = input.split(/\s+/)
      const restText = input.slice(sub.length).trim()
      const space = registry.getOrCreate(agent.id)

      switch (sub.toLowerCase()) {
        case 'info':
        case 'status': {
          space.reloadConfigIfChanged()
          const c = space.config
          const stats = space.index.getStats()
          return {
            kind: 'success',
            text: [
              `Character: ${c.name} (${space.characterId})`,
              `Bio: ${c.bio || '(none)'}`,
              `Directory: ${space.characterDir}`,
              `Memory: ${c.memory.enabled ? 'ON' : 'OFF'} (${stats.total} cards, recall=${c.memory.recall.enabled}, consolidation=${c.memory.consolidation.enabled}, deepSleep=${c.memory.deepSleep.enabled}@${c.memory.deepSleep.hourLocal}:00)`,
              `Categories: ${c.memory.categories.join(', ')}`,
              `Readable external characters: ${c.memory.readableCharacterIds.join(', ') || '(none)'}`,
              `Main tools: readFile=${c.capabilities.main.readFile}, webSearch=${c.capabilities.main.webSearch}, schedule=${c.capabilities.main.schedule}, askUser=${c.capabilities.main.askUser}`,
              `Topic workers: ${c.capabilities.workers.enabled ? 'ON' : 'OFF'} (${stats.workerCount} registered, defaultCwd=${c.capabilities.workers.defaultCwd || 'inherit'})`,
            ].join('\n'),
          }
        }

        case 'rename': {
          if (!restText) {
            return { kind: 'error', text: 'Usage: /character rename <new name>' }
          }
          await space.updateCharacter({ patch: { name: restText } })
          registry.refreshCatalogEntry(space)
          try { ctx.get('sessionTitle')?.rename?.(agent.session, restText) } catch { /* ignore */ }
          onCharacterUpdated?.(agent, space)
          return { kind: 'success', text: `Character renamed to "${restText}".` }
        }

        case 'config': {
          const key = rest[0]
          const valRaw = rest.slice(1).join(' ')
          if (!key || !valRaw) {
            return { kind: 'error', text: 'Usage: /character config <dotted.key> <value> (e.g. /character config memory.recall.enabled false)' }
          }
          try {
            const patch = buildNestedPatch(key, valRaw)
            await space.updateCharacter({ patch })
            registry.refreshCatalogEntry(space)
            onCharacterUpdated?.(agent, space)
            return { kind: 'success', text: `Updated ${key} = ${valRaw} for "${space.config.name}".` }
          } catch (err) {
            return { kind: 'error', text: `Failed updating config: ${err instanceof Error ? err.message : String(err)}` }
          }
        }

        case 'reload': {
          space.reloadConfig()
          registry.refreshCatalogEntry(space)
          onCharacterUpdated?.(agent, space)
          return { kind: 'success', text: `Reloaded character.yaml and persona files for "${space.config.name}".` }
        }

        case 'list': {
          const chars = registry.listCharacters()
          if (chars.length === 0) return { kind: 'success', text: 'No characters recorded yet.' }
          const lines = [`Characters (${chars.length}):`]
          for (const ch of chars) {
            const mark = ch.id === agent.id ? ' (current)' : ''
            lines.push(`- ${ch.name}${mark} | id=${ch.id} | memories=${ch.memoryCount} | workers=${ch.workerCount} | last=${String(ch.last_active_at || '').slice(0, 16)}`)
          }
          return { kind: 'success', text: lines.join('\n') }
        }

        default:
          return { kind: 'error', text: `Unknown subcommand "${sub}". Use: info | rename <name> | config <key> <value> | reload | list` }
      }
    },
  }))

  disposers.push(commands.register({
    name: 'memory',
    description: 'Inspect or maintain this Character\'s layered memory (status | consolidate | sleep | reindex | workers)',
    input: { hint: '[status | consolidate | sleep | reindex | workers]' },
    async handler({ agent, rawInput, signal }) {
      const sub = (String(rawInput || '').trim().split(/\s+/)[0] || 'status').toLowerCase()
      const space = registry.getOrCreate(agent.id)

      switch (sub) {
        case 'status':
        case 'info': {
          space.syncIndexIncremental()
          const stats = space.index.getStats()
          const meter = ctx.get('tokenMeter')
          let pressureLine = 'Context tokens: (tokenMeter unavailable)'
          if (meter) {
            try {
              const m = meter.measure(agent.session)
              pressureLine = `Context tokens: ~${m.totalTokens} total (${m.surfaceTokens} surface across ${m.nodes.length} nodes)`
            } catch { /* ignore */ }
          }
          const byKindStr = Object.entries(stats.byKind).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'
          const byStatusStr = Object.entries(stats.byStatus).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'
          const wmPreview = (space.store.readTextFile('working-memory.md') || '').slice(0, 800)
          return {
            kind: 'success',
            text: [
              `Memory Status — ${space.config.name} (${space.characterId})`,
              `Directory: ${space.characterDir}`,
              `Cards: ${stats.total} (by kind: ${byKindStr} | by status: ${byStatusStr})`,
              `Workers: ${stats.workerCount}`,
              `Consolidation cursor: seq ${space.state.last_consolidated_seq} (count=${space.state.consolidation_count}, last=${space.state.last_consolidated_at || 'never'})`,
              `Last deep sleep: ${space.state.last_deep_sleep_at || 'never'}`,
              pressureLine,
              '',
              '--- Working Memory Preview ---',
              wmPreview,
            ].join('\n'),
          }
        }

        case 'consolidate': {
          try {
            // If compaction engine is available, let `compactNow` handle consolidation + folding in one pass
            // when idle; otherwise run standalone slice consolidation.
            const compaction = ctx.get('compaction')
            if (compaction && typeof compaction.compactNow === 'function') {
              try {
                const cRes = await compaction.compactNow(agent, signal)
                if (cRes) {
                  return {
                    kind: 'success',
                    text: `Consolidated & folded ${cRes.shadowedSeqs.length} surface nodes (seqs ${cRes.shadowedRange.start}-${cRes.shadowedRange.end}, ~${cRes.shadowedTokenCount} tokens freed). Cursor at seq ${space.state.last_consolidated_seq}.`,
                  }
                }
              } catch (compactErr) {
                // Fall back to standalone memory consolidation without folding (e.g. if span was too small or busy)
                const res = await consolidateSessionSlice({
                  space,
                  llm: ctx.get('llm'),
                  agent,
                  forceCut: true,
                  signal,
                })
                if (!res.consolidated) {
                  return { kind: 'success', text: `No consolidation performed (${res.reason || 'up to date'}; fold skipped: ${compactErr instanceof Error ? compactErr.message : String(compactErr)}).` }
                }
                return {
                  kind: 'success',
                  text: `Consolidated through seq ${res.cutSeq}: ${res.createdEpisodes.length} episode(s), ${res.knowledgeActions.length} knowledge op(s), ${res.loopActions.length} loop op(s). (Surface fold skipped: ${compactErr instanceof Error ? compactErr.message : String(compactErr)})`,
                }
              }
            }
            const res = await consolidateSessionSlice({
              space,
              llm: ctx.get('llm'),
              agent,
              forceCut: true,
              signal,
            })
            if (!res.consolidated) {
              return { kind: 'success', text: `No consolidation performed (${res.reason || 'up to date'}).` }
            }
            return {
              kind: 'success',
              text: `Consolidated through seq ${res.cutSeq}: ${res.createdEpisodes.length} episode(s), ${res.knowledgeActions.length} knowledge op(s), ${res.loopActions.length} loop op(s).`,
            }
          } catch (err) {
            return { kind: 'error', text: `Consolidation failed: ${err instanceof Error ? err.message : String(err)}` }
          }
        }

        case 'sleep': {
          try {
            const res = await runDeepSleep({ space, llm: ctx.get('llm'), agent, ctx, signal })
            return {
              kind: 'success',
              text: `Deep sleep completed for "${space.config.name}": promoted=${res.promoted}, merged=${res.merged}, archivedStale=${res.archivedStale}, demotedWorkers=${res.demotedWorkers}, reindexed=${res.reindexed}.`,
            }
          } catch (err) {
            return { kind: 'error', text: `Deep sleep failed: ${err instanceof Error ? err.message : String(err)}` }
          }
        }

        case 'reindex': {
          const res = await space.reindexAll()
          return { kind: 'success', text: `Rebuilt SQLite index from Markdown for "${space.config.name}": ${res.indexed} cards indexed.` }
        }

        case 'workers': {
          const workers = space.index.listWorkers('all')
          if (workers.length === 0) return { kind: 'success', text: 'No topic workers registered for this character.' }
          const lines = [`Topic workers for "${space.config.name}" (${workers.length}):`]
          for (const w of workers) {
            lines.push(`- ${w.worker_name} [${w.status}] topic="${w.topic}" cwd="${w.cwd || 'inherit'}" last=${w.last_active_at.slice(0, 16)}`)
            if (w.last_summary) lines.push(`  ${w.last_summary}`)
          }
          return { kind: 'success', text: lines.join('\n') }
        }

        default:
          return { kind: 'error', text: `Unknown subcommand "${sub}". Use: status | consolidate | sleep | reindex | workers` }
      }
    },
  }))

  return disposers
}
