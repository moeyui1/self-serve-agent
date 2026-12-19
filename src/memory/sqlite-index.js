/**
 * Derived SQLite FTS5 + metadata + lightweight knowledge-graph + worker registry
 * index for a single Character (`./memory/<characterId>/.index/memory.sqlite`).
 *
 * Uses Node.js built-in `node:sqlite` (`DatabaseSync`) — zero native build dependencies.
 * Can be deleted at any time and rebuilt 100% deterministically from Markdown files.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { buildFtsMatchQuery, tokenizeForFts } from './tokenizer.js'
import { IMPORTANCE_WEIGHT } from './types.js'

const SCHEMA_VERSION = 1

export class SqliteMemoryIndex {
  /**
   * @param {string} dbPath - Path to `.index/memory.sqlite` (or `:memory:` for tests)
   */
  constructor(dbPath) {
    this.dbPath = dbPath
    /** @type {DatabaseSync | null} */
    this.db = null
  }

  open() {
    if (this.db !== null) return this.db
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true })
    }
    const db = new DatabaseSync(this.dbPath)
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec('PRAGMA foreign_keys = ON;')
    this._ensureSchema(db)
    this.db = db
    return db
  }

  close() {
    if (this.db !== null) {
      try { this.db.close() } catch { /* ignore */ }
      this.db = null
    }
  }

  _ensureSchema(db) {
    const versionRow = db.prepare('PRAGMA user_version').get()
    const currentVersion = Number(versionRow?.user_version ?? 0)
    if (currentVersion !== SCHEMA_VERSION) {
      db.exec(`
        DROP TABLE IF EXISTS memories_fts;
        DROP TABLE IF EXISTS memory_edges;
        DROP TABLE IF EXISTS memories;
        DROP TABLE IF EXISTS workers;
      `)
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        character_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        file_path TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        importance TEXT NOT NULL,
        confidence REAL NOT NULL,
        tags_json TEXT NOT NULL,
        entities_json TEXT NOT NULL,
        supersedes_json TEXT NOT NULL,
        superseded_by TEXT,
        related_ids_json TEXT NOT NULL,
        related_workers_json TEXT NOT NULL,
        source_refs_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_recalled_at TEXT,
        recall_count INTEGER NOT NULL DEFAULT 0,
        file_mtime_ms INTEGER NOT NULL,
        content_hash TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_kind_status ON memories(kind, status);
      CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        id UNINDEXED,
        title_tokenized,
        tags_entities_tokenized,
        body_tokenized,
        tokenize = 'unicode61 remove_diacritics 2'
      );

      CREATE TABLE IF NOT EXISTS memory_edges (
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        PRIMARY KEY (src_id, dst_id, relation)
      );

      CREATE INDEX IF NOT EXISTS idx_edges_dst ON memory_edges(dst_id);

      CREATE TABLE IF NOT EXISTS workers (
        worker_name TEXT PRIMARY KEY,
        child_session_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        cwd TEXT NOT NULL,
        status TEXT NOT NULL,
        last_summary TEXT NOT NULL DEFAULT '',
        related_memory_ids_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        last_active_at TEXT NOT NULL
      );
    `)
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`)
  }

  /**
   * Return map of indexed `file_path -> { id, file_mtime_ms, content_hash }`.
   * @returns {Map<string, { id: string, file_mtime_ms: number, content_hash: string }>}
   */
  getIndexedFileStates() {
    const db = this.open()
    const rows = db.prepare('SELECT id, file_path, file_mtime_ms, content_hash FROM memories').all()
    const map = new Map()
    for (const r of rows) {
      map.set(r.file_path, {
        id: r.id,
        file_mtime_ms: Number(r.file_mtime_ms),
        content_hash: r.content_hash,
      })
    }
    return map
  }

  /**
   * Insert or update one parsed memory card and its FTS + graph edges.
   * @param {ReturnType<import('./types.js').normalizeMemoryRecord>} record
   * @param {number} mtimeMs
   * @param {string} contentHash
   */
  upsertMemory(record, mtimeMs, contentHash) {
    const db = this.open()
    // Remove any stale row claiming either the same id or the same file_path
    const existingByPath = db.prepare('SELECT id FROM memories WHERE file_path = ?').get(record.filePath)
    if (existingByPath && existingByPath.id !== record.id) {
      this.deleteMemoryById(existingByPath.id)
    }
    this.deleteMemoryById(record.id)

    db.prepare(`
      INSERT INTO memories (
        id, character_id, kind, file_path, title, summary, body,
        status, importance, confidence,
        tags_json, entities_json, supersedes_json, superseded_by,
        related_ids_json, related_workers_json, source_refs_json,
        created_at, updated_at, last_recalled_at, recall_count,
        file_mtime_ms, content_hash
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?
      )
    `).run(
      record.id,
      record.character_id,
      record.kind,
      record.filePath,
      record.title,
      record.summary,
      record.body,
      record.status,
      record.importance,
      record.confidence,
      JSON.stringify(record.tags),
      JSON.stringify(record.entities),
      JSON.stringify(record.supersedes),
      record.superseded_by,
      JSON.stringify(record.related_ids),
      JSON.stringify(record.related_workers),
      JSON.stringify(record.source_refs),
      record.created_at,
      record.updated_at,
      record.last_recalled_at,
      record.recall_count,
      mtimeMs,
      contentHash,
    )

    const tagsEntitiesText = [...record.tags, ...record.entities].join(' ')
    db.prepare(`
      INSERT INTO memories_fts (id, title_tokenized, tags_entities_tokenized, body_tokenized)
      VALUES (?, ?, ?, ?)
    `).run(
      record.id,
      tokenizeForFts(record.title),
      tokenizeForFts(tagsEntitiesText),
      tokenizeForFts(`${record.summary}\n${record.body}`),
    )

    // Populate explicit graph edges
    const insertEdge = db.prepare(`
      INSERT OR REPLACE INTO memory_edges (src_id, dst_id, relation, weight)
      VALUES (?, ?, ?, ?)
    `)
    for (const target of record.supersedes) {
      insertEdge.run(record.id, target, 'supersedes', 1.2)
    }
    for (const target of record.related_ids) {
      insertEdge.run(record.id, target, 'relates_to', 1.0)
    }
    for (const worker of record.related_workers) {
      insertEdge.run(record.id, `worker:${worker}`, 'handled_by_worker', 1.0)
    }

    // Automatic entity & worker co-occurrence linking (bounded top-6 siblings for O(N) graph growth)
    if (record.status === 'active') {
      this._linkSharedEntitiesAndWorkers(db, record, insertEdge)
    }
  }

  _linkSharedEntitiesAndWorkers(db, record, insertEdge) {
    const myEntities = new Set(
      (record.entities || []).map(e => String(e).toLowerCase().trim()).filter(e => e.length >= 2),
    )
    const myWorkers = new Set(
      (record.related_workers || []).map(w => String(w).toLowerCase().trim()).filter(Boolean),
    )
    if (myEntities.size === 0 && myWorkers.size === 0) return

    const siblings = db.prepare(`
      SELECT id, entities_json, related_workers_json
      FROM memories
      WHERE status = 'active' AND id != ?
      ORDER BY updated_at DESC
      LIMIT 200
    `).all(record.id)

    const entityMatches = []
    const workerMatches = []
    for (const sib of siblings) {
      if (myEntities.size > 0) {
        const sibEnts = safeJsonParse(sib.entities_json, [])
        let shared = 0
        for (const e of sibEnts) {
          if (myEntities.has(String(e).toLowerCase().trim())) shared += 1
        }
        if (shared > 0) entityMatches.push({ id: sib.id, shared })
      }
      if (myWorkers.size > 0) {
        const sibWks = safeJsonParse(sib.related_workers_json, [])
        let shared = 0
        for (const w of sibWks) {
          if (myWorkers.has(String(w).toLowerCase().trim())) shared += 1
        }
        if (shared > 0) workerMatches.push({ id: sib.id, shared })
      }
    }

    entityMatches.sort((a, b) => b.shared - a.shared)
    for (const m of entityMatches.slice(0, 6)) {
      const weight = Math.min(1.0, Math.round((0.55 + 0.15 * m.shared) * 100) / 100)
      insertEdge.run(record.id, m.id, 'shares_entity', weight)
    }

    workerMatches.sort((a, b) => b.shared - a.shared)
    for (const m of workerMatches.slice(0, 6)) {
      insertEdge.run(record.id, m.id, 'shares_worker', 0.8)
    }
  }

  /** Inspect graph edges connected to one memory card id. */
  getEdgesFor(id) {
    const db = this.open()
    return db.prepare(`
      SELECT src_id, dst_id, relation, weight
      FROM memory_edges
      WHERE src_id = ? OR dst_id = ?
      ORDER BY weight DESC
    `).all(id, id)
  }

  deleteMemoryById(id) {
    const db = this.open()
    db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id)
    db.prepare('DELETE FROM memory_edges WHERE src_id = ?').run(id)
    db.prepare("DELETE FROM memory_edges WHERE dst_id = ? AND relation IN ('shares_entity', 'shares_worker')").run(id)
    db.prepare('DELETE FROM memories WHERE id = ?').run(id)
  }

  deleteMemoryByPath(filePath) {
    const db = this.open()
    const row = db.prepare('SELECT id FROM memories WHERE file_path = ?').get(filePath)
    if (row) this.deleteMemoryById(row.id)
  }

  /** Clear all memory rows for a full reindex (preserving workers table). */
  clearMemories() {
    const db = this.open()
    db.exec('DELETE FROM memories_fts; DELETE FROM memory_edges; DELETE FROM memories;')
  }

  getById(id) {
    const db = this.open()
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
    return row ? hydrateMemoryRow(row) : null
  }

  /**
   * List memories with optional filters.
   * @param {{ kinds?: string[], statuses?: string[], timeFrom?: string, timeTo?: string, limit?: number }} [filter]
   */
  listMemories(filter = {}) {
    const db = this.open()
    const clauses = []
    const params = []
    if (Array.isArray(filter.kinds) && filter.kinds.length > 0) {
      clauses.push(`kind IN (${filter.kinds.map(() => '?').join(', ')})`)
      params.push(...filter.kinds)
    }
    if (Array.isArray(filter.statuses) && filter.statuses.length > 0) {
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`)
      params.push(...filter.statuses)
    }
    if (filter.timeFrom) {
      clauses.push('updated_at >= ?')
      params.push(filter.timeFrom)
    }
    if (filter.timeTo) {
      clauses.push('updated_at <= ?')
      params.push(filter.timeTo)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = Math.min(500, Math.max(1, Number(filter.limit) || 100))
    const rows = db.prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, limit)
    return rows.map(hydrateMemoryRow)
  }

  /**
   * Hybrid FTS5 + metadata-weighted search with optional 1-hop graph expansion.
   * @param {{ query: string, kinds?: string[], statuses?: string[], entities?: string[], timeFrom?: string, timeTo?: string, limit?: number, expandGraph?: boolean }} opts
   */
  search(opts) {
    const db = this.open()
    const statuses = Array.isArray(opts.statuses) && opts.statuses.length > 0 ? opts.statuses : ['active']
    const limit = Math.min(100, Math.max(1, Number(opts.limit) || 12))
    const matchExpr = buildFtsMatchQuery(opts.query || '')

    /** @type {Map<string, { memory: ReturnType<typeof hydrateMemoryRow>, score: number, via: string }>} */
    const scored = new Map()

    if (matchExpr) {
      const clauses = ['memories_fts MATCH ?']
      const params = [matchExpr]
      clauses.push(`m.status IN (${statuses.map(() => '?').join(', ')})`)
      params.push(...statuses)
      if (Array.isArray(opts.kinds) && opts.kinds.length > 0) {
        clauses.push(`m.kind IN (${opts.kinds.map(() => '?').join(', ')})`)
        params.push(...opts.kinds)
      }
      if (opts.timeFrom) {
        clauses.push('m.updated_at >= ?')
        params.push(opts.timeFrom)
      }
      if (opts.timeTo) {
        clauses.push('m.updated_at <= ?')
        params.push(opts.timeTo)
      }

      const sql = `
        SELECT m.*, bm25(memories_fts, 4.0, 2.5, 1.0) AS rank_score
        FROM memories_fts
        JOIN memories m ON m.id = memories_fts.id
        WHERE ${clauses.join(' AND ')}
        ORDER BY rank_score ASC
        LIMIT ?
      `
      const rows = db.prepare(sql).all(...params, limit * 3)
      for (const row of rows) {
        const mem = hydrateMemoryRow(row)
        // bm25 is negative (more negative = better match); convert to positive strength
        const bm25Strength = Math.abs(Number(row.rank_score) || 0) + 0.5
        const score = computeCompositeScore(mem, bm25Strength)
        scored.set(mem.id, { memory: mem, score, via: 'fts' })
      }
    }

    // Direct entity match boost / fallback
    if (Array.isArray(opts.entities) && opts.entities.length > 0) {
      const wanted = opts.entities.map(e => String(e).toLowerCase().trim()).filter(Boolean)
      if (wanted.length > 0) {
        const candidates = this.listMemories({
          kinds: opts.kinds,
          statuses,
          timeFrom: opts.timeFrom,
          timeTo: opts.timeTo,
          limit: 200,
        })
        for (const mem of candidates) {
          const hay = [...mem.entities, ...mem.tags, mem.title].map(s => s.toLowerCase())
          let hits = 0
          for (const w of wanted) {
            if (hay.some(h => h.includes(w) || w.includes(h))) hits += 1
          }
          if (hits > 0) {
            const boost = computeCompositeScore(mem, hits * 3.0)
            const prev = scored.get(mem.id)
            if (prev) prev.score += boost * 0.6
            else scored.set(mem.id, { memory: mem, score: boost, via: 'entity' })
          }
        }
      }
    }

    // If query was empty (filter-only browsing), return newest filtered entries
    if (!matchExpr && scored.size === 0) {
      const list = this.listMemories({
        kinds: opts.kinds,
        statuses,
        timeFrom: opts.timeFrom,
        timeTo: opts.timeTo,
        limit,
      })
      return list.map(m => ({ memory: m, score: computeCompositeScore(m, 1.0), via: 'recent' }))
    }

    // Optional 1-hop graph expansion from top seeds
    if (opts.expandGraph !== false && scored.size > 0) {
      const topSeeds = [...scored.values()]
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
      for (const seed of topSeeds) {
        const neighborRows = db.prepare(`
          SELECT dst_id AS nid, weight FROM memory_edges WHERE src_id = ?
          UNION
          SELECT src_id AS nid, weight FROM memory_edges WHERE dst_id = ?
        `).all(seed.memory.id, seed.memory.id)
        for (const n of neighborRows) {
          if (typeof n.nid !== 'string' || n.nid.startsWith('worker:') || scored.has(n.nid)) continue
          const neighbor = this.getById(n.nid)
          if (!neighbor || !statuses.includes(neighbor.status)) continue
          if (Array.isArray(opts.kinds) && opts.kinds.length > 0 && !opts.kinds.includes(neighbor.kind)) continue
          scored.set(neighbor.id, {
            memory: neighbor,
            score: seed.score * 0.55 * (Number(n.weight) || 1.0),
            via: `graph:${seed.memory.id}`,
          })
        }
      }
    }

    return [...scored.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
  }

  /**
   * Increment recall stats directly in SQLite (Markdown frontmatter synced separately when needed).
   * @param {string} id
   * @param {string} isoTime
   */
  recordRecall(id, isoTime) {
    const db = this.open()
    db.prepare(`
      UPDATE memories
      SET recall_count = recall_count + 1, last_recalled_at = ?
      WHERE id = ?
    `).run(isoTime, id)
  }

  /** Return aggregate counts by kind and status. */
  getStats() {
    const db = this.open()
    const byKind = {}
    const byStatus = {}
    let total = 0
    for (const row of db.prepare('SELECT kind, status, COUNT(*) AS cnt FROM memories GROUP BY kind, status').all()) {
      const cnt = Number(row.cnt)
      total += cnt
      byKind[row.kind] = (byKind[row.kind] || 0) + cnt
      byStatus[row.status] = (byStatus[row.status] || 0) + cnt
    }
    const workerCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM workers').get()?.cnt || 0)
    return { total, byKind, byStatus, workerCount }
  }

  // ---- Workers table ----

  upsertWorker(worker) {
    const db = this.open()
    db.prepare(`
      INSERT INTO workers (
        worker_name, child_session_id, topic, cwd, status,
        last_summary, related_memory_ids_json, created_at, last_active_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(worker_name) DO UPDATE SET
        child_session_id = excluded.child_session_id,
        topic = excluded.topic,
        cwd = excluded.cwd,
        status = excluded.status,
        last_summary = excluded.last_summary,
        related_memory_ids_json = excluded.related_memory_ids_json,
        last_active_at = excluded.last_active_at
    `).run(
      worker.worker_name,
      worker.child_session_id,
      worker.topic,
      worker.cwd,
      worker.status,
      worker.last_summary || '',
      JSON.stringify(worker.related_memory_ids || []),
      worker.created_at,
      worker.last_active_at,
    )
  }

  getWorker(workerName) {
    const db = this.open()
    const row = db.prepare('SELECT * FROM workers WHERE worker_name = ?').get(workerName)
    return row ? hydrateWorkerRow(row) : null
  }

  getWorkerByChildSessionId(childSessionId) {
    const db = this.open()
    const row = db.prepare('SELECT * FROM workers WHERE child_session_id = ?').get(childSessionId)
    return row ? hydrateWorkerRow(row) : null
  }

  listWorkers(status = 'all') {
    const db = this.open()
    const rows = status && status !== 'all'
      ? db.prepare('SELECT * FROM workers WHERE status = ? ORDER BY last_active_at DESC').all(status)
      : db.prepare('SELECT * FROM workers ORDER BY last_active_at DESC').all()
    return rows.map(hydrateWorkerRow)
  }
}

function safeJsonParse(str, fallback) {
  try { return JSON.parse(str) } catch { return fallback }
}

function hydrateMemoryRow(row) {
  return {
    id: row.id,
    character_id: row.character_id,
    kind: row.kind,
    filePath: row.file_path,
    title: row.title,
    summary: row.summary,
    body: row.body,
    status: row.status,
    importance: row.importance,
    confidence: Number(row.confidence),
    tags: safeJsonParse(row.tags_json, []),
    entities: safeJsonParse(row.entities_json, []),
    supersedes: safeJsonParse(row.supersedes_json, []),
    superseded_by: row.superseded_by || null,
    related_ids: safeJsonParse(row.related_ids_json, []),
    related_workers: safeJsonParse(row.related_workers_json, []),
    source_refs: safeJsonParse(row.source_refs_json, []),
    created_at: row.created_at,
    updated_at: row.updated_at,
    last_recalled_at: row.last_recalled_at || null,
    recall_count: Number(row.recall_count || 0),
  }
}

function hydrateWorkerRow(row) {
  return {
    worker_name: row.worker_name,
    child_session_id: row.child_session_id,
    topic: row.topic,
    cwd: row.cwd,
    status: row.status,
    last_summary: row.last_summary || '',
    related_memory_ids: safeJsonParse(row.related_memory_ids_json, []),
    created_at: row.created_at,
    last_active_at: row.last_active_at,
  }
}

function computeCompositeScore(mem, relevanceBase) {
  const impWeight = IMPORTANCE_WEIGHT[mem.importance] || 1.0
  const confWeight = 0.6 + 0.4 * (Number.isFinite(mem.confidence) ? mem.confidence : 0.8)
  const ageDays = Math.max(0, (Date.now() - Date.parse(mem.updated_at || '')) / 86_400_000)
  const recencyBoost = Number.isFinite(ageDays) ? 1 / (1 + ageDays / 30) : 0.5
  const freqBoost = 1 + Math.min(0.5, Math.log1p(mem.recall_count || 0) * 0.15)
  return relevanceBase * impWeight * confWeight * (0.75 + 0.25 * recencyBoost) * freqBoost
}
