/**
 * CharacterRegistry: maps each top-level `self-serve` DSH SessionId (`characterId`)
 * to its physically isolated `CharacterSpace` under `<memoryRootDir>/<safeDirName>/`.
 *
 * Maintains `<memoryRootDir>/characters.json` as a quick catalog of all known
 * characters so `/character list` and deep sleep scheduling can enumerate them
 * without activating offline DSH sessions.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { atomicWriteFileSync } from '../memory/frontmatter.js'
import { localIsoNow } from '../memory/types.js'
import { CharacterSpace } from './character-space.js'

/**
 * Turn an arbitrary DSH sessionId into a safe, collision-resistant directory segment.
 * Keeps readable session ids intact (`session-abc...`) while escaping Windows-illegal chars.
 * @param {string} characterId
 * @returns {string}
 */
export function safeCharacterDirName(characterId) {
  return String(characterId).replace(/[^a-zA-Z0-9._-]/g, '_')
}

export class CharacterRegistry {
  /**
   * @param {string} memoryRootDir
   * @param {{ defaultCharacter?: Record<string, any>, logger?: any }} [opts]
   */
  constructor(memoryRootDir, opts = {}) {
    this.memoryRootDir = memoryRootDir
    this.defaultCharacter = opts.defaultCharacter || {}
    this.logger = opts.logger || console
    this.catalogPath = join(memoryRootDir, 'characters.json')
    /** @type {Map<string, CharacterSpace>} */
    this.spaces = new Map()
    /** @type {Map<string, { id: string, dirName: string, name: string, bio: string, created_at: string, last_active_at: string }>} */
    this.catalog = new Map()
    this._loadCatalog()
  }

  _loadCatalog() {
    mkdirSync(this.memoryRootDir, { recursive: true })
    if (existsSync(this.catalogPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.catalogPath, 'utf8'))
        if (Array.isArray(parsed?.characters)) {
          for (const entry of parsed.characters) {
            if (entry && typeof entry.id === 'string') {
              this.catalog.set(entry.id, entry)
            }
          }
        }
      } catch (err) {
        this.logger.warn?.(`[self-serve] failed reading characters.json: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Also discover any character directories that exist on disk (e.g. after characters.json deletion)
    try {
      for (const entry of readdirSync(this.memoryRootDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        const cfgFile = join(this.memoryRootDir, entry.name, 'character.yaml')
        if (!existsSync(cfgFile)) continue
        const already = [...this.catalog.values()].some(c => c.dirName === entry.name)
        if (!already) {
          const space = this.getOrCreate(entry.name)
          this._touchCatalogEntry(space)
        }
      }
    } catch { /* ignore */ }
  }

  _saveCatalog() {
    const payload = {
      updated_at: localIsoNow(),
      characters: [...this.catalog.values()].sort((a, b) =>
        String(b.last_active_at || '').localeCompare(String(a.last_active_at || '')),
      ),
    }
    atomicWriteFileSync(this.catalogPath, `${JSON.stringify(payload, null, 2)}\n`)
  }

  _touchCatalogEntry(space) {
    const dirName = safeCharacterDirName(space.characterId)
    this.catalog.set(space.characterId, {
      id: space.characterId,
      dirName,
      name: space.config.name,
      bio: space.config.bio || '',
      created_at: space.config.created_at || localIsoNow(),
      last_active_at: localIsoNow(),
    })
    this._saveCatalog()
  }

  /**
   * Get or lazily initialize the isolated CharacterSpace for a top-level SessionId.
   * @param {string} characterId
   * @returns {CharacterSpace}
   */
  getOrCreate(characterId) {
    let space = this.spaces.get(characterId)
    if (!space) {
      const dirName = safeCharacterDirName(characterId)
      const dir = join(this.memoryRootDir, dirName)
      space = new CharacterSpace(dir, characterId, {
        defaultCharacter: this.defaultCharacter,
        logger: this.logger,
      })
      space.initialize()
      this.spaces.set(characterId, space)
      this._touchCatalogEntry(space)
    } else {
      space.reloadConfigIfChanged()
    }
    return space
  }

  /**
   * Return an existing CharacterSpace without creating a new directory if unknown.
   * @param {string} characterId
   * @returns {CharacterSpace | null}
   */
  getIfExists(characterId) {
    if (this.spaces.has(characterId)) {
      const space = this.spaces.get(characterId)
      space.reloadConfigIfChanged()
      return space
    }
    const dirName = safeCharacterDirName(characterId)
    const cfgFile = join(this.memoryRootDir, dirName, 'character.yaml')
    if (!existsSync(cfgFile)) return null
    return this.getOrCreate(characterId)
  }

  /** Sync metadata after a character rename or configuration update. */
  refreshCatalogEntry(space) {
    this._touchCatalogEntry(space)
  }

  /** List all known characters with lightweight stats. */
  listCharacters() {
    this._loadCatalog()
    return [...this.catalog.values()].map((entry) => {
      const space = this.getIfExists(entry.id)
      const stats = space ? space.index.getStats() : { total: 0, workerCount: 0 }
      return {
        ...entry,
        name: space?.config.name || entry.name,
        bio: space?.config.bio || entry.bio,
        memoryEnabled: space?.config.memory.enabled ?? true,
        memoryCount: stats.total,
        workerCount: stats.workerCount,
        dir: join(this.memoryRootDir, entry.dirName),
      }
    })
  }

  /**
   * Resolve a readable CharacterSpace for cross-character read-only queries.
   * Strict allowlist: `targetCharacterId` must be either `callerCharacterId` itself
   * or explicitly listed in caller's `memory.readableCharacterIds`.
   * @param {string} callerCharacterId
   * @param {string} [targetCharacterId]
   * @returns {{ space: CharacterSpace, isExternal: boolean }}
   */
  resolveReadableSpace(callerCharacterId, targetCharacterId) {
    const caller = this.getOrCreate(callerCharacterId)
    if (!targetCharacterId || targetCharacterId === callerCharacterId) {
      return { space: caller, isExternal: false }
    }
    const allowed = caller.config.memory.readableCharacterIds || []
    if (!allowed.includes(targetCharacterId)) {
      throw new Error(
        `Access denied: character "${callerCharacterId}" is not authorized to read memory of "${targetCharacterId}". `
        + 'Add the target id to memory.readableCharacterIds in character.yaml to grant read-only access.',
      )
    }
    const target = this.getIfExists(targetCharacterId)
    if (!target) {
      throw new Error(`Target character "${targetCharacterId}" was not found.`)
    }
    return { space: target, isExternal: true }
  }

  /** Close all open SQLite handles cleanly on plugin unload. */
  disposeAll() {
    for (const space of this.spaces.values()) {
      space.close()
    }
    this.spaces.clear()
  }
}
