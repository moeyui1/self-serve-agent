/**
 * Lightweight, zero-dependency YAML subset parser/serializer and Markdown
 * frontmatter utilities used by both `character.yaml` and memory cards.
 */

import { writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'

/**
 * Atomically write UTF-8 text to disk (write temp sibling -> rename).
 * @param {string} filePath
 * @param {string} content
 */
export function atomicWriteFileSync(filePath, content) {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  try {
    writeFileSync(tmpPath, content, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (err) {
    try { unlinkSync(tmpPath) } catch { /* ignore cleanup error */ }
    throw err
  }
}

/**
 * Parse a YAML scalar literal into JS value.
 * @param {string} raw
 * @returns {any}
 */
function parseScalar(raw) {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === 'null' || trimmed === '~') return null
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      try { return JSON.parse(trimmed) } catch { return trimmed.slice(1, -1) }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return parseInlineArray(trimmed.slice(1, -1))
  }
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try { return JSON.parse(trimmed) } catch { return parseInlineObject(trimmed.slice(1, -1)) }
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed)
    if (Number.isFinite(n)) return n
  }
  return trimmed
}

/**
 * Split an inline YAML collection respecting quoted strings and nested brackets.
 * @param {string} inner
 * @returns {string[]}
 */
function splitInlineParts(inner) {
  const parts = []
  let buf = ''
  let quote = null
  let depth = 0
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote !== null) {
      buf += ch
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        i += 1
        buf += inner[i]
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      buf += ch
    } else if (ch === '[' || ch === '{') {
      depth += 1
      buf += ch
    } else if (ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
      buf += ch
    } else if (ch === ',' && depth === 0) {
      parts.push(buf)
      buf = ''
    } else {
      buf += ch
    }
  }
  if (buf.trim().length > 0) parts.push(buf)
  return parts
}

function parseInlineArray(inner) {
  if (inner.trim().length === 0) return []
  return splitInlineParts(inner).map(p => parseScalar(p))
}

function parseInlineObject(inner) {
  const obj = {}
  if (inner.trim().length === 0) return obj
  for (const part of splitInlineParts(inner)) {
    const idx = findKeySeparator(part)
    if (idx === -1) continue
    const key = unquoteKey(part.slice(0, idx).trim())
    const val = parseScalar(part.slice(idx + 1))
    obj[key] = val
  }
  return obj
}

function stripInlineComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote !== null) {
      if (ch === '\\' && quote === '"') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd()
    }
  }
  return line.trimEnd()
}

function findKeySeparator(text) {
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === '\\' && quote === '"') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) return i
  }
  return -1
}

function unquoteKey(raw) {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return raw.slice(1, -1)
  }
  return raw
}

/**
 * Parse a YAML document (objects, nested objects, arrays of scalars or objects, block scalars).
 * @param {string} yamlText
 * @returns {Record<string, any>}
 */
export function parseYaml(yamlText) {
  const rawLines = yamlText.replace(/\r\n/g, '\n').split('\n')
  /** @type {Array<{ indent: number, text: string, raw: string }>} */
  const lines = []
  for (const raw of rawLines) {
    const stripped = stripInlineComment(raw)
    if (stripped.trim().length === 0) continue
    const indent = raw.search(/\S/)
    lines.push({ indent: indent === -1 ? 0 : indent, text: stripped.trim(), raw })
  }

  let cursor = 0

  function parseBlock(minIndent) {
    if (cursor >= lines.length) return {}
    if (lines[cursor].text.startsWith('- ') || lines[cursor].text === '-') {
      return parseArray(lines[cursor].indent)
    }
    return parseObject(minIndent)
  }

  function parseArray(arrIndent) {
    const result = []
    while (cursor < lines.length) {
      const line = lines[cursor]
      if (line.indent < arrIndent) break
      if (line.indent > arrIndent || !(line.text.startsWith('- ') || line.text === '-')) break
      const rest = line.text === '-' ? '' : line.text.slice(2).trim()
      cursor += 1
      if (rest.length === 0) {
        if (cursor < lines.length && lines[cursor].indent > arrIndent) {
          result.push(parseBlock(lines[cursor].indent))
        } else {
          result.push(null)
        }
        continue
      }
      const sep = findKeySeparator(rest)
      if (sep !== -1) {
        // Inline object start on the list item line: `- key: value`
        const item = {}
        const key = unquoteKey(rest.slice(0, sep).trim())
        const valRaw = rest.slice(sep + 1).trim()
        if (valRaw.length === 0) {
          if (cursor < lines.length && lines[cursor].indent > arrIndent) {
            item[key] = parseBlock(lines[cursor].indent)
          } else {
            item[key] = null
          }
        } else {
          item[key] = parseScalar(valRaw)
        }
        // Merge any subsequent indented keys belonging to this list-item object
        if (cursor < lines.length && lines[cursor].indent > arrIndent && !lines[cursor].text.startsWith('- ')) {
          const extra = parseObject(lines[cursor].indent)
          Object.assign(item, extra)
        }
        result.push(item)
      } else {
        result.push(parseScalar(rest))
      }
    }
    return result
  }

  function parseObject(objIndent) {
    const obj = {}
    while (cursor < lines.length) {
      const line = lines[cursor]
      if (line.indent < objIndent) break
      if (line.indent > objIndent) {
        cursor += 1
        continue
      }
      if (line.text.startsWith('- ') || line.text === '-') break
      const sep = findKeySeparator(line.text)
      if (sep === -1) {
        cursor += 1
        continue
      }
      const key = unquoteKey(line.text.slice(0, sep).trim())
      const valRaw = line.text.slice(sep + 1).trim()
      cursor += 1

      if (valRaw === '|' || valRaw === '|-') {
        const blockLines = []
        let blockIndent = null
        while (cursor < lines.length && lines[cursor].indent > objIndent) {
          const cur = lines[cursor]
          if (blockIndent === null) blockIndent = cur.indent
          blockLines.push(cur.raw.slice(blockIndent))
          cursor += 1
        }
        obj[key] = blockLines.join('\n')
        continue
      }

      if (valRaw.length === 0) {
        if (cursor < lines.length && lines[cursor].indent > objIndent) {
          obj[key] = parseBlock(lines[cursor].indent)
        } else {
          obj[key] = null
        }
      } else {
        obj[key] = parseScalar(valRaw)
      }
    }
    return obj
  }

  const parsed = parseBlock(0)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

function needsQuotes(str) {
  if (str === '') return true
  if (str === 'true' || str === 'false' || str === 'null' || str === '~') return true
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(str)) return true
  if (/^\s|\s$/.test(str)) return true
  if (/[:#\[\]{},&*!?|>'"%@`\n\r]/.test(str)) return true
  return false
}

function formatScalar(val) {
  if (val === null || val === undefined) return 'null'
  if (typeof val === 'boolean' || typeof val === 'number') return String(val)
  const str = String(val)
  if (needsQuotes(str)) return JSON.stringify(str)
  return str
}

function isSimpleScalar(val) {
  return val === null || val === undefined || typeof val === 'boolean' || typeof val === 'number' || typeof val === 'string'
}

/**
 * Serialize a plain JS object into clean, readable YAML.
 * @param {any} data
 * @param {number} [indent]
 * @returns {string}
 */
export function stringifyYaml(data, indent = 0) {
  const pad = ' '.repeat(indent)
  if (data === null || data === undefined) return `${pad}null`
  if (isSimpleScalar(data)) return `${pad}${formatScalar(data)}`
  if (Array.isArray(data)) {
    if (data.length === 0) return `${pad}[]`
    const lines = []
    for (const item of data) {
      if (isSimpleScalar(item)) {
        lines.push(`${pad}- ${formatScalar(item)}`)
      } else if (typeof item === 'object' && !Array.isArray(item)) {
        const entries = Object.entries(item).filter(([, v]) => v !== undefined)
        if (entries.length === 0) {
          lines.push(`${pad}- {}`)
          continue
        }
        entries.forEach(([k, v], idx) => {
          const prefix = idx === 0 ? `${pad}- ` : `${pad}  `
          if (isSimpleScalar(v)) {
            lines.push(`${prefix}${k}: ${formatScalar(v)}`)
          } else if (Array.isArray(v) && v.every(isSimpleScalar) && v.length <= 8) {
            lines.push(`${prefix}${k}: [${v.map(formatScalar).join(', ')}]`)
          } else {
            lines.push(`${prefix}${k}:`)
            lines.push(stringifyYaml(v, indent + 4))
          }
        })
      } else {
        lines.push(`${pad}-`)
        lines.push(stringifyYaml(item, indent + 2))
      }
    }
    return lines.join('\n')
  }

  const entries = Object.entries(data).filter(([, v]) => v !== undefined)
  if (entries.length === 0) return `${pad}{}`
  const lines = []
  for (const [key, val] of entries) {
    if (typeof val === 'string' && val.includes('\n')) {
      lines.push(`${pad}${key}: |-`)
      for (const l of val.split('\n')) {
        lines.push(`${pad}  ${l}`)
      }
    } else if (isSimpleScalar(val)) {
      lines.push(`${pad}${key}: ${formatScalar(val)}`)
    } else if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${pad}${key}: []`)
      } else if (val.every(isSimpleScalar) && val.every(s => typeof s !== 'string' || !s.includes('\n')) && val.length <= 10) {
        lines.push(`${pad}${key}: [${val.map(formatScalar).join(', ')}]`)
      } else {
        lines.push(`${pad}${key}:`)
        lines.push(stringifyYaml(val, indent + 2))
      }
    } else if (typeof val === 'object') {
      const subEntries = Object.entries(val).filter(([, v]) => v !== undefined)
      if (subEntries.length === 0) {
        lines.push(`${pad}${key}: {}`)
      } else {
        lines.push(`${pad}${key}:`)
        lines.push(stringifyYaml(val, indent + 2))
      }
    }
  }
  return lines.join('\n')
}

/**
 * Parse a Markdown file with optional YAML frontmatter delimited by `---`.
 * Tolerant of malformed frontmatter: returns `{ frontmatter, body, parseWarning }`.
 * @param {string} markdown
 * @returns {{ frontmatter: Record<string, any>, body: string, hasFrontmatter: boolean, parseWarning?: string }}
 */
export function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false }
  }
  const endIdx = normalized.indexOf('\n---', 4)
  if (endIdx === -1) {
    return {
      frontmatter: {},
      body: normalized,
      hasFrontmatter: false,
      parseWarning: 'unterminated YAML frontmatter delimiter',
    }
  }
  const yamlBlock = normalized.slice(4, endIdx)
  let rest = normalized.slice(endIdx + 4)
  if (rest.startsWith('\n')) rest = rest.slice(1)
  try {
    const frontmatter = parseYaml(yamlBlock)
    return { frontmatter, body: rest, hasFrontmatter: true }
  } catch (error) {
    return {
      frontmatter: {},
      body: rest,
      hasFrontmatter: true,
      parseWarning: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Format frontmatter metadata + Markdown body.
 * @param {Record<string, any>} frontmatter
 * @param {string} body
 * @returns {string}
 */
export function stringifyFrontmatter(frontmatter, body) {
  const yaml = stringifyYaml(frontmatter)
  const cleanBody = body.replace(/\r\n/g, '\n').replace(/^\n+/, '')
  return `---\n${yaml}\n---\n\n${cleanBody}${cleanBody.endsWith('\n') || cleanBody.length === 0 ? '' : '\n'}`
}
