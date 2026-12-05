import { defineConfig } from 'tsdown'

export default defineConfig({
  // 第二个入口是记忆体检的 CLI：夜间整理任务直接 `node dist/host/memory-lint.js <工作区>`，
  // 不经过插件加载器，所以它必须能独立运行（只依赖 node:fs / node:path）。
  entry: ['src/index.ts', 'src/memory-lint.ts'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: true,
  clean: true,
  deps: {
    // `@deepseek-ai/dsh-tools` 必须留在包外：宿主进程里已经有同一份，打进来会多出一份
    // 互不相认的注册表/工具定义类型，`defineTool` 注册的工具和官方 `tools` 服务就对不上。
    neverBundle: ['@deepseek-ai/dsh-home-paths', '@deepseek-ai/dsh-tools', '@dsh-orb/native-selection', 'koffi', 'ws'],
    // The installable host has no workspace link to this package. Its pure
    // modules have to travel inside the host bundle. Declaration emit keeps the
    // import, because the voice package only exports types from those paths.
    alwaysBundle: [/^@dsh-orb\/voice(\/|$)/],
    dts: { alwaysBundle: [] },
  },
})
