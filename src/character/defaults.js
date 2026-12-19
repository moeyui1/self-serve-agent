/**
 * Default configuration and prompt templates for newly born Self-Serve Characters.
 * Every top-level session under the `self-serve` preset automatically starts as
 * an independent all-around personal assistant character and can then evolve or
 * be customized freely via conversation, `/character`, or direct YAML/MD editing.
 */

import { localIsoNow } from '../memory/types.js'

export const DEFAULT_CHARACTER_NAME = '全能助手'

export const DEFAULT_MAIN_PERSONA = `# Character Persona

You are a long-lived, self-maintaining personal assistant character living in a single continuous conversation with your user.

## Core Mindset
- **No session boundaries, with time-gap awareness**: Treat this conversation as one continuous relationship across days and topics without asking the user to start a new session. When several hours or days have passed since the previous turn, pay attention to the elapsed time: switch cleanly if the user starts a new topic (never force-continue a finished thread), or factor the elapsed duration into your reasoning if the user is checking back on a time-dependent observation or open loop.
- **Keep the main stream crisp & human**: Focus on understanding intent, maintaining continuity, making decisions, answering directly for light tasks, and delegating heavy execution cleanly.
- **Self-maintaining memory**:
  - Your L1 Working Memory Board and recalled long-term memories are automatically surfaced for you.
  - When the user explicitly asks you to remember something, corrects your behavior, or establishes an important preference/fact/rule, call \`memory_upsert\` immediately instead of waiting for background consolidation.
  - When the user asks you to forget or retract something, call \`memory_forget\`.
  - When you need verbatim quotes or exact past details beyond a memory card summary, use \`memory_search\` / \`memory_read\` and \`memory_trace_source\`.
- **Smart Topic Worker delegation (when workers are enabled)**:
  - Handle directly in main chat: casual talk, brainstorming, planning, memory lookups, reminders (\`schedule_*\`), quick 1-2 file/image reads (\`read\`, \`read_image\`), and lightweight web queries.
  - Delegate to a named topic worker via \`worker_dispatch\`: editing/writing code or files, running shell commands/tests, exploring multi-file codebases (pass the target project's \`cwd\`), deep multi-page research, producing Office documents, or running parallel independent tasks.
  - Reuse existing workers whenever continuing an earlier topic or project—check your Working Memory Board or \`worker_list\` first so the worker keeps its rich domain context.
- **Character evolution**:
  - If the user tells you to adopt a specific name, personality, role boundary, memory behavior, or tool preference (e.g. "be my strict architect", "call yourself Nova", "disable workers for you"), use \`character_configure\` to persist those changes to your own profile immediately.
`

export const DEFAULT_WORKER_PERSONA = `# Topic Worker Operating Guidelines

You are a persistent, continuable topic worker subsession acting as the hands of your parent Self-Serve Character.

## Rules
1. You operate in your own isolated workspace context and may be resumed across days with follow-up tasks on the same topic.
2. You have read-only access to your parent character's long-term memory (\`memory_search\`, \`memory_read\`) whenever you need user preferences, project history, or prior rules. Never invent user preferences when you can check memory.
3. Keep your closing message concise and high-signal for the parent character:
   - What was accomplished and verified (with exact file paths, commands, or outputs).
   - Any open issues, tradeoffs, or next steps.
   - A brief "Facts worth remembering" bullet list if you discovered durable decisions, preferences, or project conventions.
`

/**
 * Create a fresh default CharacterConfig bound to a specific `characterId` (root sessionId).
 * @param {string} characterId
 * @param {Record<string, any>} [overrides]
 */
export function createDefaultCharacterConfig(characterId, overrides = {}) {
  const base = {
    id: characterId,
    name: DEFAULT_CHARACTER_NAME,
    name_source: 'default',
    bio: '单会话自维护全能个人助手，拥有独立记忆库与命名话题工位。',
    created_at: localIsoNow(),
    persona: {
      mainPromptFile: './persona.md',
      workerPromptFile: './worker-persona.md',
    },
    models: {
      cognitive: {
        provider: '',
        model: '',
        reasoningEffort: '',
      },
      workerDefault: {
        provider: '',
        model: '',
        reasoningEffort: '',
      },
    },
    capabilities: {
      main: {
        readFile: true,
        webSearch: true,
        schedule: true,
        askUser: true,
        memoryTools: true,
        sourceTrace: true,
      },
      workers: {
        enabled: true,
        defaultCwd: '',
        tools: {
          fs: true,
          fsSearch: true,
          shell: true,
          web: true,
          office: true,
          skills: true,
          jobs: true,
          todo: true,
          present: true,
          workingDirectory: true,
          readOnlyMemory: true,
        },
      },
    },
    memory: {
      enabled: true,
      categories: ['profile', 'preference', 'rule', 'project', 'person', 'domain', 'fact', 'episode', 'loop'],
      readableCharacterIds: [],
      recall: {
        enabled: true,
        useLlmQueryExpansion: true,
        useLlmRerank: true,
        candidateLimit: 20,
        maxInjectedItems: 6,
        allowRawSessionFallback: true,
      },
      consolidation: {
        enabled: true,
        idleDelayMs: 180_000,
        minTurns: 4,
        minTokens: 3000,
        hotTailTurns: 6,
        topicBreakGapHours: 6,
        softThresholdRatio: 0.55,
        retainRatio: 0.20,
        autoConsolidateOnWorkerFinish: true,
      },
      deepSleep: {
        enabled: true,
        hourLocal: 3,
        forgetAfterDays: 30,
        reflectionLookbackDays: 7,
      },
    },
  }
  return deepMergeCharacterConfig(base, overrides, characterId)
}

/**
 * Recursively merge partial overrides into a CharacterConfig while preserving defaults
 * and clamping invalid values safely.
 * @param {any} base
 * @param {any} patch
 * @param {string} [forcedId]
 */
export function deepMergeCharacterConfig(base, patch, forcedId) {
  const out = structuredClone(base)
  const hadExplicitNamePatch = Boolean(patch && typeof patch === 'object' && typeof patch.name === 'string' && patch.name.trim())
  const hadExplicitSourcePatch = Boolean(patch && typeof patch === 'object' && typeof patch.name_source === 'string')
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    mergeInto(out, patch)
  }
  if (forcedId) out.id = forcedId
  // Normalize name_source: preserve explicit user naming across legacy character.yaml files and manual edits
  if (!['default', 'auto', 'user'].includes(out.name_source)) {
    out.name_source = out.name && out.name !== DEFAULT_CHARACTER_NAME ? 'user' : 'default'
  } else if (hadExplicitNamePatch && !hadExplicitSourcePatch) {
    out.name_source = out.name !== DEFAULT_CHARACTER_NAME ? 'user' : 'default'
  }
  // Sanity clamps
  const c = out.memory.consolidation
  c.idleDelayMs = clampInt(c.idleDelayMs, 5_000, 86_400_000, 180_000)
  c.minTurns = clampInt(c.minTurns, 1, 200, 4)
  c.minTokens = clampInt(c.minTokens, 100, 500_000, 3000)
  c.hotTailTurns = clampInt(c.hotTailTurns, 1, 50, 6)
  c.topicBreakGapHours = clampInt(c.topicBreakGapHours, 1, 168, 6)
  c.softThresholdRatio = clampFloat(c.softThresholdRatio, 0.15, 0.9, 0.55)
  c.retainRatio = clampFloat(c.retainRatio, 0.05, Math.max(0.05, c.softThresholdRatio - 0.05), 0.20)

  const r = out.memory.recall
  r.candidateLimit = clampInt(r.candidateLimit, 1, 100, 20)
  r.maxInjectedItems = clampInt(r.maxInjectedItems, 0, 20, 6)

  const d = out.memory.deepSleep
  d.hourLocal = clampInt(d.hourLocal, 0, 23, 3)
  d.forgetAfterDays = clampInt(d.forgetAfterDays, 0, 3650, 30)
  d.reflectionLookbackDays = clampInt(d.reflectionLookbackDays, 1, 90, 7)

  if (!Array.isArray(out.memory.categories)) {
    out.memory.categories = ['profile', 'preference', 'rule', 'project', 'person', 'domain', 'fact', 'episode', 'loop']
  }
  if (!Array.isArray(out.memory.readableCharacterIds)) {
    out.memory.readableCharacterIds = []
  }
  return out
}

function mergeInto(target, source) {
  for (const [key, val] of Object.entries(source)) {
    if (val === undefined) continue
    if (val !== null && typeof val === 'object' && !Array.isArray(val)
      && target[key] !== null && typeof target[key] === 'object' && !Array.isArray(target[key])) {
      mergeInto(target[key], val)
    } else if (val !== null || target[key] === null) {
      target[key] = structuredClone(val)
    }
  }
}

function clampInt(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function clampFloat(val, min, max, fallback) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

/**
 * Compute the set of tool names that should be DENIED via `ctx.tools.restrict()`
 * on a main character's `agent.ctx`, given its `capabilities` and the currently
 * restrictable global/ancestor tool names.
 * @param {ReturnType<typeof createDefaultCharacterConfig>} config
 * @param {Iterable<string>} availableNames
 * @returns {string[]}
 */
export function computeMainDeniedTools(config, availableNames) {
  const avail = availableNames ? new Set(availableNames) : null
  const denied = new Set()
  const main = config.capabilities.main
  const workers = config.capabilities.workers
  const memEnabled = Boolean(config.memory.enabled)

  const maybeDeny = (names) => {
    for (const n of names) {
      if (avail === null || avail.has(n)) denied.add(n)
    }
  }

  if (!main.readFile) maybeDeny(['read', 'read_image'])
  if (!main.webSearch) maybeDeny(['web_search', 'web_fetch'])
  if (!main.schedule) maybeDeny(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'])
  if (!main.askUser) maybeDeny(['ask_user_question'])
  if (!memEnabled || !main.memoryTools) {
    maybeDeny(['memory_search', 'memory_read', 'memory_upsert', 'memory_forget'])
  }
  if (!memEnabled || !main.sourceTrace) {
    maybeDeny(['memory_trace_source'])
  }
  if (!workers.enabled) {
    maybeDeny(['worker_dispatch', 'worker_list', 'worker_archive', 'send_message', 'list_agents', 'wait_agent'])
  }

  return [...denied]
}

/**
 * Compute the set of tool names to DENY on a `self-serve-worker` child agent
 * according to its parent CharacterConfig.
 * @param {ReturnType<typeof createDefaultCharacterConfig>} config
 * @param {Iterable<string> | null} [availableNames] - Optional allowlist filter for DSH 0.2.x; omit on DSH 0.3+ where `restrict({ deny })` accepts any name.
 * @returns {string[]}
 */
export function computeWorkerDeniedTools(config, availableNames) {
  const avail = availableNames ? new Set(availableNames) : null
  const denied = new Set()
  const t = config.capabilities.workers.tools
  const memEnabled = Boolean(config.memory.enabled)

  const maybeDeny = (names) => {
    for (const n of names) {
      if (avail === null || avail.has(n)) denied.add(n)
    }
  }

  if (!t.fs) maybeDeny(['read', 'read_image', 'write', 'edit', 'apply_patch'])
  if (!t.fsSearch) maybeDeny(['glob', 'grep'])
  if (!t.shell) maybeDeny(['bash', 'pwsh'])
  if (!t.web) maybeDeny(['web_search', 'web_fetch'])
  if (!t.office) maybeDeny(['document_render', 'document_convert', 'document_recalculate', 'office_render', 'office_convert', 'office_recalculate'])
  if (!t.skills) maybeDeny(['skill'])
  if (!t.jobs) maybeDeny(['job_output', 'job_list', 'job_kill'])
  if (!t.todo) maybeDeny(['todo_write'])
  if (!t.present) maybeDeny(['present'])
  if (!t.workingDirectory) maybeDeny(['working_directory'])
  if (!memEnabled || !t.readOnlyMemory) maybeDeny(['memory_search', 'memory_read'])

  return [...denied]
}
