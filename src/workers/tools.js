/**
 * Topic Worker orchestration tools (`worker_dispatch`, `worker_list`, `worker_archive`)
 * built over DSH's native `ctx.subagents` persistent/cold-resumable spawn backend.
 *
 * Each Character owns an isolated table of named topic workers in its own
 * `./memory/<characterId>/.index/memory.sqlite` and `workers/registry.md`.
 * Calling `worker_dispatch` with an existing worker name automatically resumes
 * and steers that continuable subsession via `ctx.subagents.sendMessage()`,
 * preserving its domain context across days and restarts.
 */

import { importDshPackage } from '../dsh-runtime.js'
import { syncWorkersFromSubagentCatalog } from './sync.js'

const { defineTool } = await importDshPackage('@deepseek-ai/dsh-tools')

const WORKER_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/

/**
 * Create topic worker tools for the `self-serve` main preset.
 * @param {any} ctx
 * @param {import('../character/registry.js').CharacterRegistry} registry
 */
export function createWorkerTools(ctx, registry) {
  const workerDispatchTool = defineTool({
    name: 'worker_dispatch',
    description: 'Create or reuse a persistent, continuable Topic Worker subsession (`self-serve-worker` preset) to execute heavy or multi-step tasks (coding, shell commands, deep research, Office files, cross-directory work) without polluting the main conversation. If a worker with the same `name` already exists for this character, automatically resumes/messages it to keep its domain context.',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'Semantic worker slug (1-32 lowercase letters, digits, hyphens, starting with a letter, not "lead"), e.g. "proj-auth", "kyoto-trip".',
      },
      topic: {
        type: 'string',
        required: true,
        description: 'Short human-readable description of the topic or project this worker owns.',
      },
      task: {
        type: 'string',
        required: true,
        description: 'Complete self-contained task instruction for this turn.',
      },
      cwd: {
        type: 'string',
        description: 'Optional working directory for a newly created worker (e.g. a specific project repo path). Ignored when resuming an existing worker.',
      },
      context_memory_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional memory card ids from your memory bank to embed as upfront background context for the worker.',
      },
      provider: { type: 'string', description: 'Optional LLM provider override (requires model).' },
      model: { type: 'string', description: 'Optional LLM model override (requires provider).' },
      reasoning_effort: { type: 'string', description: 'Optional reasoning effort override.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{
        type: 'text',
        text: value.mode === 'resumed'
          ? `Resumed existing topic worker "${value.worker_name}" (${value.child_session_id}) for topic "${value.topic}". You will be notified automatically when it finishes.`
          : `Started new topic worker "${value.worker_name}" (${value.child_session_id}) in cwd "${value.cwd || '(inherited)'}" for topic "${value.topic}". You will be notified automatically when it finishes.`,
      }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (!agent) throw new Error('worker_dispatch requires an active agent.')
      const subagents = ctx.get('subagents')
      if (!subagents) throw new Error('DSH subagents service is not mounted.')

      const workerName = String(args.name || '').trim().toLowerCase()
      if (!WORKER_NAME_RE.test(workerName) || workerName === 'lead') {
        throw new Error(`Invalid worker name "${args.name}". Must match ^[a-z][a-z0-9-]{0,31}$ and must not be "lead".`)
      }

      const space = registry.getOrCreate(agent.id)
      if (!space.config.capabilities.workers.enabled) {
        throw new Error('Topic workers are disabled for this character (capabilities.workers.enabled = false).')
      }

      // Self-heal registry against DSH subagent catalog before checking for an existing worker
      await syncWorkersFromSubagentCatalog(ctx, space, agent.id, exec.signal)

      // Build optional upfront memory context snippet
      const memoryBrief = buildMemoryBrief(space, args.context_memory_ids)
      const fullPrompt = memoryBrief
        ? `${args.task}\n\n<parent-character-context>\n${memoryBrief}\n</parent-character-context>`
        : args.task

      // 1. Check if this worker already exists and can be resumed via sendMessage
      const existing = space.index.getWorker(workerName)
      if (existing && existing.child_session_id && existing.status !== 'archived') {
        try {
          const targetId = await subagents.resolveName(agent, workerName, exec.signal)
          await subagents.sendMessage(
            agent,
            targetId,
            [{ type: 'text', text: fullPrompt }],
            { signal: exec.signal },
          )
          await space.upsertWorkerRecord({
            ...existing,
            topic: args.topic || existing.topic,
            status: 'active',
          })
          space.logActivity('worker', `Resumed topic worker "${workerName}" (${args.topic || existing.topic})`, {
            workerName,
            childSessionId: String(targetId),
            mode: 'resumed',
          })
          return {
            mode: 'resumed',
            worker_name: workerName,
            child_session_id: String(targetId),
            topic: args.topic || existing.topic,
            cwd: existing.cwd,
          }
        } catch (resumeErr) {
          // If the child session no longer exists or cannot be resolved, surface a clear error or allow recreation
          const msg = resumeErr instanceof Error ? resumeErr.message : String(resumeErr)
          if (!/not found|NOT_FOUND|missing/i.test(msg)) {
            throw resumeErr
          }
        }
      }

      // 2. Spawn a new continuable worker using the `self-serve-worker` preset
      const effectiveCwd = (typeof args.cwd === 'string' && args.cwd.trim())
        ? args.cwd.trim()
        : (space.config.capabilities.workers.defaultCwd || undefined)

      const workerModelCfg = space.config.models.workerDefault
      let agentOptions
      if (args.provider && args.model) {
        agentOptions = {
          provider: args.provider,
          model: args.model,
          ...(args.reasoning_effort ? { reasoningEffort: args.reasoning_effort } : {}),
        }
      } else if (workerModelCfg?.provider && workerModelCfg?.model) {
        agentOptions = {
          provider: workerModelCfg.provider,
          model: workerModelCfg.model,
          ...(workerModelCfg.reasoningEffort ? { reasoningEffort: workerModelCfg.reasoningEffort } : {}),
        }
      }

      const activation = await subagents.startActivation({
        provider: 'spawn',
        label: args.topic.slice(0, 80),
        name: workerName,
        prompt: [{ type: 'text', text: fullPrompt }],
        parent: agent,
        agentPreset: 'self-serve-worker',
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(agentOptions ? { agentOptions } : {}),
        signal: exec.signal,
        delivery: 'parent',
      })

      const childSessionId = String(activation.childId)
      await space.upsertWorkerRecord({
        worker_name: workerName,
        child_session_id: childSessionId,
        topic: args.topic,
        cwd: effectiveCwd || '',
        status: 'active',
        related_memory_ids: Array.isArray(args.context_memory_ids) ? args.context_memory_ids : [],
      })
      space.logActivity('worker', `Created topic worker "${workerName}" (${args.topic})`, {
        workerName,
        childSessionId,
        cwd: effectiveCwd || '',
        mode: 'created',
      })

      return {
        mode: 'created',
        worker_name: workerName,
        child_session_id: childSessionId,
        topic: args.topic,
        cwd: effectiveCwd || '',
      }
    },
  })

  const workerListTool = defineTool({
    name: 'worker_list',
    description: 'List named topic workers owned by this character along with their status, working directory, and latest summary.',
    parameters: {
      status: {
        type: 'string',
        enum: ['active', 'dormant', 'archived', 'all'],
        description: 'Filter by worker status (default "all").',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: formatWorkerList(value.workers) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec?.agent
      if (!agent) throw new Error('worker_list requires an active agent.')
      const space = registry.getOrCreate(agent.id)
      await syncWorkersFromSubagentCatalog(ctx, space, agent.id, exec.signal)
      const workers = space.index.listWorkers(args.status || 'all')
      return { character_id: space.characterId, workers }
    },
  })

  const workerArchiveTool = defineTool({
    name: 'worker_archive',
    description: 'Archive a finished topic worker so it is removed from the active working memory board while keeping its history searchable.',
    parameters: {
      name: { type: 'string', required: true, description: 'Worker name to archive.' },
      final_note: { type: 'string', description: 'Optional closing summary to record on the worker entry.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{
        type: 'text',
        text: `Archived topic worker "${value.worker_name}".${value.last_summary ? ` Final note: ${value.last_summary}` : ''}`,
      }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (!agent) throw new Error('worker_archive requires an active agent.')
      const space = registry.getOrCreate(agent.id)
      const existing = space.index.getWorker(args.name)
      if (!existing) throw new Error(`Topic worker "${args.name}" not found for this character.`)
      const updated = await space.upsertWorkerRecord({
        ...existing,
        status: 'archived',
        last_summary: args.final_note ? `${args.final_note}` : existing.last_summary,
      })
      space.logActivity('worker', `Archived topic worker "${args.name}"`, {
        workerName: args.name,
        finalNote: args.final_note || '',
      })
      return updated
    },
  })

  return [workerDispatchTool, workerListTool, workerArchiveTool]
}

function buildMemoryBrief(space, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return ''
  const parts = []
  for (const id of ids.slice(0, 6)) {
    const card = space.getMemory(id)
    if (!card) continue
    parts.push(`### [${card.id}] ${card.title} (${card.kind})\n${card.body.slice(0, 1000)}`)
  }
  return parts.join('\n\n')
}

function formatWorkerList(workers) {
  if (!workers || workers.length === 0) return 'No topic workers registered for this character.'
  const lines = [`Topic workers (${workers.length}):`]
  for (const w of workers) {
    lines.push(`- \`${w.worker_name}\` [${w.status}] topic="${w.topic}" cwd="${w.cwd || 'inherit'}" last=${w.last_active_at.slice(0, 16)}`)
    if (w.last_summary) lines.push(`  Summary: ${w.last_summary}`)
  }
  return lines.join('\n')
}
