/**
 * L1 Working Memory Board (`working-memory.md`) & curated human-readable views
 * (`loops/open-loops.md`, `workers/registry.md`).
 *
 * Strictly budgeted (~1500-2200 tokens) so the character always wakes up with a
 * crisp snapshot of active topics, open commitments, recent timeline, core rules,
 * and active workers.
 */

import { localIsoNow } from './types.js'
import { estimateTokens } from './tokenizer.js'

const MAX_WORKING_MEMORY_TOKENS = 2200

/**
 * Rebuild `working-memory.md`, `loops/open-loops.md`, and `workers/registry.md`
 * from the indexed state of a CharacterSpace.
 * @param {import('../character/character-space.js').CharacterSpace} space
 */
export function rebuildWorkingMemoryViews(space) {
  const now = localIsoNow()
  const index = space.index
  const store = space.store
  const charConfig = space.config

  const rules = index.listMemories({ kinds: ['rule'], statuses: ['active'], limit: 15 })
  const prefs = index.listMemories({ kinds: ['preference'], statuses: ['active'], limit: 15 })
  const profiles = index.listMemories({ kinds: ['profile'], statuses: ['active'], limit: 8 })
  const projects = index.listMemories({ kinds: ['project'], statuses: ['active'], limit: 10 })
  const openLoops = index.listMemories({ kinds: ['loop'], statuses: ['active'], limit: 20 })
  const recentEpisodes = index.listMemories({ kinds: ['episode'], statuses: ['active'], limit: 10 })
  const workers = index.listWorkers('all')

  // 1. Curated `loops/open-loops.md`
  const loopsLines = [
    `# Open Loops — ${charConfig.name}`,
    '',
    `> Updated: ${now}`,
    '',
  ]
  if (openLoops.length === 0) {
    loopsLines.push('_No active open loops._')
  } else {
    for (const loop of openLoops) {
      loopsLines.push(`- **[${loop.id}] ${loop.title}** (${loop.importance}, updated ${loop.updated_at.slice(0, 10)}): ${loop.summary}`)
    }
  }
  store.writeTextFile('loops/open-loops.md', `${loopsLines.join('\n')}\n`)

  // 2. Curated `workers/registry.md`
  const workerLines = [
    `# Topic Workers Registry — ${charConfig.name}`,
    '',
    `> Updated: ${now}`,
    '',
  ]
  if (workers.length === 0) {
    workerLines.push('_No topic workers created yet._')
  } else {
    workerLines.push('| Worker | Status | Topic | CWD | Last Active | Summary |')
    workerLines.push('|---|---|---|---|---|---|')
    for (const w of workers) {
      const clean = s => String(s || '').replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
      workerLines.push(
        `| \`${clean(w.worker_name)}\` | ${clean(w.status)} | ${clean(w.topic)} | \`${clean(w.cwd)}\` | ${clean(w.last_active_at).slice(0, 16)} | ${clean(w.last_summary).slice(0, 120)} |`,
      )
    }
  }
  store.writeTextFile('workers/registry.md', `${workerLines.join('\n')}\n`)

  // 3. L1 `working-memory.md`
  const sections = [
    `# Working Memory — ${charConfig.name}`,
    `Updated: ${now}`,
  ]

  if (profiles.length > 0) {
    sections.push('', '## Core User Profile')
    for (const p of profiles.slice(0, 5)) {
      sections.push(`- [${p.id}] **${p.title}**: ${p.summary}`)
    }
  }

  if (rules.length > 0) {
    sections.push('', '## Behavioral Rules & Explicit Corrections')
    for (const r of rules.slice(0, 10)) {
      sections.push(`- [${r.id}] **${r.title}** (${r.importance}): ${r.summary}`)
    }
  }

  if (prefs.length > 0) {
    sections.push('', '## User Preferences')
    for (const p of prefs.slice(0, 10)) {
      sections.push(`- [${p.id}] **${p.title}**: ${p.summary}`)
    }
  }

  if (projects.length > 0) {
    sections.push('', '## Active Projects & Threads')
    for (const pr of projects.slice(0, 6)) {
      const workerTag = pr.related_workers.length > 0 ? ` (workers: ${pr.related_workers.join(', ')})` : ''
      sections.push(`- [${pr.id}] **${pr.title}**${workerTag}: ${pr.summary}`)
    }
  }

  if (openLoops.length > 0) {
    sections.push('', '## Open Loops & Pending Follow-ups')
    for (const l of openLoops.slice(0, 8)) {
      sections.push(`- [${l.id}] **${l.title}**: ${l.summary}`)
    }
  }

  const liveWorkers = workers.filter(w => w.status !== 'archived').slice(0, 8)
  if (liveWorkers.length > 0) {
    sections.push('', '## Named Topic Workers (Continuable Subsessions)')
    for (const w of liveWorkers) {
      sections.push(`- \`${w.worker_name}\` [${w.status}] — ${w.topic} (cwd: ${w.cwd || 'inherit'})${w.last_summary ? `: ${w.last_summary.slice(0, 120)}` : ''}`)
    }
  }

  if (recentEpisodes.length > 0) {
    sections.push('', '## Recent Episode Timeline')
    for (const ep of recentEpisodes.slice(0, 6)) {
      sections.push(`- [${ep.id}] (${ep.created_at.slice(0, 10)}) **${ep.title}**: ${ep.summary}`)
    }
  }

  let rendered = `${sections.join('\n')}\n`
  if (estimateTokens(rendered) > MAX_WORKING_MEMORY_TOKENS) {
    const lines = rendered.split('\n')
    while (lines.length > 20 && estimateTokens(lines.join('\n')) > MAX_WORKING_MEMORY_TOKENS) {
      lines.pop()
    }
    lines.push('_(Working memory clipped to budget; use `memory_search` for older items.)_')
    rendered = `${lines.join('\n')}\n`
  }

  store.writeTextFile('working-memory.md', rendered)
  return rendered
}

/**
 * Render the dynamic per-step L1 context block injected via `systemPrompt.context()`.
 * @param {import('../character/character-space.js').CharacterSpace} space
 * @returns {string}
 */
export function renderWorkingMemoryPromptContext(space) {
  if (!space.config.memory.enabled) return ''
  let wm = space.store.readTextFile('working-memory.md')
  if (!wm || wm.trim().length === 0) {
    wm = rebuildWorkingMemoryViews(space)
  }
  const stats = space.index.getStats()
  return [
    `[Character Identity: ${space.config.name} (id=${space.characterId}) | Indexed memories: ${stats.total}, Workers: ${stats.workerCount}]`,
    wm.trim(),
  ].join('\n\n')
}
