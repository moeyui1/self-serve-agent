/**
 * CharacterSpace: owns one Character's complete, physically isolated directory
 * `./memory/<characterId>/`:
 *  - `character.yaml` (independent configuration)
 *  - `persona.md` & `worker-persona.md`
 *  - MarkdownMemoryStore (source of truth)
 *  - SqliteMemoryIndex (derived FTS5 + graph + workers index)
 *  - `.index/state.json` (consolidation cursor, deep sleep watermark, stats)
 *  - Per-character serialized write mutex (zero lock contention across characters)
 */

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
  atomicWriteFileSync,
  parseYaml,
  stringifyYaml,
} from '../memory/frontmatter.js'
import { MarkdownMemoryStore } from '../memory/markdown-store.js'
import { SqliteMemoryIndex } from '../memory/sqlite-index.js'
import { ActivityLog } from '../memory/activity-log.js'
import { rebuildWorkingMemoryViews } from '../memory/working-memory.js'
import { localIsoNow } from '../memory/types.js'
import {
  createDefaultCharacterConfig,
  deepMergeCharacterConfig,
  DEFAULT_MAIN_PERSONA,
  DEFAULT_WORKER_PERSONA,
} from './defaults.js'

const DEFAULT_STATE = Object.freeze({
  last_consolidated_seq: -1,
  last_consolidated_at: null,
  last_deep_sleep_date: null,
  last_deep_sleep_at: null,
  consolidation_count: 0,
  archived_episode_ids: [],
  last_model_route: null,
})

export class CharacterSpace {
  /**
   * @param {string} characterDir - Absolute path `./memory/<characterId>`
   * @param {string} characterId - Root DSH SessionId
   * @param {{ defaultCharacter?: Record<string, any>, logger?: any }} [opts]
   */
  constructor(characterDir, characterId, opts = {}) {
    this.characterDir = characterDir
    this.characterId = characterId
    this.defaultOverrides = opts.defaultCharacter || {}
    this.logger = opts.logger || console

    this.store = new MarkdownMemoryStore(characterDir, characterId, this.logger)
    this.index = new SqliteMemoryIndex(join(characterDir, '.index', 'memory.sqlite'))
    this.activity = new ActivityLog(join(characterDir, '.index', 'activity.jsonl'))

    this.configPath = join(characterDir, 'character.yaml')
    this.statePath = join(characterDir, '.index', 'state.json')
    this._configMtimeMs = 0
    this._writeChain = Promise.resolve()

    this.config = createDefaultCharacterConfig(characterId, this.defaultOverrides)
    this.state = { ...DEFAULT_STATE }
    this._initialized = false
  }

  /** Serialize any mutating operation on this character's disk/SQLite state. */
  withWriteLock(fn) {
    const run = this._writeChain.then(() => fn(), () => fn())
    this._writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** Initialize directory layout, default files if first boot, load config/state, and sync index. */
  initialize() {
    if (this._initialized) {
      this.reloadConfigIfChanged()
      return this
    }
    this.store.ensureLayout()
    mkdirSync(join(this.characterDir, '.index'), { recursive: true })

    if (!existsSync(this.configPath)) {
      this.config = createDefaultCharacterConfig(this.characterId, this.defaultOverrides)
      this._saveConfigSync()
    } else {
      this._loadConfigSync()
    }

    const mainPersonaPath = this._resolvePersonaPath(this.config.persona.mainPromptFile, 'persona.md')
    if (!existsSync(mainPersonaPath)) {
      atomicWriteFileSync(mainPersonaPath, DEFAULT_MAIN_PERSONA)
    }
    const workerPersonaPath = this._resolvePersonaPath(this.config.persona.workerPromptFile, 'worker-persona.md')
    if (!existsSync(workerPersonaPath)) {
      atomicWriteFileSync(workerPersonaPath, DEFAULT_WORKER_PERSONA)
    }

    this._loadStateSync()
    this.index.open()
    this.syncIndexIncremental()

    if (!existsSync(join(this.characterDir, 'working-memory.md'))) {
      rebuildWorkingMemoryViews(this)
    }
    this._initialized = true
    return this
  }

  close() {
    this.index.close()
    this._initialized = false
  }

  /** Check `character.yaml` mtime and reload if externally modified. Returns true if reloaded. */
  reloadConfigIfChanged() {
    if (!existsSync(this.configPath)) return false
    try {
      const mtimeMs = Math.trunc(statSync(this.configPath).mtimeMs)
      if (mtimeMs !== this._configMtimeMs) {
        this._loadConfigSync()
        return true
      }
    } catch { /* ignore */ }
    return false
  }

  /** Force reload `character.yaml` from disk. */
  reloadConfig() {
    this._loadConfigSync()
    return this.config
  }

  _loadConfigSync() {
    try {
      const raw = readFileSync(this.configPath, 'utf8')
      const parsed = parseYaml(raw)
      const base = createDefaultCharacterConfig(this.characterId, this.defaultOverrides)
      this.config = deepMergeCharacterConfig(base, parsed, this.characterId)
      this._configMtimeMs = Math.trunc(statSync(this.configPath).mtimeMs)
    } catch (error) {
      this.logger.warn?.(`[self-serve:${this.characterId}] failed to parse character.yaml; falling back to defaults: ${error instanceof Error ? error.message : String(error)}`)
      this.config = createDefaultCharacterConfig(this.characterId, this.defaultOverrides)
    }
  }

  _saveConfigSync() {
    const content = `# Self-Serve Character configuration (${this.characterId})\n# Edit freely; external edits are detected automatically or via /character reload.\n${stringifyYaml(this.config)}\n`
    atomicWriteFileSync(this.configPath, content)
    this._configMtimeMs = Math.trunc(statSync(this.configPath).mtimeMs)
  }

  _loadStateSync() {
    if (!existsSync(this.statePath)) {
      this.state = { ...DEFAULT_STATE }
      return
    }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8'))
      this.state = { ...DEFAULT_STATE, ...(parsed && typeof parsed === 'object' ? parsed : {}) }
    } catch {
      this.state = { ...DEFAULT_STATE }
    }
  }

  saveStateSync() {
    atomicWriteFileSync(this.statePath, `${JSON.stringify(this.state, null, 2)}\n`)
  }

  _resolvePersonaPath(relOrAbs, fallbackName) {
    const target = typeof relOrAbs === 'string' && relOrAbs.trim() ? relOrAbs.trim() : `./${fallbackName}`
    return resolve(this.characterDir, target)
  }

  /** Read the character's main persona prompt text (reflecting live human edits). */
  readMainPersona() {
    this.reloadConfigIfChanged()
    const file = this._resolvePersonaPath(this.config.persona.mainPromptFile, 'persona.md')
    if (existsSync(file)) {
      try { return readFileSync(file, 'utf8').trim() } catch { /* fall through */ }
    }
    return DEFAULT_MAIN_PERSONA.trim()
  }

  /** Read the character's worker persona prompt text. */
  readWorkerPersona() {
    this.reloadConfigIfChanged()
    const file = this._resolvePersonaPath(this.config.persona.workerPromptFile, 'worker-persona.md')
    if (existsSync(file)) {
      try { return readFileSync(file, 'utf8').trim() } catch { /* fall through */ }
    }
    return DEFAULT_WORKER_PERSONA.trim()
  }

  /**
   * Update character configuration and/or persona files atomically under the write lock.
   * @param {{ patch?: Record<string, any>, mainPersona?: string, workerPersona?: string }} update
   */
  async updateCharacter(update) {
    return this.withWriteLock(() => {
      this.initialize()
      if (update.patch) {
        this.config = deepMergeCharacterConfig(this.config, update.patch, this.characterId)
        this._saveConfigSync()
      }
      if (typeof update.mainPersona === 'string' && update.mainPersona.trim().length > 0) {
        const file = this._resolvePersonaPath(this.config.persona.mainPromptFile, 'persona.md')
        atomicWriteFileSync(file, `${update.mainPersona.trim()}\n`)
      }
      if (typeof update.workerPersona === 'string' && update.workerPersona.trim().length > 0) {
        const file = this._resolvePersonaPath(this.config.persona.workerPromptFile, 'worker-persona.md')
        atomicWriteFileSync(file, `${update.workerPersona.trim()}\n`)
      }
      rebuildWorkingMemoryViews(this)
      return this.config
    })
  }

  /**
   * Incrementally reconcile Markdown files on disk with SQLite index.
   * Detects external edits, new files, and deleted files in O(files) stat checks.
   * @returns {{ addedOrUpdated: number, removed: number }}
   */
  syncIndexIncremental() {
    const diskFiles = this.store.listCardFiles()
    const indexed = this.index.getIndexedFileStates()
    const seen = new Set()
    let addedOrUpdated = 0
    let removed = 0

    for (const file of diskFiles) {
      seen.add(file.relPath)
      const prev = indexed.get(file.relPath)
      if (prev && prev.file_mtime_ms === file.mtimeMs) continue
      const parsed = this.store.readCard(file.relPath)
      if (!parsed) continue
      if (prev && prev.content_hash === parsed.contentHash && prev.id === parsed.record.id) {
        // Touch mtime without full rebuild if identical content
        this.index.upsertMemory(parsed.record, parsed.mtimeMs, parsed.contentHash)
        continue
      }
      this.index.upsertMemory(parsed.record, parsed.mtimeMs, parsed.contentHash)
      addedOrUpdated += 1
    }

    for (const relPath of indexed.keys()) {
      if (!seen.has(relPath)) {
        this.index.deleteMemoryByPath(relPath)
        removed += 1
      }
    }

    return { addedOrUpdated, removed }
  }

  /** Full rebuild of SQLite memory index from Markdown source of truth. */
  async reindexAll() {
    return this.withWriteLock(() => {
      this.initialize()
      this.index.clearMemories()
      const diskFiles = this.store.listCardFiles()
      let count = 0
      for (const file of diskFiles) {
        const parsed = this.store.readCard(file.relPath)
        if (!parsed) continue
        this.index.upsertMemory(parsed.record, parsed.mtimeMs, parsed.contentHash)
        count += 1
      }
      rebuildWorkingMemoryViews(this)
      return { indexed: count }
    })
  }

  /**
   * Create or update a memory card (Markdown + SQLite + optional working memory refresh).
   * @param {Record<string, any>} input
   * @param {{ automated?: boolean, rebuildViews?: boolean }} [opts]
   */
  async upsertMemory(input, opts = {}) {
    return this.withWriteLock(() => {
      this.initialize()
      this.syncIndexIncremental()

      const existing = input.id ? this.index.getById(input.id) : null
      const written = this.store.writeCard(input, {
        existingPath: existing?.filePath,
        automated: Boolean(opts.automated),
      })
      if (written.skippedPinned) {
        return { action: 'skipped_pinned', record: written.record }
      }
      this.index.upsertMemory(written.record, written.mtimeMs, written.contentHash)

      // If this memory supersedes older ones, mark those older cards as superseded
      for (const oldId of written.record.supersedes) {
        if (oldId === written.record.id) continue
        const oldMem = this.index.getById(oldId)
        if (!oldMem || oldMem.status === 'superseded') continue
        if (opts.automated && oldMem.importance === 'pinned') continue
        const updatedOld = this.store.writeCard(
          { status: 'superseded', superseded_by: written.record.id },
          { existingPath: oldMem.filePath, automated: Boolean(opts.automated) },
        )
        if (!updatedOld.skippedPinned) {
          this.index.upsertMemory(updatedOld.record, updatedOld.mtimeMs, updatedOld.contentHash)
        }
      }

      if (opts.rebuildViews !== false) {
        rebuildWorkingMemoryViews(this)
      }
      return { action: existing ? 'updated' : 'created', record: written.record }
    })
  }

  /**
   * Soft-archive ("forget") a memory card with an audit note appended.
   * @param {string} id
   * @param {string} reason
   * @param {{ automated?: boolean }} [opts]
   */
  async forgetMemory(id, reason, opts = {}) {
    return this.withWriteLock(() => {
      this.initialize()
      this.syncIndexIncremental()
      const existing = this.index.getById(id)
      if (!existing) return null
      if (opts.automated && existing.importance === 'pinned') {
        return { action: 'skipped_pinned', record: existing }
      }
      const note = `\n\n> Archived (${localIsoNow()}): ${reason || 'requested by user'}`
      const written = this.store.writeCard(
        { status: 'archived', body: `${existing.body}${note}` },
        { existingPath: existing.filePath, automated: Boolean(opts.automated) },
      )
      this.index.upsertMemory(written.record, written.mtimeMs, written.contentHash)
      rebuildWorkingMemoryViews(this)
      return { action: 'archived', record: written.record }
    })
  }

  /** Read-only query after incremental mtime sync. */
  searchMemories(opts) {
    this.initialize()
    this.syncIndexIncremental()
    return this.index.search(opts)
  }

  /** Read a single memory card by id after incremental sync. */
  getMemory(id) {
    this.initialize()
    this.syncIndexIncremental()
    return this.index.getById(id)
  }

  /** Record recall timestamps & counts for selected memory ids. */
  recordRecalls(ids) {
    if (!Array.isArray(ids) || ids.length === 0) return
    const now = localIsoNow()
    for (const id of ids) {
      this.index.recordRecall(id, now)
    }
  }

  /** Upsert a worker record and refresh `workers/registry.md` + `working-memory.md`. */
  async upsertWorkerRecord(workerPatch) {
    return this.withWriteLock(() => {
      this.initialize()
      const existing = this.index.getWorker(workerPatch.worker_name)
      const now = localIsoNow()
      const merged = {
        worker_name: workerPatch.worker_name,
        child_session_id: workerPatch.child_session_id || existing?.child_session_id || '',
        topic: workerPatch.topic || existing?.topic || workerPatch.worker_name,
        cwd: workerPatch.cwd ?? existing?.cwd ?? '',
        status: workerPatch.status || existing?.status || 'active',
        last_summary: workerPatch.last_summary ?? existing?.last_summary ?? '',
        related_memory_ids: workerPatch.related_memory_ids ?? existing?.related_memory_ids ?? [],
        created_at: existing?.created_at || now,
        last_active_at: now,
      }
      this.index.upsertWorker(merged)
      rebuildWorkingMemoryViews(this)
      return merged
    })
  }

  /** Update consolidation cursor atomically. */
  async advanceConsolidationCursor(seq, episodeIds = []) {
    return this.withWriteLock(() => {
      this.initialize()
      if (seq > this.state.last_consolidated_seq) {
        this.state.last_consolidated_seq = seq
      }
      this.state.last_consolidated_at = localIsoNow()
      this.state.consolidation_count = (this.state.consolidation_count || 0) + 1
      if (episodeIds.length > 0) {
        const merged = new Set([...(this.state.archived_episode_ids || []), ...episodeIds])
        this.state.archived_episode_ids = [...merged].slice(-500)
      }
      this.saveStateSync()
      rebuildWorkingMemoryViews(this)
      return { ...this.state }
    })
  }

  /** Record a cognitive activity event in `.index/activity.jsonl`. */
  logActivity(type, summary, details) {
    return this.activity.append({ type, summary, details })
  }

  /** List recent cognitive activity events (newest first). */
  listActivity(opts) {
    return this.activity.list(opts)
  }

  /** Persist the most recent conversation model route so offline Deep Sleep always has a model. */
  recordModelRoute(route) {
    if (!route || typeof route.provider !== 'string' || !route.provider.trim()
      || typeof route.model !== 'string' || !route.model.trim()) return
    const next = {
      provider: route.provider.trim(),
      model: route.model.trim(),
    }
    const prev = this.state.last_model_route
    if (prev && prev.provider === next.provider && prev.model === next.model) return
    this.state.last_model_route = next
    try {
      this.saveStateSync()
    } catch { /* ignore transient state write error */ }
  }

  /** Record deep sleep execution timestamp. */
  async recordDeepSleepDone(localDateStr) {
    return this.withWriteLock(() => {
      this.initialize()
      this.state.last_deep_sleep_date = localDateStr
      this.state.last_deep_sleep_at = localIsoNow()
      this.saveStateSync()
      rebuildWorkingMemoryViews(this)
    })
  }
}
