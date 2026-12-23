import { createRequire } from 'node:module'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(import.meta.url)
let esbuild
const candidates = [here, join(here, '..'), join(here, '..', '..', '..'), process.env.ESBUILD_PATH, 'D:/dsh/_bugscan/boardwise/connector']
for (const from of candidates) {
  if (!from) continue
  try { esbuild = createRequire(join(from, 'package.json'))('esbuild'); break } catch { /* try next root */ }
}
if (!esbuild) throw new Error('esbuild is not installed in the workspace')
const outfile = resolve(here, 'dist', 'alan-bridge.cjs')
mkdirSync(dirname(outfile), { recursive: true })
await esbuild.build({
  entryPoints: [resolve(here, 'cli.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['bufferutil', 'utf-8-validate'],
  logLevel: 'info',
})
