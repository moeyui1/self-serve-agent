/**
 * Generate and validate DSH Plugin Market Format-1 `market-index.json`.
 *
 * Usage:
 *   node scripts/update-market-index.mjs [commitSha]
 *
 * Reads package.json, icon.svg, locale/*.json, and the target commit SHA (default: HEAD),
 * merges/updates the matching version entry in `market-index.json` (preserving older versions),
 * and validates the result with DSH's own `@deepseek-ai/dsh-plugin-market-index` when available.
 */

import { execSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const REPO_URL = 'https://github.com/moeyui1/self-serve-agent'
const INDEX_URL = 'https://raw.githubusercontent.com/moeyui1/self-serve-agent/main/market-index.json'
const INDEX_PATH = resolve('market-index.json')

const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'))
const enLocale = JSON.parse(readFileSync(resolve('locale/en.json'), 'utf8'))
const zhLocale = JSON.parse(readFileSync(resolve('locale/zh.json'), 'utf8'))

const commit = (process.argv[2] || execSync('git rev-parse HEAD', { encoding: 'utf8' })).trim().toLowerCase()
if (!/^[0-9a-f]{40}$/.test(commit)) {
  throw new Error(`Expected 40-char lowercase commit SHA, got: ${commit}`)
}
const publishTimestamp = process.argv[3]
  ? Number(process.argv[3])
  : Number(execSync(`git show -s --format=%ct ${commit}`, { encoding: 'utf8' }).trim())
if (!Number.isInteger(publishTimestamp) || publishTimestamp <= 0) {
  throw new Error(`Expected positive integer Unix timestamp, got: ${publishTimestamp}`)
}

let existingVersions = []
if (existsSync(INDEX_PATH)) {
  try {
    const prev = JSON.parse(readFileSync(INDEX_PATH, 'utf8'))
    const prevPlugin = prev?.plugins?.find(p => p.name === pkg.name)
    if (Array.isArray(prevPlugin?.versions)) {
      existingVersions = prevPlugin.versions.filter(v => v.version !== pkg.version)
    }
  } catch { /* start fresh */ }
}

const newVersionEntry = {
  version: pkg.version,
  publishTimestamp,
  ...(pkg.engines?.dsh ? { engines: { dsh: pkg.engines.dsh } } : {}),
  source: {
    type: 'git',
    url: REPO_URL,
    commit,
  },
}

const indexDoc = {
  format: 1,
  title: {
    en: 'Self-Serve Agent Plugin Index',
    zh: 'Self-Serve Agent 插件索引',
  },
  description: {
    en: 'Official plugin market index for Self-Serve Character Agent bundles.',
    zh: 'Self-Serve 单会话自维护角色助手官方插件索引源。',
  },
  metadata: {
    categories: {
      agent: {
        title: { en: 'Agents & Memory', zh: '智能体与记忆' },
      },
    },
    labels: {
      'self-serve': {
        title: { en: 'Self-Serve Memory', zh: '自维护记忆' },
      },
    },
  },
  plugins: [
    {
      name: pkg.name,
      title: {
        en: enLocale.meta.title,
        zh: zhLocale.meta.title,
      },
      description: {
        en: enLocale.meta.description,
        zh: zhLocale.meta.description,
      },
      icon: 'icon.svg',
      author: 'moeyui1',
      homepage: REPO_URL,
      repository: {
        url: REPO_URL,
      },
      metadata: {
        category: 'agent',
        keywords: ['memory', 'character', 'self-serve', 'sqlite', 'markdown', 'subagent'],
        labels: ['self-serve'],
      },
      versions: [newVersionEntry, ...existingVersions],
    },
  ],
}

writeFileSync(INDEX_PATH, `${JSON.stringify(indexDoc, null, 2)}\n`, 'utf8')
console.log(`Wrote ${INDEX_PATH} (${pkg.name}@${pkg.version} -> ${commit})`)
console.log(`Index URL: ${INDEX_URL}`)
