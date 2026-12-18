/**
 * One-time lossless migration utility to rename legacy `*undefined-*.md` memory
 * cards created prior to v0.3.0 to their canonical `<id>-<slug>.md` paths and
 * rebuild each character's derived SQLite index.
 *
 * Safe & idempotent: checks target existence, preserves exact Markdown content,
 * and skips characters without legacy filenames.
 */

import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CharacterRegistry } from '../src/character/registry.js'
import { defaultMemoryRelativePath } from '../src/memory/types.js'

const memoryRoot = process.argv[2] ? join(process.cwd(), process.argv[2]) : join(process.cwd(), 'memory')
const registry = new CharacterRegistry(memoryRoot)

let totalRenamed = 0
for (const entry of registry.listCharacters()) {
  const space = registry.getOrCreate(entry.id)
  const files = space.store.listCardFiles()
  let renamedInChar = 0

  for (const f of files) {
    if (!f.relPath.includes('undefined-')) continue
    const parsed = space.store.readCard(f.relPath)
    if (!parsed) continue
    const rec = parsed.record
    let nextRel = defaultMemoryRelativePath(rec.kind, rec.id, rec.title, rec.created_at)
    if (nextRel === f.relPath) continue

    let targetAbs = join(space.characterDir, nextRel)
    if (existsSync(targetAbs)) {
      nextRel = nextRel.replace(/\.md$/, `-${Date.now().toString(36)}.md`)
      targetAbs = join(space.characterDir, nextRel)
    }
    mkdirSync(dirname(targetAbs), { recursive: true })
    renameSync(f.absPath, targetAbs)
    renamedInChar += 1
    totalRenamed += 1
  }

  if (renamedInChar > 0) {
    const res = await space.reindexAll()
    console.log(`[migrated] ${space.config.name} (${space.characterId}): renamed ${renamedInChar} files, reindexed ${res.indexed} cards`)
  }
}

registry.disposeAll()
console.log(`Migration complete: ${totalRenamed} legacy undefined-*.md files renamed cleanly.`)
