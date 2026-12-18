/**
 * Host service plugin (`@local/dsh-self-serve-agent`).
 *
 * Provides `ctx.selfServe` (shared `CharacterRegistry` + Deep Sleep scheduler)
 * consumed by the `self-serve`, `self-serve-worker`, and `SelfServeCompactionEngine`
 * plugins. Each top-level session created under `self-serve` gets its own
 * isolated CharacterSpace under `config.memoryRootDir/<sessionId>/`.
 */

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { importDshPackage } from './dsh-runtime.js'
import { CharacterRegistry } from './character/registry.js'
import { runDeepSleep } from './cognition/deep-sleep.js'
import { localIsoNow } from './memory/types.js'
import { registerBrainHttpRoute } from './api/brain-routes.js'

const { Service } = await importDshPackage('@deepseek-ai/cordis')
const { default: z } = await importDshPackage('@deepseek-ai/schemastery')

const SELF_FILE = (() => {
  const raw = fileURLToPath(import.meta.url)
  try { return realpathSync(raw) } catch { return raw }
})()
const PACKAGE_ROOT = resolve(dirname(SELF_FILE), '..')
const IS_INSTALLED_IN_NODE_MODULES = PACKAGE_ROOT.split(sep).includes('node_modules')
const DEFAULT_MEMORY_ROOT = IS_INSTALLED_IN_NODE_MODULES
  ? resolve(process.env.DSH_HOME || resolve(homedir(), '.dsh'), 'self-serve-memory')
  : resolve(PACKAGE_ROOT, 'memory')
const DEEP_SLEEP_CHECK_INTERVAL_MS = 15 * 60_000

export class SelfServeRuntime extends Service {
  static inject = []
  static Config = z.object({
    memoryRootDir: z.string().default(DEFAULT_MEMORY_ROOT),
    defaultCharacter: z.any().default({}),
  })

  constructor(ctx, config = {}) {
    super(ctx, 'selfServe')
    const memoryRootDir = (typeof config.memoryRootDir === 'string' && config.memoryRootDir.trim())
      ? resolve(config.memoryRootDir.trim())
      : DEFAULT_MEMORY_ROOT
    this.memoryRootDir = memoryRootDir
    this.registry = new CharacterRegistry(memoryRootDir, {
      defaultCharacter: config.defaultCharacter || {},
      logger: ctx.logger,
    })
    this._sleepTimer = undefined
    this._startupSleepTimer = undefined
    this._sleepingIds = new Set()
    this._characterListeners = new Set()

    registerBrainHttpRoute(ctx, this.registry, (characterId) => {
      this.notifyCharacterUpdated(characterId)
    })

    ctx.effect(() => {
      this._startDeepSleepScheduler()
      return () => {
        if (this._startupSleepTimer !== undefined) {
          clearTimeout(this._startupSleepTimer)
          this._startupSleepTimer = undefined
        }
        if (this._sleepTimer !== undefined) {
          clearInterval(this._sleepTimer)
          this._sleepTimer = undefined
        }
        this._characterListeners.clear()
        this.registry.disposeAll()
      }
    })
  }

  /** Subscribe to cross-surface character configuration updates (e.g. from Brain UI). */
  onCharacterUpdated(listener) {
    this._characterListeners.add(listener)
    return () => { this._characterListeners.delete(listener) }
  }

  /** Notify live preset plugins that a character's config changed so tool restrictions refresh immediately. */
  notifyCharacterUpdated(characterId) {
    for (const listener of [...this._characterListeners]) {
      try { listener(characterId) } catch { /* ignore */ }
    }
  }

  _startDeepSleepScheduler() {
    // Run one catch-up check 60s after startup so desktop machines that slept past `hourLocal` still run daily Deep Sleep
    this._startupSleepTimer = setTimeout(() => {
      this._startupSleepTimer = undefined
      void this.runDueDeepSleeps()
    }, 60_000)
    if (typeof this._startupSleepTimer.unref === 'function') this._startupSleepTimer.unref()

    this._sleepTimer = setInterval(() => {
      void this.runDueDeepSleeps()
    }, DEEP_SLEEP_CHECK_INTERVAL_MS)
    if (typeof this._sleepTimer.unref === 'function') this._sleepTimer.unref()
  }

  /**
   * Check all known characters and run Deep Sleep for any whose scheduled local hour
   * has been reached or passed today (`currentHour >= ds.hourLocal`) and that have not yet run today.
   */
  async runDueDeepSleeps(now = new Date()) {
    const currentHour = now.getHours()
    const todayStr = localIsoNow(now).slice(0, 10)
    const characters = this.registry.listCharacters()

    for (const entry of characters) {
      if (this._sleepingIds.has(entry.id)) continue
      const space = this.registry.getIfExists(entry.id)
      if (!space) continue
      const ds = space.config.memory.deepSleep
      if (!space.config.memory.enabled || !ds.enabled) continue
      if (currentHour < ds.hourLocal) continue
      if (space.state.last_deep_sleep_date === todayStr) continue
      // Skip completely empty characters so fresh unused sessions don't churn
      const stats = space.index.getStats()
      if (stats.total === 0 && stats.workerCount === 0) continue

      this._sleepingIds.add(entry.id)
      try {
        const liveAgent = this.ctx.get('agents')?.get?.(entry.id)
        if (liveAgent && liveAgent.status === 'running') continue
        await runDeepSleep({
          space,
          llm: this.ctx.get('llm'),
          agent: liveAgent,
          ctx: this.ctx,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.ctx.logger?.warn?.(`[self-serve:${entry.id}] scheduled deep sleep failed: ${msg}`)
        space.logActivity('error', `Scheduled deep sleep failed: ${msg.slice(0, 200)}`, { stage: 'deep-sleep' })
      } finally {
        this._sleepingIds.delete(entry.id)
      }
    }
  }
}

export default SelfServeRuntime
