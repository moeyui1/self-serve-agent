/**
 * Per-character bounded cognitive activity ledger (`./memory/<characterId>/.index/activity.jsonl`).
 *
 * Records structured, human-readable trace entries for every cognitive action:
 *   - `recall`       — associative recall queries & selected memory/worker ids
 *   - `consolidate`  — slice consolidation episodes, knowledge ops, loop ops
 *   - `compact`      — archive-pointer surface folding
 *   - `worker`       — worker dispatch, resume, settlement distillation, archive
 *   - `deep-sleep`   — reflection promotions, merges, forgetting-curve archival
 *   - `memory`       — manual/model upsert, forget, pin toggle, reindex
 *   - `character`    — rename, config update, persona edit
 *
 * Bounded to the newest 300 entries (auto-compacted on append) so disk usage
 * stays tiny even across years of continuous use.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import { atomicWriteFileSync } from './frontmatter.js'
import { localIsoNow } from './types.js'

const MAX_ACTIVITY_ENTRIES = 300
const TRIM_TRIGGER_LINES = 360

export class ActivityLog {
  /**
   * @param {string} filePath - Absolute path to `.index/activity.jsonl`
   */
  constructor(filePath) {
    this.filePath = filePath
    this._approxLines = -1
  }

  /**
   * Append one structured activity record.
   * @param {{
   *   type: 'recall' | 'consolidate' | 'compact' | 'worker' | 'deep-sleep' | 'memory' | 'character',
   *   summary: string,
   *   details?: Record<string, any>,
   * }} entry
   */
  append(entry) {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true })
      const record = {
        id: `act_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
        time: localIsoNow(),
        type: String(entry.type || 'memory'),
        summary: String(entry.summary || '').slice(0, 400),
        ...(entry.details && typeof entry.details === 'object' ? { details: entry.details } : {}),
      }
      appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8')
      if (this._approxLines < 0) {
        this._approxLines = this._countLines()
      } else {
        this._approxLines += 1
      }
      if (this._approxLines >= TRIM_TRIGGER_LINES) {
        this._trim()
      }
      return record
    } catch {
      return null
    }
  }

  /**
   * Read the newest `limit` activity records (newest first).
   * @param {{ limit?: number, type?: string }} [opts]
   */
  list(opts = {}) {
    const limit = Math.min(MAX_ACTIVITY_ENTRIES, Math.max(1, Number(opts.limit) || 60))
    const filterType = typeof opts.type === 'string' && opts.type !== 'all' ? opts.type : null
    if (!existsSync(this.filePath)) return []
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const lines = raw.split('\n').filter(l => l.trim().length > 0)
      this._approxLines = lines.length
      const items = []
      for (let i = lines.length - 1; i >= 0 && items.length < limit; i -= 1) {
        try {
          const parsed = JSON.parse(lines[i])
          if (filterType && parsed.type !== filterType) continue
          items.push(parsed)
        } catch { /* skip corrupt line */ }
      }
      return items
    } catch {
      return []
    }
  }

  _countLines() {
    if (!existsSync(this.filePath)) return 0
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      return raw.split('\n').filter(Boolean).length
    } catch {
      return 0
    }
  }

  _trim() {
    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const lines = raw.split('\n').filter(l => l.trim().length > 0)
      const kept = lines.slice(-MAX_ACTIVITY_ENTRIES)
      atomicWriteFileSync(this.filePath, `${kept.join('\n')}\n`)
      this._approxLines = kept.length
    } catch { /* ignore */ }
  }
}
