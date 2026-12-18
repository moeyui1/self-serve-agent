/**
 * Model-facing memory tools registered via `@deepseek-ai/dsh-tools`:
 * - Read-only (main + worker): `memory_search`, `memory_read`
 * - Read-write (main only):    `memory_upsert`, `memory_forget`, `memory_trace_source`
 *
 * Every tool resolves its owning CharacterSpace strictly from `exec.agent`
 * (using `ctx.subagents.rootOf(exec.agent).id` for workers), so characters
 * can never leak or mutate another character's memory.
 */

import { importDshPackage } from '../dsh-runtime.js'
import { extractEventContent, extractPlainTextFromContent } from '../cognition/llm-json.js'
import { MEMORY_IMPORTANCES, MEMORY_KINDS } from '../memory/types.js'

const { defineTool } = await importDshPackage('@deepseek-ai/dsh-tools')

function resolveOwnerCharacterId(ctx, exec, isWorker) {
  const agent = exec?.agent
  if (!agent) throw new Error('Memory tool requires an active agent context.')
  if (isWorker) {
    try {
      const root = ctx.get('subagents')?.rootOf?.(agent)
      if (root?.id) return root.id
    } catch { /* fall through */ }
    if (agent.session?.header?.parentSession) return agent.session.header.parentSession
  }
  return agent.id
}

/**
 * Create read-only memory tools (`memory_search`, `memory_read`).
 * @param {any} ctx
 * @param {import('../character/registry.js').CharacterRegistry} registry
 * @param {{ isWorker?: boolean }} [opts]
 */
export function createReadOnlyMemoryTools(ctx, registry, opts = {}) {
  const isWorker = Boolean(opts.isWorker)

  const memorySearchTool = defineTool({
    name: 'memory_search',
    description: 'Search long-term memory (episodes, facts, preferences, rules, projects, people, domains, open loops) using hybrid Chinese/English full-text search and knowledge-graph expansion.',
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords, phrase, or topic to search for (empty string lists recent entries).' },
      kinds: {
        type: 'array',
        items: { type: 'string', enum: [...MEMORY_KINDS] },
        description: 'Optional filter by memory kinds.',
      },
      statuses: {
        type: 'array',
        items: { type: 'string', enum: ['active', 'superseded', 'archived'] },
        description: 'Defaults to ["active"]. Include "superseded" or "archived" to inspect historical evolution.',
      },
      character_id: {
        type: 'string',
        description: 'Optional target character id for read-only cross-character lookup (only allowed if listed in memory.readableCharacterIds).',
      },
      time_from: { type: 'string', description: 'Optional ISO-8601 lower bound on updated_at.' },
      time_to: { type: 'string', description: 'Optional ISO-8601 upper bound on updated_at.' },
      limit: { type: 'integer', description: 'Maximum results to return (1-30, default 10).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: formatSearchOutput(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const ownerId = resolveOwnerCharacterId(ctx, exec, isWorker)
      const { space, isExternal } = registry.resolveReadableSpace(ownerId, args.character_id)
      const hits = space.searchMemories({
        query: args.query,
        kinds: args.kinds,
        statuses: args.statuses,
        timeFrom: args.time_from,
        timeTo: args.time_to,
        limit: Math.min(30, Math.max(1, Number(args.limit) || 10)),
        expandGraph: true,
      })
      if (!isExternal && hits.length > 0) {
        space.recordRecalls(hits.slice(0, 5).map(h => h.memory.id))
      }
      return {
        character_id: space.characterId,
        character_name: space.config.name,
        is_external: isExternal,
        results: hits.map(({ memory, score, via }) => ({
          id: memory.id,
          kind: memory.kind,
          title: memory.title,
          status: memory.status,
          importance: memory.importance,
          confidence: memory.confidence,
          updated_at: memory.updated_at,
          summary: memory.summary,
          tags: memory.tags,
          entities: memory.entities,
          related_workers: memory.related_workers,
          source_refs: memory.source_refs,
          score: Math.round(score * 100) / 100,
          via,
        })),
      }
    },
  })

  const memoryReadTool = defineTool({
    name: 'memory_read',
    description: 'Read the full Markdown content, metadata, and source_refs of a specific memory card by id.',
    parameters: {
      id: { type: 'string', required: true, description: 'Memory card id (e.g. ep_20261201_abc12).' },
      character_id: { type: 'string', description: 'Optional external character id if allowed by readableCharacterIds.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: formatMemoryCardOutput(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const ownerId = resolveOwnerCharacterId(ctx, exec, isWorker)
      const { space, isExternal } = registry.resolveReadableSpace(ownerId, args.character_id)
      const card = space.getMemory(args.id)
      if (!card) {
        throw new Error(`Memory "${args.id}" not found in character "${space.characterId}".`)
      }
      if (!isExternal) space.recordRecalls([card.id])
      return { ...card, is_external: isExternal }
    },
  })

  return [memorySearchTool, memoryReadTool]
}

/**
 * Create main-only write & trace memory tools (`memory_upsert`, `memory_forget`, `memory_trace_source`).
 * @param {any} ctx
 * @param {import('../character/registry.js').CharacterRegistry} registry
 */
export function createWriteMemoryTools(ctx, registry) {
  const memoryUpsertTool = defineTool({
    name: 'memory_upsert',
    description: 'Immediately persist or update a durable long-term memory card in Markdown + SQLite. Use when the user asks you to remember something, establishes a preference/rule, or shares an important fact/project/person/open-loop.',
    parameters: {
      id: { type: 'string', description: 'Existing memory id to update; omit to create a new memory card.' },
      kind: {
        type: 'string',
        required: true,
        enum: ['profile', 'preference', 'rule', 'project', 'person', 'domain', 'fact', 'loop', 'episode'],
        description: 'Category of memory.',
      },
      title: { type: 'string', required: true, description: 'Concise, searchable title.' },
      content: { type: 'string', required: true, description: 'Markdown body containing the full details worth remembering.' },
      importance: {
        type: 'string',
        enum: [...MEMORY_IMPORTANCES],
        description: 'low | medium | high | pinned (pinned memories are protected from automatic forgetting/overwriting).',
      },
      confidence: { type: 'number', description: '0.0-1.0 (default 1.0 for explicit user statements).' },
      tags: { type: 'array', items: { type: 'string' }, description: 'Searchable topic tags.' },
      entities: { type: 'array', items: { type: 'string' }, description: 'Key people, projects, or named entities.' },
      supersedes: { type: 'array', items: { type: 'string' }, description: 'Older memory ids that this new card supersedes.' },
      related_ids: { type: 'array', items: { type: 'string' }, description: 'Related memory ids for knowledge-graph links.' },
      related_workers: { type: 'array', items: { type: 'string' }, description: 'Related topic worker names.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.action === 'created' ? 'Saved new' : 'Updated'} memory [${value.id}] (${value.kind}, ${value.importance}): "${value.title}" -> ${value.file_path}`,
      }],
    },
    async execute(args, exec) {
      const ownerId = resolveOwnerCharacterId(ctx, exec, false)
      const space = registry.getOrCreate(ownerId)
      const curSeq = Math.max(0, Number(exec?.agent?.session?.seq ?? 1) - 1)
      const res = await space.upsertMemory({
        ...(args.id ? { id: args.id } : {}),
        kind: args.kind,
        title: args.title,
        body: args.content,
        importance: args.importance || (args.kind === 'rule' ? 'high' : 'medium'),
        confidence: typeof args.confidence === 'number' ? args.confidence : 1.0,
        tags: args.tags || [],
        entities: args.entities || [],
        supersedes: args.supersedes || [],
        related_ids: args.related_ids || [],
        related_workers: args.related_workers || [],
        source_refs: [{ session_id: ownerId, seq_start: curSeq, seq_end: curSeq }],
      }, { automated: false, rebuildViews: true })
      space.logActivity('memory', `${res.action === 'created' ? 'Created' : 'Updated'} [${res.record.id}] (${res.record.kind}): ${res.record.title}`, {
        id: res.record.id,
        kind: res.record.kind,
        importance: res.record.importance,
        action: res.action,
      })
      return {
        action: res.action,
        id: res.record.id,
        kind: res.record.kind,
        title: res.record.title,
        importance: res.record.importance,
        file_path: res.record.filePath,
      }
    },
  })

  const memoryForgetTool = defineTool({
    name: 'memory_forget',
    description: 'Soft-archive (forget) a memory card so it no longer appears in active recall, keeping an audit trail in Markdown.',
    parameters: {
      id: { type: 'string', required: true, description: 'Memory card id to archive.' },
      reason: { type: 'string', required: true, description: 'Why this memory is being forgotten or retracted.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{
        type: 'text',
        text: `Archived memory [${value.id}] ("${value.title}"). Reason: ${value.reason}`,
      }],
    },
    async execute(args, exec) {
      const ownerId = resolveOwnerCharacterId(ctx, exec, false)
      const space = registry.getOrCreate(ownerId)
      const res = await space.forgetMemory(args.id, args.reason, { automated: false })
      if (!res) throw new Error(`Memory "${args.id}" not found.`)
      space.logActivity('memory', `Archived [${res.record.id}]: ${res.record.title}`, {
        id: res.record.id,
        reason: args.reason,
      })
      return {
        id: res.record.id,
        title: res.record.title,
        status: res.record.status,
        reason: args.reason,
      }
    },
  })

  const memoryTraceSourceTool = defineTool({
    name: 'memory_trace_source',
    description: 'Inspect the verbatim raw conversation events referenced by a memory card `source_refs` (`session_id`, `seq_start`, `seq_end`) to verify exact wording, code, or commands.',
    parameters: {
      session_id: { type: 'string', required: true, description: 'Source DSH session id (must belong to this character or one of its workers).' },
      seq_start: { type: 'integer', required: true, description: 'Inclusive start sequence number.' },
      seq_end: { type: 'integer', required: true, description: 'Inclusive end sequence number (capped at 40 events per read).' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: formatTraceOutput(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const ownerId = resolveOwnerCharacterId(ctx, exec, false)
      const space = registry.getOrCreate(ownerId)
      // Authorize: target session must be this character or one of its registered workers
      const isOwn = args.session_id === ownerId
      const isOwnWorker = Boolean(space.index.getWorkerByChildSessionId(args.session_id))
      if (!isOwn && !isOwnWorker) {
        throw new Error(`Unauthorized source session "${args.session_id}": only this character's own session or its workers can be traced.`)
      }

      const start = Math.max(0, Math.trunc(args.seq_start))
      const end = Math.min(start + 40, Math.max(start, Math.trunc(args.seq_end)))
      const events = []

      // Fast path for current live session
      const liveSession = ctx.get('sessions')?.get?.(args.session_id)
      if (liveSession) {
        for (let s = start; s <= Math.min(end, liveSession.seq - 1); s += 1) {
          const ev = liveSession.eventAt(s)
          if (!ev) continue
          const formatted = summarizeRawEvent(ev)
          if (formatted) events.push(formatted)
        }
      } else {
        const sessionQuery = ctx.get('sessionQuery')
        if (!sessionQuery) {
          throw new Error('sessionQuery service is not available to inspect offline worker sessions.')
        }
        const mid = Math.floor((start + end) / 2)
        const half = Math.min(25, Math.ceil((end - start) / 2) + 1)
        const win = await sessionQuery.readEvent(
          { sessionId: args.session_id, seq: mid, before: half, after: half },
          exec.signal,
        )
        const all = [...(win.before || []), win.target, ...(win.after || [])].filter(Boolean)
        for (const ev of all) {
          if (ev.seq < start || ev.seq > end) continue
          const formatted = summarizeRawEvent(ev)
          if (formatted) events.push(formatted)
        }
      }

      return { session_id: args.session_id, seq_start: start, seq_end: end, events }
    },
  })

  return [memoryUpsertTool, memoryForgetTool, memoryTraceSourceTool]
}

function summarizeRawEvent(ev) {
  if (ev.type === 'user/message' || ev.type === 'assistant/message' || ev.type === 'tool/result') {
    const text = extractPlainTextFromContent(extractEventContent(ev))
    if (!text) return null
    return {
      seq: Number(ev.seq),
      time: ev.time || null,
      type: ev.type,
      source: ev.data?.source?.kind || ev.data?.message?.source?.kind || null,
      text: text.slice(0, 1500),
    }
  }
  return null
}

function formatSearchOutput(val) {
  if (!val?.results?.length) {
    return `No matching memories found in ${val?.character_name || 'memory'}.`
  }
  const lines = [`Found ${val.results.length} memories in ${val.character_name} (${val.character_id}):`]
  for (const r of val.results) {
    lines.push(`- [${r.id}] (${r.kind} | ${r.status} | ${r.importance} | ${r.updated_at.slice(0, 10)} | via=${r.via}) **${r.title}**`)
    lines.push(`  ${r.summary}`)
  }
  return lines.join('\n')
}

function formatMemoryCardOutput(card) {
  const lines = [
    `# [${card.id}] ${card.title}`,
    `- Kind: ${card.kind} | Status: ${card.status} | Importance: ${card.importance} | Confidence: ${card.confidence}`,
    `- Created: ${card.created_at} | Updated: ${card.updated_at} | Recalls: ${card.recall_count}`,
    `- File: ${card.filePath}`,
  ]
  if (card.tags?.length) lines.push(`- Tags: ${card.tags.join(', ')}`)
  if (card.entities?.length) lines.push(`- Entities: ${card.entities.join(', ')}`)
  if (card.supersedes?.length) lines.push(`- Supersedes: ${card.supersedes.join(', ')}`)
  if (card.superseded_by) lines.push(`- Superseded by: ${card.superseded_by}`)
  if (card.related_workers?.length) lines.push(`- Related workers: ${card.related_workers.join(', ')}`)
  if (card.source_refs?.length) {
    lines.push(`- Source refs: ${card.source_refs.map(r => `${r.session_id}@${r.seq_start}-${r.seq_end}`).join(', ')}`)
  }
  lines.push('', card.body || '_(empty body)_')
  return lines.join('\n')
}

function formatTraceOutput(val) {
  if (!val?.events?.length) {
    return `No readable message events in ${val.session_id} [${val.seq_start}..${val.seq_end}].`
  }
  const lines = [`Source transcript for ${val.session_id} [${val.seq_start}..${val.seq_end}]:`]
  for (const e of val.events) {
    lines.push(`[seq=${e.seq} ${e.type}${e.source ? `:${e.source}` : ''}] ${e.text}`)
  }
  return lines.join('\n\n')
}
