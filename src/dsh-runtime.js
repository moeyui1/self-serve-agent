/**
 * Dynamic resolver for DeepSeek Harness runtime packages (`@deepseek-ai/*`).
 *
 * Local workspace bundles installed into a DSH Desktop/npm profile live outside
 * the DSH installation tree (and in Desktop, DSH's own packages sit inside `app.asar`),
 * so bare static ESM imports like `import ... from '@deepseek-ai/cordis'` fail with
 * `ERR_MODULE_NOT_FOUND`.
 *
 * This helper resolves shipped DSH packages from `process.env.DSH_INSTALL_DIR`
 * (or the running Loader's `baseUrl` / fallback candidates) and imports them by file URL.
 */

import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const cache = new Map()

function getDshRequire() {
  const candidates = []
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  }
  if (process.argv[1]) {
    try {
      candidates.push(realpathSync(process.argv[1]))
    } catch {
      candidates.push(process.argv[1])
    }
  }
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  }
  candidates.push(import.meta.url)

  for (const anchor of candidates) {
    try {
      const req = createRequire(anchor)
      req.resolve('@deepseek-ai/cordis')
      return req
    } catch { /* try next */ }
  }
  return createRequire(import.meta.url)
}

/**
 * Import a DSH runtime package by specifier from the running DSH installation.
 * @param {string} specifier
 * @returns {Promise<any>}
 */
export async function importDshPackage(specifier) {
  if (cache.has(specifier)) return cache.get(specifier)
  const req = getDshRequire()
  const resolved = req.resolve(specifier)
  const mod = await import(pathToFileURL(resolved).href)
  cache.set(specifier, mod)
  return mod
}
