import { defineConfig } from 'tsdown'

const external = [
  'koffi',
  'zod',
  // screen-watch 把 dsh-see-now 当库用：它装在 DSH profile 的 node_modules 里，不在本仓库的
  // 依赖里，运行时由 profile 解析，构建期既不该打包也不该解析。
  'dsh-see-now',
  /^dsh-see-now\//,
  '@deepseek-ai/cordis',
  '@deepseek-ai/schemastery',
  '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-api-session-controller',
  '@deepseek-ai/dsh-attachment',
  '@deepseek-ai/dsh-brand',
  '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session',
  '@deepseek-ai/dsh-session-projection',
  '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-user-approval',
  '@deepseek-ai/dsh-user-questions',
]

/** Bundle the GUI plugin, the code-agent entry, and the registry provider. Leave Host packages external. */
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'code-agent': 'src/code-agent.ts',
    'code-agent-registry': 'src/code-agent-registry.ts',
    'tavily-search': 'src/tavily-search.ts',
    'read-feed': 'src/read-feed.ts',
    'screen-watch': 'src/screen-watch.ts',
  },
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: true,
  clean: true,
  deps: { neverBundle: external },
})
