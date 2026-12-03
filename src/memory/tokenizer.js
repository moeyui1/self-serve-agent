/**
 * Mixed Chinese/English tokenizer for SQLite FTS5.
 *
 * SQLite's built-in `unicode61` tokenizer treats contiguous CJK characters as a
 * single token, which causes severe recall misses on Chinese queries.
 * Here we emit:
 *  - Lowercased Latin/digit words verbatim (e.g. `self-serve`, `dsh`, `v2`).
 *  - CJK unigrams (for short 1-char terms) AND overlapping CJK bigrams (for high-precision Chinese phrase matching).
 * Both indexing and querying share this exact normalization function.
 */

const CJK_RUN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu
const ASCII_WORD_RE = /[a-z0-9_][a-z0-9_./:-]*/giu

/**
 * Tokenize text into space-separated FTS5-safe tokens.
 * @param {string} text
 * @returns {string}
 */
export function tokenizeForFts(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const tokens = []

  // 1. ASCII / Latin / numeric tokens
  for (const match of text.matchAll(ASCII_WORD_RE)) {
    const raw = match[0].toLowerCase()
    const subParts = raw.split(/[./:-]+/).filter(Boolean)
    if (subParts.length > 1) {
      tokens.push(...subParts)
    } else if (raw.length > 0) {
      tokens.push(raw)
    }
  }

  // 2. CJK runs -> overlapping bigrams (+ unigrams for single-char runs)
  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = [...match[0]]
    if (chars.length === 1) {
      tokens.push(chars[0])
      continue
    }
    for (let i = 0; i < chars.length - 1; i += 1) {
      tokens.push(chars[i] + chars[i + 1])
    }
    // Keep individual chars for 2-char words too so single-char lookups still hit
    if (chars.length <= 3) {
      tokens.push(...chars)
    }
  }

  return tokens.join(' ')
}

/**
 * Build a safe FTS5 MATCH expression from a raw user/agent search query.
 * Escapes quotes and operators so arbitrary punctuation never triggers FTS5 syntax errors.
 * Uses OR across unique tokens so partial multi-keyword queries still rank by overlap.
 * @param {string} query
 * @returns {string} Empty string if no searchable tokens exist.
 */
export function buildFtsMatchQuery(query) {
  const tokenized = tokenizeForFts(query)
  if (!tokenized) return ''
  const unique = [...new Set(tokenized.split(/\s+/).filter(Boolean))].slice(0, 32)
  if (unique.length === 0) return ''
  return unique.map(tok => `"${tok.replace(/"/g, '')}"`).join(' OR ')
}

/**
 * Estimate token count using a simple CJK-aware heuristic (CJK ~1.5 chars/token, ASCII ~4 chars/token).
 * @param {string} text
 * @returns {number}
 */
export function estimateTokens(text) {
  if (!text) return 0
  let cjk = 0
  for (const m of text.matchAll(CJK_RUN_RE)) cjk += m[0].length
  const rest = Math.max(0, text.length - cjk)
  return Math.ceil(cjk / 1.5 + rest / 4)
}
