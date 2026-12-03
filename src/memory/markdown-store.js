/**
 * Markdown Source-of-Truth store for a single Character directory (`./memory/<characterId>/`).
 *
 * Guarantees:
 * - Atomic file writes (temp file + rename).
 * - External human edits detected via mtime + size + content hash scan.
 * - Tolerant parsing: malformed files produce warnings without crashing or overwriting user files.
 * - Pinned entries (`importance: pinned`) cannot be overwritten by automated background jobs.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative, sep } from 'node:path'
import {
  atomicWriteFileSync,
  parseFrontmatter,
  stringifyFrontmatter,
} from './frontmatter.js'
import {
  defaultMemoryRelativePath,
  localIsoNow,
  normalizeMemoryRecord,
} from './types.js'

const MEMORY_SUBDIRS = Object.freeze([
  'profile',
  'knowledge/projects',
  'knowledge/people',
  'knowledge/domains',
  'knowledge/facts',
  'episodes',
  'loops',
  'workers',
])

const SCAN_ROOTS = Object.freeze(['profile', 'knowledge', 'episodes', 'loops'])

function toPosixRel(rootDir, absPath) {
  return relative(rootDir, absPath).split(sep).join('/')
}

function hashContent(content) {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Walk a directory recursively collecting `.md` files (excluding `.index` and generated views).
 * @param {string} dir
 * @param {string[]} out
 */
function walkMarkdownFiles(dir, out) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkMarkdownFiles(full, out)
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(full)
    }
  }
}

export class MarkdownMemoryStore {
  /**
   * @param {string} characterDir - Absolute directory `./memory/<characterId>`
   * @param {string} characterId
   * @param {{ warn?: (msg: string) => void }} [logger]
   */
  constructor(characterDir, characterId, logger = console) {
    this.characterDir = characterDir
    this.characterId = characterId
    this.logger = logger
  }

  /** Ensure all standard memory subdirectories exist. */
  ensureLayout() {
    mkdirSync(this.characterDir, { recursive: true })
    for (const sub of MEMORY_SUBDIRS) {
      mkdirSync(join(this.characterDir, sub), { recursive: true })
    }
  }

  /**
   * List all memory card files with their mtime and size (for incremental sync).
   * @returns {Array<{ relPath: string, absPath: string, mtimeMs: number, size: number }>}
   */
  listCardFiles() {
    const absPaths = []
    for (const root of SCAN_ROOTS) {
      walkMarkdownFiles(join(this.characterDir, root), absPaths)
    }
    const items = []
    for (const absPath of absPaths) {
      const relPath = toPosixRel(this.characterDir, absPath)
      // Skip curated summary view files if any exist at the root of loops/
      if (relPath === 'loops/open-loops.md' || relPath === 'workers/registry.md') continue
      try {
        const st = statSync(absPath)
        items.push({ relPath, absPath, mtimeMs: Math.trunc(st.mtimeMs), size: st.size })
      } catch {
        // File vanished between readdir and stat; skip safely.
      }
    }
    return items
  }

  /**
   * Read and parse one Markdown memory card.
   * Returns `null` if file cannot be read or is completely unparseable.
   * @param {string} relPath
   * @returns {{ record: ReturnType<typeof normalizeMemoryRecord>, mtimeMs: number, contentHash: string } | null}
   */
  readCard(relPath) {
    const absPath = join(this.characterDir, relPath)
    if (!existsSync(absPath)) return null
    try {
      const st = statSync(absPath)
      const raw = readFileSync(absPath, 'utf8')
      const { frontmatter, body, parseWarning } = parseFrontmatter(raw)
      if (parseWarning) {
        this.logger.warn?.(`[self-serve:${this.characterId}] frontmatter warning in ${relPath}: ${parseWarning}`)
      }
      const inferredKind = this._inferKindFromPath(relPath)
      const fallbackId = relPath.replace(/\.md$/i, '').replace(/[^\p{L}\p{N}_-]+/gu, '_')
      const record = normalizeMemoryRecord(
        {
          id: frontmatter.id || fallbackId,
          kind: frontmatter.kind || inferredKind,
          ...frontmatter,
          body,
        },
        { characterId: this.characterId, filePath: relPath },
      )
      return {
        record,
        mtimeMs: Math.trunc(st.mtimeMs),
        contentHash: hashContent(raw),
      }
    } catch (error) {
      this.logger.warn?.(`[self-serve:${this.characterId}] failed reading memory card ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /**
   * Write (create or update) a memory card atomically.
   * @param {Record<string, any>} input
   * @param {{ existingPath?: string, automated?: boolean }} [opts]
   * @returns {{ record: ReturnType<typeof normalizeMemoryRecord>, mtimeMs: number, contentHash: string, skippedPinned?: boolean }}
   */
  writeCard(input, opts = {}) {
    this.ensureLayout()
    const existing = opts.existingPath ? this.readCard(opts.existingPath) : null
    if (existing && opts.automated && existing.record.importance === 'pinned') {
      return { ...existing, skippedPinned: true }
    }

    const now = localIsoNow()
    const mergedRaw = existing
      ? {
          ...existing.record,
          ...input,
          id: existing.record.id,
          created_at: existing.record.created_at,
          updated_at: now,
          // Preserve recall counters unless explicitly provided
          recall_count: input.recall_count ?? existing.record.recall_count,
          last_recalled_at: input.last_recalled_at ?? existing.record.last_recalled_at,
        }
      : {
          ...input,
          created_at: input.created_at || now,
          updated_at: now,
        }

    const relPath = opts.existingPath || defaultMemoryRelativePath(
      mergedRaw.kind || 'fact',
      mergedRaw.id,
      mergedRaw.title || mergedRaw.id,
      mergedRaw.created_at,
    )
    const record = normalizeMemoryRecord(mergedRaw, {
      characterId: this.characterId,
      filePath: relPath,
    })

    const frontmatter = {
      id: record.id,
      character_id: record.character_id,
      kind: record.kind,
      title: record.title,
      status: record.status,
      confidence: record.confidence,
      importance: record.importance,
      tags: record.tags,
      entities: record.entities,
      created_at: record.created_at,
      updated_at: record.updated_at,
      last_recalled_at: record.last_recalled_at,
      recall_count: record.recall_count,
      supersedes: record.supersedes,
      superseded_by: record.superseded_by,
      related_ids: record.related_ids,
      related_workers: record.related_workers,
      source_refs: record.source_refs,
    }

    const markdown = stringifyFrontmatter(frontmatter, record.body)
    const absPath = join(this.characterDir, relPath)
    atomicWriteFileSync(absPath, markdown)
    const st = statSync(absPath)
    return {
      record,
      mtimeMs: Math.trunc(st.mtimeMs),
      contentHash: hashContent(markdown),
    }
  }

  /**
   * Read a plain text/Markdown file relative to this character directory.
   * @param {string} relPath
   * @returns {string | null}
   */
  readTextFile(relPath) {
    const absPath = join(this.characterDir, relPath)
    if (!existsSync(absPath)) return null
    try {
      return readFileSync(absPath, 'utf8')
    } catch {
      return null
    }
  }

  /**
   * Write a plain text/Markdown file atomically relative to this character directory.
   * @param {string} relPath
   * @param {string} content
   */
  writeTextFile(relPath, content) {
    atomicWriteFileSync(join(this.characterDir, relPath), content)
  }

  _inferKindFromPath(relPath) {
    if (relPath.startsWith('episodes/')) return 'episode'
    if (relPath.startsWith('knowledge/projects/')) return 'project'
    if (relPath.startsWith('knowledge/people/')) return 'person'
    if (relPath.startsWith('knowledge/domains/')) return 'domain'
    if (relPath.startsWith('profile/pref-')) return 'preference'
    if (relPath.startsWith('profile/rule-')) return 'rule'
    if (relPath.startsWith('profile/')) return 'profile'
    if (relPath.startsWith('loops/')) return 'loop'
    return 'fact'
  }
}
