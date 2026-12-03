/**
 * Model-facing `character_configure` tool: lets a character naturally evolve
 * its own name, bio, persona prompt, memory strategy, and tool capabilities
 * during conversation when requested by the user.
 */

import { importDshPackage } from '../dsh-runtime.js'
import { MEMORY_KINDS } from '../memory/types.js'

const { defineTool } = await importDshPackage('@deepseek-ai/dsh-tools')

/**
 * Create the `character_configure` tool bound to the SelfServe runtime.
 * @param {any} ctx
 * @param {import('../character/registry.js').CharacterRegistry} registry
 * @param {(agent: any, space: import('../character/character-space.js').CharacterSpace) => void} onCharacterUpdated
 */
export function createCharacterConfigureTool(ctx, registry, onCharacterUpdated) {
  return defineTool({
    name: 'character_configure',
    description: 'Update this character\'s own persistent identity, persona prompt, memory behavior, or capability switches in ./memory/<characterId>/character.yaml & persona.md. Use when the user asks to name, reshape, or adjust how this character behaves.',
    parameters: {
      name: { type: 'string', description: 'New display name for this character (also updates the DSH session title).' },
      bio: { type: 'string', description: 'Short 1-sentence description of this character.' },
      main_persona: { type: 'string', description: 'Full replacement Markdown for this character\'s persona.md.' },
      worker_persona: { type: 'string', description: 'Full replacement Markdown for this character\'s worker-persona.md.' },
      memory_enabled: { type: 'boolean', description: 'Enable or disable layered memory for this character.' },
      memory_categories: {
        type: 'array',
        items: { type: 'string', enum: [...MEMORY_KINDS] },
        description: 'Memory categories this character should focus on extracting.',
      },
      recall_enabled: { type: 'boolean', description: 'Enable or disable automatic pre-step associative recall.' },
      workers_enabled: { type: 'boolean', description: 'Enable or disable delegating heavy tasks to topic workers.' },
      worker_default_cwd: { type: 'string', description: 'Default working directory for new topic workers.' },
      main_read_file: { type: 'boolean', description: 'Allow main character to directly read files/images.' },
      main_web_search: { type: 'boolean', description: 'Allow main character to directly run web_search/web_fetch.' },
      main_schedule: { type: 'boolean', description: 'Allow main character to create/edit scheduled reminders.' },
      readable_character_ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional allowlist of other character ids this character may read from (read-only).',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{
        type: 'text',
        text: `Updated character "${value.name}" (${value.character_id}). Changes applied: ${value.changes.join(', ') || 'none'}.`,
      }],
    },
    async execute(args, exec) {
      const agent = exec?.agent
      if (!agent) throw new Error('character_configure requires an active agent.')
      const space = registry.getOrCreate(agent.id)

      const patch = {}
      const changes = []
      if (typeof args.name === 'string' && args.name.trim()) {
        patch.name = args.name.trim()
        changes.push(`name="${patch.name}"`)
      }
      if (typeof args.bio === 'string') {
        patch.bio = args.bio.trim()
        changes.push('bio')
      }

      const mainCaps = {}
      if (typeof args.main_read_file === 'boolean') { mainCaps.readFile = args.main_read_file; changes.push(`readFile=${args.main_read_file}`) }
      if (typeof args.main_web_search === 'boolean') { mainCaps.webSearch = args.main_web_search; changes.push(`webSearch=${args.main_web_search}`) }
      if (typeof args.main_schedule === 'boolean') { mainCaps.schedule = args.main_schedule; changes.push(`schedule=${args.main_schedule}`) }

      const workerCaps = {}
      if (typeof args.workers_enabled === 'boolean') { workerCaps.enabled = args.workers_enabled; changes.push(`workers=${args.workers_enabled}`) }
      if (typeof args.worker_default_cwd === 'string') { workerCaps.defaultCwd = args.worker_default_cwd.trim(); changes.push('workerDefaultCwd') }

      if (Object.keys(mainCaps).length > 0 || Object.keys(workerCaps).length > 0) {
        patch.capabilities = {
          ...(Object.keys(mainCaps).length > 0 ? { main: mainCaps } : {}),
          ...(Object.keys(workerCaps).length > 0 ? { workers: workerCaps } : {}),
        }
      }

      const memPatch = {}
      if (typeof args.memory_enabled === 'boolean') { memPatch.enabled = args.memory_enabled; changes.push(`memory=${args.memory_enabled}`) }
      if (Array.isArray(args.memory_categories)) { memPatch.categories = args.memory_categories; changes.push('categories') }
      if (typeof args.recall_enabled === 'boolean') { memPatch.recall = { enabled: args.recall_enabled }; changes.push(`recall=${args.recall_enabled}`) }
      if (Array.isArray(args.readable_character_ids)) { memPatch.readableCharacterIds = args.readable_character_ids; changes.push('readableCharacterIds') }
      if (Object.keys(memPatch).length > 0) patch.memory = memPatch

      if (typeof args.main_persona === 'string' && args.main_persona.trim()) changes.push('persona.md')
      if (typeof args.worker_persona === 'string' && args.worker_persona.trim()) changes.push('worker-persona.md')

      const updated = await space.updateCharacter({
        patch: Object.keys(patch).length > 0 ? patch : undefined,
        mainPersona: args.main_persona,
        workerPersona: args.worker_persona,
      })
      registry.refreshCatalogEntry(space)

      // Sync DSH session title if name changed
      if (patch.name) {
        try {
          ctx.get('sessionTitle')?.rename?.(agent.session, patch.name)
        } catch { /* ignore if sessionTitle is absent or rejects */ }
      }

      // Immediately re-apply dynamic tool restrictions on this live agent
      onCharacterUpdated?.(agent, space)
      space.logActivity('character', `Updated character "${updated.name}": ${changes.join(', ') || 'no changes'}`, {
        changes,
      })

      return {
        character_id: space.characterId,
        name: updated.name,
        changes,
      }
    },
  })
}
