/**
 * Bidirectional Character Name <-> DSH Session Title reconciliation.
 *
 * Rules (designed so user session renames ALWAYS take precedence):
 *  1. `source.kind === 'user'` (the human renamed the session in DSH UI):
 *     ALWAYS wins! Updates `character.yaml` `name` and sets `name_source: 'user'`.
 *     Repeated user renames continue to propagate immediately.
 *  2. `source.kind === 'provider'` (DSH LLM auto-generated a descriptive title):
 *     Adopted ONLY when the character has NOT been manually named by the user
 *     (`name_source !== 'user'`, i.e. still `'default'` or `'auto'`).
 *     Sets `name_source: 'auto'` so a later manual rename still overrides cleanly.
 *  3. `source.kind === 'fallback'` (truncated first prompt):
 *     Never overwrites character name.
 */

import { DEFAULT_CHARACTER_NAME } from './defaults.js'

/**
 * Apply one DSH `SessionTitleSnapshot` to a CharacterSpace if eligible.
 * @param {import('./character-space.js').CharacterSpace} space
 * @param {{ title?: string, source?: { kind?: string } } | null | undefined} titleSnapshot
 * @param {import('./registry.js').CharacterRegistry} [registry]
 * @returns {Promise<{ updated: boolean, name?: string, nameSource?: string }>}
 */
export async function reconcileSessionTitle(space, titleSnapshot, registry) {
  const rawTitle = typeof titleSnapshot?.title === 'string' ? titleSnapshot.title.trim() : ''
  const sourceKind = titleSnapshot?.source?.kind
  if (!rawTitle || !sourceKind) return { updated: false }

  space.reloadConfigIfChanged()
  const currentName = space.config.name
  const currentSource = space.config.name_source
    || (currentName && currentName !== DEFAULT_CHARACTER_NAME ? 'user' : 'default')

  if (sourceKind === 'user') {
    if (rawTitle === currentName && currentSource === 'user') {
      return { updated: false }
    }
    await space.updateCharacter({
      patch: {
        name: rawTitle,
        name_source: 'user',
      },
    })
    registry?.refreshCatalogEntry?.(space)
    space.logActivity('character', `Synced character name from user session rename: "${rawTitle}"`, {
      previousName: currentName,
      newName: rawTitle,
      source: 'user',
    })
    return { updated: true, name: rawTitle, nameSource: 'user' }
  }

  if (sourceKind === 'provider') {
    // Respect any explicit user naming (from session rename, /character rename, character_configure, or manual YAML edit)
    if (currentSource === 'user') {
      return { updated: false }
    }
    if (rawTitle === currentName && currentSource === 'auto') {
      return { updated: false }
    }
    await space.updateCharacter({
      patch: {
        name: rawTitle,
        name_source: 'auto',
      },
    })
    registry?.refreshCatalogEntry?.(space)
    space.logActivity('character', `Adopted generated session title as character name: "${rawTitle}"`, {
      previousName: currentName,
      newName: rawTitle,
      source: 'provider',
    })
    return { updated: true, name: rawTitle, nameSource: 'auto' }
  }

  // `fallback` titles are never adopted
  return { updated: false }
}
