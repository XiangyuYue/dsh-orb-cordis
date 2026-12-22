# 交接文档：dsh-orb 自维护分支（2026-12-22 晚）

> **写给下一个新会话**：接手本插件开发前，先读三份：
> 1. `D:\dsh\AGENTS.md`（工作区四条铁律，工作区内会话会自动加载）
> 2. 本文件 `docs/16-handoff.md`（交接时点状态、代码地图、踩坑与下一步候选）
> 3. `docs/10-project-map.md`（完整项目地图与历史批次档案）
>
> 本文件中的 SHA、版本号、进程启动时间、分支数和文件路径均在 **2026-12-22 21:15 前后**用只读命令实测核对过。若之后有新会话继续改过代码，以 `git status` / `git log` / profile `package.json` 实时结果为准。

---

## 1. 60 秒现状速览

| 项 | 当前实测值 |
| --- | --- |
| 本地仓库 | `D:\dsh\dsh-orb-cordis` |
| 当前开发分支 | `feat/kernel-0.3-migration`（唯一活跃开发分支） |
| 交接时代码基线 | `e1bb5c0`（分支清理与文档同步完成时的提交）；本交接文档及其入口链接作为后续文档提交叠加在同一分支上。接手时以 `git log -1` 和 `git status` 看最新 HEAD，正常应与 `fork/feat/kernel-0.3-migration` 一致、工作树干净 |
| profile 已装版本 | `0.2.0-dsh.165`（2026-12-20 23:53 装入；profile `package.json` 指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.165.tgz`） |
| 当前运行实例版本 | **已加载 dsh.165**：当前 DSH Host（`host.js`）、语音子进程（`node_modules\dsh-orb\dist\voice\child.js`）、Electron helper 全部启动于 **2026-12-22 14:23**（晚于 dsh.165 装机时间） |
| 桌面壳版本 | `DSH NEXT.exe` 版本 `2.0.29-next`（装在 `D:\新建文件夹\DSH NEXT\`）；bundle `engines.dsh` 声明 `>=0.3.0-rc.1 <0.4.0-0`（内部内核包此前记录为 0.3.0-rc.x） |
| 远端分支数 | `private` 3 条、`fork` 5 条（2026-12-22 已清理，未向上游推任何东西） |
| 本地分支数 | 4 条 |

**一句话提醒新会话**：
- `dsh.163`–`dsh.165` 的代码虽然已装并已被运行中的进程加载，但**真人/长时生产验收还没补齐记录**：长回合新压缩阈值（209,715 tokens 左右触发）、无播报工作阶段直接语音插话、宿主驱动的长时间持续陪看 `co_watch`、球上的麦克风按钮 `voice-toggle` 固定/唤醒切换。
- 桌面上的 `dsh-orb-0.2.0-dsh.165.tgz` 副本已不存在（用户已移走/删除）；仓库根目录的 tgz 以实际文件为准。

---

## 2. 远端、剩余分支与可顺手接手的遗留修复

### 2.1 三个远端（别推错）

| 远端 | URL | 规则 |
| --- | --- | --- |
| `origin` | `https://github.com/mini-yifan/dsh-orb-cordis.git` | **上游**，只读参考。禁止 push、不提上游 PR（除非用户当次明确要求）。上游更新探测在插件代码里默认关闭（仅 `DSH_ORB_ALLOW_UPDATE=1` 例外）。 |
| `fork` | `https://github.com/XiangyuYue/dsh-orb-cordis.git` | **自维护主远端**，所有 commit 推这里（`git push fork feat/kernel-0.3-migration`）。是上游仓库的 GitHub fork。 |
| `private` | `https://github.com/XiangyuYue/dsh-orb.git` | 旧私有留档仓库，不再往里推新构建。 |

GitHub 账号现登录名 `XiangyuYue`（旧名 `xianyuyijinban`，同一账号 ID `U_kgDOBxoLMA`；本机 `gh auth status` 可能仍显示旧名，不影响推送）。

### 2.2 现存分支

| 分支 | 位置 | SHA / 说明 |
| --- | --- | --- |
| `feat/kernel-0.3-migration` | 本地 + `fork` | `e1bb5c0`（交接时）。包含此前 `local/orb-build` 的全部历史提交 |
| `main` | 本地 + 三远端 | `0655743`（上游 0.2.0 基线，不动） |
| `fix/orb-turn-watch-lifecycle` | 本地 + `fork` + `private` | `94da11e`，上游 PR #35（**OPEN**） |
| `fix/pack-windows-and-platform-tests` | 本地 + `fork` + `private` | `197dc11`，上游 PR #36（**OPEN**） |
| `fix/ball-ui-render-and-dock-animation` | **仅 `fork` 远端** | `aaefc76`（本地同名分支已删；本地原同名指向 `0655743`） |

**红线：删 `fork` 远端分支前先查上游 PR。** 上游 PR 的 head 若指向 `fork` 的某分支，删掉该分支 GitHub 会自动关闭该 PR（未合并关闭）。
- 本次清理已触发过一次：删掉 `fork/fix/tts-zh-model-digest` 导致上游 PR #89 于 2026-12-22 20:18 被自动关闭。其摘要内容（`78a9fd17…`）已在当前代码里，不影响功能。若需恢复：把 `055a373` 推回 `fork` 的 `fix/tts-zh-model-digest`，再 `gh pr reopen 89 --repo mini-yifan/dsh-orb-cordis`。
- PR #35、#36 的 head 分支都还在，未受影响。
- 清理时删掉的非祖先提交补丁、删除前远端清单备份在 `D:\dsh\.scratch\branch-backup-20261222\`（`*.patch`、`README.txt`、`*-heads-before.txt`）。

### 2.3 保留分支里还没进当前代码的改动（新会话可优先评估移植）

1. **halt 时复位 `turnRunning`**（`fix/orb-turn-watch-lifecycle` / `94da11e`）：
   - 当前 `packages/host/src/orb.ts` 的 `halt()` 里 `this.stopWatch()` 之后**没有**把 `this.turnRunning = false` 复位。`turnRunning` 只在 `finishTurn()` 等路径清；若运行途中 `halt()`，`turnRunning` 残留 true，可能影响下次重开时的 `running` 状态与 busy 判断。
   - 注意：**不要直接盲 cherry-pick**。当前 `halt()` 尾部已是 `this.selection.stop()`，旧补丁里的 `this.selection.setSessionRunning(false)`、`idleWarned` 等要按当前类字段核对适配，并参考旧分支的 `runtime.test.ts` 回归用例补测试。
2. **`.gitattributes`（强制 LF）**（`fix/pack-windows-and-platform-tests` / `197dc11`）：
   - 当前分支**没有** `.gitattributes`，且本地 `git config core.autocrlf` 为 `true`（本次提交文档时 git 已报 `LF will be replaced by CRLF` 警告）。
   - 补丁内容：`* text=auto eol=lf`，`*.bat`/`*.cmd`/`*.ps1` 保持 `eol=crlf`。
   - 风险：加入后首次 `git add --renormalize .` 可能改动大量文本文件行尾，**要单独一个提交处理**，不要和功能改动混在一个 diff 里。
3. **工具卡复制按钮与取文本容器**（`fork/fix/ball-ui-render-and-dock-animation` / `aaefc76`）：
   - 原提交修了三件事，其中第 1 件（web_fetch 卡片 `fetch.append(url)` → `model.url`）当前 `shell.js` 已是 `model.url`。
   - 未进当前代码的部分：当前 `packages/helper/assets/shell.js` 里 `wireCopyButtons(element)` 仍只在 `renderMarkdownBody` 中调用，走 `updateToolNode` 的工具卡不经过它；且原分析指出复制逻辑只取 `<pre>`，而终端卡用 `div.term-line`、搜索卡用 `div.search-line`。
   - 当前 `shell.js` 已历经多轮重构（`setExpanded` 已有 `expandPreview`），**按当前代码重查这三点后写新补丁**，不要直接套旧 diff。

---

## 3. 构建、打包、安装、推送（已验证流程）

### 3.1 标准出包装机流程（PowerShell / pwsh）

```powershell
# 0. 在 D:\dsh\dsh-orb-cordis 里，先手动递增 packages/bundle/package.json 的 "version"
#    例如当前 0.2.0-dsh.165 -> 0.2.0-dsh.166
#    重要：packages/bundle/scripts/pack.mjs 不会自动递增版本号！默认读 package.json version（也支持 --version x.y.z 覆盖）。
#    不递增版本 = 同名 tgz 被 pnpm 缓存/复用，用户看到旧代码（踩过多次）。

# 1. 构建 + 打包（产出自包含 tgz，自带运行时 node_modules，装进 profile 不拉 registry）
Set-Location D:\dsh\dsh-orb-cordis
$env:CI = 'true'
pnpm build; if ($LASTEXITCODE -ne 0) { exit 1 }
pnpm --filter dsh-orb run pack; if ($LASTEXITCODE -ne 0) { exit 1 }
# 产物：D:\dsh\dsh-orb-cordis\dsh-orb-0.2.0-dsh.166.tgz

# 2. 修改 D:\dsh-home\profiles\desktop\package.json：
#    "dependencies": { "dsh-orb": "file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.166.tgz" }（正斜杠）

# 3. 在 profile 目录安装（删目录和 install 必须连着做完，不要只删不装）
Set-Location D:\dsh-home\profiles\desktop
Remove-Item -Recurse -Force node_modules\dsh-orb -ErrorAction SilentlyContinue
$env:CI = 'true'
pnpm install --no-frozen-lockfile --update-checksums
(Get-Content node_modules\dsh-orb\package.json -Raw | ConvertFrom-Json).version  # 必须确认是新版本号

# 4. 不自动重启 DSH！告诉用户装了哪个版本、需要重启生效，由用户决定重启时机。

# 5. 提交并推送（只推 fork）
Set-Location D:\dsh\dsh-orb-cordis
git status --short
git push fork feat/kernel-0.3-migration
```

### 3.2 安装相关红线

- 只改了 `docs/` 文档时不需要重新打包装机；改了 `packages/*` 下运行时代码/资源就必须走上面的完整流程。
- 历史上运行中的 DSH 因目录被删而 `node_modules/dsh-orb` 暂时为空，出现过麦克风/页面异常。所以 `Remove-Item` 之后**立刻**跑 `pnpm install`，中间不要停，且尽量在准备重启前操作。
- profile `package.json` 改动前可留备份（如 `package.json.bak-dsh166-<日期>`），但不要提交进 orb 仓库。

### 3.3 沙箱 / 权限 / 密钥

- 当前会话文件策略若为 `danger-full-access` 且审批提示被关闭：直接执行网络、git、pnpm 命令，**不要**再传 `sandbox_permissions`（审批被拒是自动的）。
- 若新会话沙箱默认受限：git 远端操作（管道错误）、`pnpm install`（卡链接阶段）、工作区外写入（`D:\dsh-home`、`C:\Users\...`）都需要 `danger-full-access`。
- **密钥安全**：`D:\dsh-home\profiles\desktop\orb-voice.json`、profile 的 `cordis.patch.yml` 等可能含 API key / token。不要打印到对话或文档里，不要复制进 git 仓库。改 `orb-voice.json` 前先备份、只改目标字段。

---

## 4. 代码地图（做新功能去哪改）

| 模块 | 关键文件 | 职责与注意点 |
| --- | --- | --- |
| Bundle / 预设与提示词 | `packages/bundle/cordis.patch.yml` | 球主预设 `preset-computer-use`、陪看预设 `preset-co-watch`、人设提示词、`compaction-basic`（当前 `thresholdRatio: 0.2`、`retainRatio: 0.12`、`headroomTokens: 0`、`maxTokens: 65536`）、官方 web 工具挂载 |
| Bundle 组装/打包 | `packages/bundle/scripts/assemble.mjs`、`pack.mjs`、`packages/bundle/package.json` | `pack.mjs` 把运行时依赖拷进 staging 再用相对路径 `tar` 打包；`version` 决定 tgz 文件名 |
| 球工具白名单 | `packages/computer-use/src/tool-allowlist.ts` | `ORB_INHERITED_TOOL_ALLOWLIST`（当前 23 项，含 `co_watch`）；`CO_WATCH_TOOL_ALLOWLIST` 仅 `screen_watch`。裁剪必须按 agent scope 调 `tools.getAll(agent)`（见 §6 坑） |
| 宿主核心 | `packages/host/src/orb.ts` | `OrbRuntime`：会话绑定、`submitPrompt` / `interject` / `stopTurn` / `finishTurn` / `halt`、记忆快照、co-watch 生命周期桥接、语音回调、手机/附件广播。`halt()` 末尾 `publishScreenOwner(undefined)` |
| 语音宿主控制 | `packages/host/src/voice.ts` | `VoiceController`：`onUtterance`、`speechBodyBusy`（区分开口时是否在播报）、epoch 取消、停止词 `stop-intent` 快速通道、200ms 附和语义窗、TTS 队列 |
| 持续陪看 | `packages/host/src/co-watch.ts`、`tool-co-watch.ts` | `CoWatchController`（宿主时钟、单飞、epoch、预算：2h / 240 次 / 每会话 8 次换新 / 30 旁白 / 15s 冷却）与 `co_watch` 工具注册（在 `index.ts` 的 `ctx.effect` 中注册/卸载）。`co-watch` 会话创建后 `resolveAgent` 再 fail-closed 限工具 |
| 电脑操作 / UIA / 看屏 | `packages/computer-use/src/plugin.ts`、`uia.ts`、`uia-script.ts`、`uia-tools.ts`、`windows.ts`、`observe.ts` | `applyComputerUse` 是入口；自建 UIA 助手跑在独立 PowerShell 5.1 子进程（内存编译 C#，不往宿主塞原生模块）；`windows.ts` 的按键/点击释放统一走 `try/finally` 与 `withHeldKeys`；`screen_watch` 带取消与密码区遮罩 fail-closed |
| 语音子进程与模型清单 | `packages/voice/src/child.ts`、`manifest.ts` | KWS/ASR（sherpa 本地 + streaming Zipformer partial）/TTS 子进程入口；`manifest.ts` 钉住 Hub commit 与 sha256 白名单（中文 TTS 白名单已含 3 个摘要，含 `78a9fd17…`） |
| Electron 悬浮球窗口 | `packages/helper/src/main.ts`、`geometry.ts`、`assets/shell.js`、`floating.html`、`floating.css` | `main.ts` 管窗口/IPC/锚点（`did-finish-load` 会清 `lastPinned=false` 并报宿主）；`geometry.ts` 有 `previewExpand` / `expandedOverlayBounds`；`shell.js` 是**纯 JS 资源、不被 tsc 检查**（见 §6） |
| 设置页 | `packages/client-settings/src/index.ts`、`packages/client-settings/client.js` | 设置读写路由与前端逻辑；前端测试在 `packages/client-settings/tests/section.test.mjs` |
| 记忆 / 人设 / 主动性 | `packages/host/src/chat-mode.ts`、`proactive.ts`、`share.ts`、`tics.ts`、`memory-lint.ts` | 球工作区在 `D:\dsh-home\dsh_orb`（`AGENTS.md` 由宿主同步记忆块，`MEMORY.md` + `memory/`）；整块/指针注入与 8 轮续投在 `chat-mode.ts` |

---

## 5. 周边依赖与 profile 配置（改代码前要知道的外部耦合）

- **profile `D:\dsh-home\profiles\desktop`**：
  - `package.json` 里 `dsh-context` 指向 `file:D:/dsh/dsh-context/dsh-context-0.95.3.tgz`。旁边仓库 `D:\dsh\dsh-context` 是本地修过的 context 插件（fold worker 的 begin/chunk/done 全改 JSON 传输修 `DataCloneError`，文档记录提交 `3ab5322`）。若动上下文折叠或会话统计，要知道这一层是本地 fork，不是官方原版。
  - profile 的 `cordis.patch.yml`（在 profile 目录）中：官方 `computer-use` 与 `computer-use-cua-driver-native` 已禁用，全局 `cua_run_code` 已移除（`preset-cua-test` 自有 provider/native 保留）；球只用自己的原生 UIA / 截图工具 + `co_watch`。改工具链时若发现工具「没注册」或「少了」，先看 profile 这份 patch 与球白名单两处。
  - 模型默认走 `deepseek-account/deepseek-flash`（`agent-default-model`），球 `orb-agent-models.json` 已备份清空（不 pin 第三方 provider，跟随产品默认 + `catalog.ts` 1.5s 超时降级）。不要再把 `opencode-go` 写回球的模型 pin（曾因 `NGHTTP2_ENHANCE_YOUR_CALM` 连续失败）。
- **插件数据目录 `D:\dsh-home\dsh-orb`**：`electron-runtime/`（helper 的 Electron）、`voice/`（模型与 `capture.json` 抓音回退标记）、`helper-data/`、`floating-session.json`（球当前会话指针）与 `floating-session.json.bak-*`、`orb-proactive-state.json`。
- **附件库双桶**：`D:\dsh-home\attachments\v1\objects\`（图片 `saveImage`）与 `file-objects\`（文件 `saveFile`）。`readAttachment` / `send_to_phone` 取附件时两个桶都要考虑（历史上只查 `objects/` 导致发出去的文件全 404）。
- **肥鱼 TTS（可选自建后端）**：服务目录 `D:\feiyu_voice\astrbot_plugin_feiyu_voice-main\server`，XPU 采样修复在 `feiyu_runtime/xpu_sampling.py`（XPU RNG 不播种会导致抽越界 token → 静音，必须把 top-p 采样放 CPU）。CPU 回退约 23× 实时很慢。日常默认后端以 `orb-voice.json` 为准（历史记录常用 `qwen`）。
- **手机中继**：计划任务 `AlanMobileLocal` 带每 5 分钟重复触发（防 0xC000013A 静默退出后不自启），公网地址见 `docs/10-project-map.md` / `docs/12-mobile.md`。

---

## 6. 测试基线与踩过的坑（新会话别再踩）

### 6.1 测试怎么跑才符合本仓现状

- **类型检查**：根目录 `pnpm typecheck`（覆盖 computer-use、host、helper、client-settings、voice 五个 tsconfig）。每次改完代码必跑。
- **Node 内置测试**（`node:test`，`.ts` 直接用 `--experimental-transform-types`）：
  ```powershell
  node --experimental-transform-types --disable-warning=ExperimentalWarning `
    --test --test-isolation=none --test-force-exit packages/host/tests/runtime.test.ts
  ```
  - host runtime 等套件有**既有未释放句柄**，不加 `--test-force-exit` 进程跑完断言也不退出。
  - vitest 套件（如 computer-use）在受限沙箱里 fork 子进程会 `spawn EPERM`，用 `danger-full-access` 或按该包 `package.json` 的 test 脚本跑。
  - `client-settings` 用 `node --test` 跑 `packages/client-settings/tests/section.test.mjs`。
- **既有失败基线（最后一次记录，本次纯文档会话未重跑全量）**：本仓基于 0.2.0 源码迁到 0.3.x 内核，全仓 `pnpm test` **从来不是全绿**，不要把既有失败算到自己头上，也不要声称「全仓全绿」：
  - computer-use 旧 Loader / `tools.spec` 等有 `ctx.tools.getAll` / `schemas` 等旧内核契约失败（dsh.146 时记录 71 个既有失败）。
  - bundle 旧测试 `preset.spec.ts` 断言旧提示词（如 `one short sentence of normal reply text`），bundle install 旧清单测试仍期待已下架的 `code_agent` / `read_feed`。
  - 正确做法：跑你改动模块的**定向测试 + 相关包测试**，如有失败与改动前基线对比，并在交付说明里如实写「新增/相关 N 项通过，既有失败 M 项未变」。

### 6.2 高频坑

1. **`shell.js` 没有 tsc 保护**：`packages/helper/assets/shell.js` 是纯 JS 且不在 tsconfig `include` 里。任何未声明变量（历史上 `buildWebCard` 写了 `fetch.append(url)` 而作用域里只有 `model.url`）都会在运行时抛 `ReferenceError`，冒泡出 rAF 后**该帧 staged 队列里排在后面的消息全部丢失**，球甚至会卡死在「运行中」。改完 `shell.js` 至少跑：
   `node --check packages/helper/assets/shell.js` + helper 测试（`node --test` 跑 `packages/helper/tests/*.test.ts`）。
2. **白名单裁剪必须用 `tools.getAll(agent)`**：无参 `tools.getAll()` 拿 unscoped 视图，在 agent 刚创建时可能只看到全局/PTC 的少数工具；拿它去求交集会一次性剪掉全部预设工具（dsh.144 事故：195 个剪到只剩 3 个，`cua_run_code` 被留下导致模型手写 JS 点鼠标）。改工具注册/白名单后看启动日志 `ball tool allowlist sees N tools, keeping M`。
3. **宿主里别乱塞原生模块**：官方 CUA 驱动加载进宿主曾导致 `0xC0000374 STATUS_HEAP_CORRUPTION` 崩宿主。所以官方 computer-use 被禁用、UIA 走外部 PowerShell 子进程、`dsh-cua-windows.exe` 走外部进程。新增依赖若带 `.node` 原生模块，优先子进程隔离并确认 `tsdown.config.ts` 的 `neverBundle` 配置（宿主类库如 `@deepseek-ai/dsh-tools` 必须 external，否则会出现两份互不相认的工具注册表）。
4. **模型目录冷读很慢**：`modelController.catalog()` 会触发第三方 provider 插件联网 `listModels` 预热（曾经拖慢启动到 71–76 秒）。所有启动/首屏路径都要走 `packages/host/src/catalog.ts` 的 60s 缓存 + 1.5s 超时降级（`MODEL_CATALOG_WAIT_MS`），别裸 `await catalog()`。
5. **本机自动化截图验证面板不可靠**：`gdigrab` 和 `ddagrab` 都拍不到悬浮面板（面板区域纯白，球能拍到）；`PostMessage` 投点击撑出的面板是空壳；`SetCursorPos` 假悬停不触发面板展开。验证面板 UI 靠单测、DOM 状态或用户录屏，**不要拿拍出来空白的截图说「面板坏了」或「修好了」**。
6. **`session.v4.jsonl.zstd` 是多帧 zstd**：Node 一次解压只能拿到第一帧。分析长会话/compaction/usage 用现成的 `D:\dsh\.scratch\inspect-session-compaction.mjs`（只读汇总 compaction 事件、turns、usage，不输出正文）或逐帧脚本。
7. **tar 路径不能带盘符**：Git for Windows 的 GNU tar 把 `D:\...` 当远程主机（`Cannot connect to D:`）。解压/打包先 `cd` 或用 `-C` 配相对路径。
8. **`chat` 不是合法 preset 名**：`agentPresets` 合法值如 `standard` / `ptc` / `minimal` / `cordis` / `computer-use`（本仓自定义 `co-watch` 见 bundle）。乱写 preset 名会让宿主以 `fatal load failure` 启动即退。
9. **会话/状态文件别乱删**：`floating-session.json`、`D:\dsh-home\dsh_orb\MEMORY.md` 等是用户数据。清理旧会话或迁移上下文优先 `sessionController.fork()` + `compactNow()` 保留原日志（2026-12-19 已实践过 fork 1,938 事件零差异）。

---

## 7. 下一步开发候选（由用户决定做什么，不是必须全做）

按交接时的证据整理，优先级由用户在下一句话里指定：

1. **收尾未合并小修复（低风险，可让仓库分支更干净）**：§2.3 的 halt 复位 `turnRunning`、`.gitattributes`（单独提交）、工具卡复制按钮修复。合入 `feat/kernel-0.3-migration` 后，对应的远端保留分支可以按用户意愿再删/关上游旧 PR。
2. **验收已加载的 dsh.163–165 功能**：
   - 长任务跑到约 21 万 tokens 时日志里是否出现 `compaction/start → summary → end`（可用 `.scratch` 脚本查会话日志的 `compaction/*` 事件）。
   - 工具执行/思考阶段（无 TTS 播报）直接说新指令，是否一次插话成功且「嗯」不误插。
   - `co_watch` 持续陪看半小时以上的费用/输出频率/插话恢复表现；`voice-toggle` 按钮在页面重载后是否仍稳定回到唤醒态。
3. **项目地图 §4 待办表里的按触发条件项**：如 DSH 将来把路由默认改成 `auth:'required'` 时放行 helper 令牌（判据在 `docs/11-upstream-triage.md` §4.2）、pixel 坐标模式对比实验等。
4. **Watchdog（§8 待办）**：注意 `code_agent` 已从球 preset 下架，若用户重提此需求，先和用户确认放主窗口还是恢复球内 worker 工具。
5. **用户新提出的功能**：以用户当场指令为准。改动代码后按 §3 递增 `0.2.0-dsh.166`（或更高）打包、装进 profile、推 `fork`，并同步更新 `docs/10-project-map.md` 与本文件（若交接状态变化）。

---

## 8. 新会话开场白（用户可直接复制到新对话）

```text
我们要继续开发自建分支的 DSH 悬浮球插件。仓库在 D:\dsh\dsh-orb-cordis。
请先读这三份文件再动手：
1. D:\dsh\AGENTS.md（铁律：只推 fork，不推 origin/不提上游 PR；出包必须递增版本并装进 profile；不自动重启 DSH）
2. D:\dsh\dsh-orb-cordis\docs\16-handoff.md（上一次会话交接文档：当前状态、代码地图、踩坑清单）
3. D:\dsh\dsh-orb-cordis\docs\10-project-map.md（项目地图，按需查历史细节）

当前分支是 feat/kernel-0.3-migration，运行中的 DSH 已于今天 14:23 加载 0.2.0-dsh.165。接下来我要开发的功能是：
【在这里写你要做的功能】
```
