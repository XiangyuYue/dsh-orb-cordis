import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** The monorepo's own YAML parser (yaml 2.x is a pnpm-store dependency, not a bundle dependency). */
export async function loadRepoYaml() {
  const repo = join(import.meta.dirname, '..', '..', '..')
  const store = join(repo, 'node_modules', '.pnpm')
  const candidates = existsSync(store)
    ? readdirSync(store).filter(name => /^yaml@\d/.test(name)).sort().reverse()
    : []
  for (const entry of candidates) {
    const file = join(store, entry, 'node_modules', 'yaml', 'dist', 'index.js')
    if (existsSync(file)) return await import(pathToFileURL(file).href)
  }
  throw new Error('yaml parser is not present in the repository pnpm store; run pnpm install first')
}

/** Parse Cordis YAML, preserving the loader's !!js expressions as source text. */
export async function parseCordisYaml(text) {
  const yaml = await loadRepoYaml()
  return yaml.parse(text, {
    customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
  })
}

/** Every entry id, including nested preset plugin lists and grouped config arrays. */
export function collectEntryIds(root) {
  const ids = []
  const visit = (value) => {
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (value === null || typeof value !== 'object') return
    if (typeof value.id === 'string') ids.push(value.id)
    if (Array.isArray(value.plugins)) value.plugins.forEach(visit)
    if (Array.isArray(value.insert)) value.insert.forEach(visit)
    if (value.group === true && Array.isArray(value.config)) value.config.forEach(visit)
  }
  visit(root)
  return ids
}
