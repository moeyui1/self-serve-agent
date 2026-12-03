/**
 * Shared vocabulary and validation helpers for the layered memory system.
 */

export const MEMORY_KINDS = Object.freeze([
  'episode',
  'project',
  'person',
  'domain',
  'fact',
  'preference',
  'rule',
  'loop',
  'profile',
])

export const MEMORY_STATUSES = Object.freeze(['active', 'superseded', 'archived'])
export const MEMORY_IMPORTANCES = Object.freeze(['low', 'medium', 'high', 'pinned'])

export const IMPORTANCE_WEIGHT = Object.freeze({
  low: 0.7,
  medium: 1.0,
  high: 1.35,
  pinned: 1.8,
})

/**
 * Normalize an arbitrary string into a safe ASCII/CJK filename slug.
 * @param {string} input
 * @param {number} [maxLen]
 * @returns {string}
 */
export function slugify(input, maxLen = 40) {
  const cleaned = String(input || 'item')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
  const trimmed = [...cleaned].slice(0, maxLen).join('').replace(/-+$/g, '')
  return trimmed || 'item'
}

/**
 * Generate a compact, sortable memory id.
 * @param {string} kind
 * @param {Date} [now]
 * @returns {string}
 */
export function generateMemoryId(kind, now = new Date()) {
  const prefixMap = {
    episode: 'ep',
    project: 'proj',
    person: 'ppl',
    domain: 'dom',
    fact: 'fact',
    preference: 'pref',
    rule: 'rule',
    loop: 'loop',
    profile: 'prof',
  }
  const prefix = prefixMap[kind] || 'mem'
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  const rand = Math.random().toString(36).slice(2, 7)
  return `${prefix}_${y}${m}${d}_${rand}`
}

/**
 * Format an ISO-8601 timestamp with local offset (e.g. +08:00).
 * @param {Date} [date]
 * @returns {string}
 */
export function localIsoNow(date = new Date()) {
  const offsetMin = -date.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMin)
  const hh = String(Math.floor(abs / 60)).padStart(2, '0')
  const mm = String(abs % 60).padStart(2, '0')
  const pad2 = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
    + `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}${sign}${hh}:${mm}`
}

/**
 * Determine the relative Markdown file path for a memory item inside a character directory.
 * Single-card kinds get dedicated files; profile/preference/rule/loop items can be
 * written either as individual cards or inside canonical collection files.
 * For maximum clarity and conflict-free human editing, every memory item gets its own
 * Markdown card organized by semantic folder, while `working-memory.md`,
 * `profile/summary.md`, `loops/open-loops.md`, and `workers/registry.md` act as curated views.
 * @param {string} kind
 * @param {string} id
 * @param {string} title
 * @param {string} [createdAt]
 * @returns {string}
 */
export function defaultMemoryRelativePath(kind, id, title, createdAt) {
  const slug = slugify(title, 36)
  const isoDate = (createdAt || localIsoNow()).slice(0, 10)
  const ym = isoDate.slice(0, 7)
  switch (kind) {
    case 'episode':
      return `episodes/${ym}/${isoDate}-${id}-${slug}.md`
    case 'project':
      return `knowledge/projects/${id}-${slug}.md`
    case 'person':
      return `knowledge/people/${id}-${slug}.md`
    case 'domain':
      return `knowledge/domains/${id}-${slug}.md`
    case 'fact':
      return `knowledge/facts/${id}-${slug}.md`
    case 'profile':
      return `profile/identity-${id}-${slug}.md`
    case 'preference':
      return `profile/pref-${id}-${slug}.md`
    case 'rule':
      return `profile/rule-${id}-${slug}.md`
    case 'loop':
      return `loops/${id}-${slug}.md`
    default:
      return `knowledge/facts/${id}-${slug}.md`
  }
}

/**
 * Normalize an incoming memory record with safe defaults.
 * @param {Record<string, any>} raw
 * @param {{ characterId: string, filePath?: string }} defaults
 */
export function normalizeMemoryRecord(raw, defaults) {
  const now = localIsoNow()
  const kind = MEMORY_KINDS.includes(raw.kind) ? raw.kind : 'fact'
  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : generateMemoryId(kind)
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : id
  const status = MEMORY_STATUSES.includes(raw.status) ? raw.status : 'active'
  const importance = MEMORY_IMPORTANCES.includes(raw.importance) ? raw.importance : 'medium'
  const confidenceNum = Number(raw.confidence)
  const confidence = Number.isFinite(confidenceNum) ? Math.min(1, Math.max(0, confidenceNum)) : 0.8
  const tags = Array.isArray(raw.tags) ? [...new Set(raw.tags.map(String).map(s => s.trim()).filter(Boolean))] : []
  const entities = Array.isArray(raw.entities) ? [...new Set(raw.entities.map(String).map(s => s.trim()).filter(Boolean))] : []
  const supersedes = Array.isArray(raw.supersedes) ? [...new Set(raw.supersedes.map(String).filter(Boolean))] : []
  const related_ids = Array.isArray(raw.related_ids) ? [...new Set(raw.related_ids.map(String).filter(Boolean))] : []
  const related_workers = Array.isArray(raw.related_workers) ? [...new Set(raw.related_workers.map(String).filter(Boolean))] : []
  const source_refs = Array.isArray(raw.source_refs)
    ? raw.source_refs
        .filter(r => r && typeof r === 'object' && typeof r.session_id === 'string')
        .map(r => ({
          session_id: String(r.session_id),
          seq_start: Number.isFinite(Number(r.seq_start)) ? Number(r.seq_start) : 0,
          seq_end: Number.isFinite(Number(r.seq_end)) ? Number(r.seq_end) : 0,
        }))
    : []
  const created_at = typeof raw.created_at === 'string' && raw.created_at ? raw.created_at : now
  const updated_at = typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : created_at
  const last_recalled_at = typeof raw.last_recalled_at === 'string' && raw.last_recalled_at ? raw.last_recalled_at : null
  const recall_count = Number.isInteger(Number(raw.recall_count)) && Number(raw.recall_count) >= 0 ? Number(raw.recall_count) : 0
  const superseded_by = typeof raw.superseded_by === 'string' && raw.superseded_by ? raw.superseded_by : null
  const body = typeof raw.body === 'string' ? raw.body.trim() : ''
  const summary = typeof raw.summary === 'string' && raw.summary.trim()
    ? raw.summary.trim()
    : extractSummary(body, title)
  const filePath = defaults.filePath || defaultMemoryRelativePath(kind, id, title, created_at)

  return {
    id,
    character_id: typeof raw.character_id === 'string' && raw.character_id ? raw.character_id : defaults.characterId,
    kind,
    title,
    summary,
    body,
    status,
    importance,
    confidence,
    tags,
    entities,
    created_at,
    updated_at,
    last_recalled_at,
    recall_count,
    supersedes,
    superseded_by,
    related_ids,
    related_workers,
    source_refs,
    filePath,
  }
}

/**
 * Extract a concise first-paragraph summary from Markdown body.
 * @param {string} body
 * @param {string} fallback
 * @returns {string}
 */
export function extractSummary(body, fallback = '') {
  if (!body) return fallback
  const lines = body
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0 && !l.startsWith('#'))
  const joined = lines.slice(0, 3).join(' ').replace(/\s+/g, ' ').trim()
  if (!joined) return fallback
  return joined.length > 240 ? `${joined.slice(0, 237)}...` : joined
}
