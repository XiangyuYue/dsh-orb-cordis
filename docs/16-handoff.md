# 交接文档：dsh-orb 自维护分支（2026-12-23 14:33 更新）

> **写给下一个新会话**：接手本插件开发前，先读三份：
> 1. `D:\dsh\AGENTS.md`（工作区四条铁律，工作区内会话会自动加载）
> 2. 本文件 `docs/16-handoff.md`（交接时点状态、代码地图、踩坑与下一步候选）
> 3. `docs/10-project-map.md`（完整项目地图与历史批次档案）
>
> 本文件中的版本号、进程启动时间、tgz 大小/哈希、测试数字和文件路径均在 **2026-12-23 14:04–14:33（dsh.170 发布收口时）**实测核对过；提交 SHA 以 `git log -1` / `git ls-remote fork` 为准。若之后有新会话继续改过代码，以 `git status` / `git log` / profile `package.json` 实时结果为准。

---

## 1. 60 秒现状速览

| 项 | 当前实测值 |
| --- | --- |
| 本地仓库 | `D:\dsh\dsh-orb-cordis` |
| 当前开发分支 | `feat/kernel-0.3-migration`（唯一活跃开发分支） |
| 交接时代码基线 | 本批 dsh.170 发布提交（父 `a6eb753`，提交信息 `fix(orb): 彻底移除前台慢工具 cua_run_code 并修复密码看屏超时竞态（dsh.170）`）；在 dsh.169 的 `act_batch` 提速、球会话降噪、陪看/陪玩修复与 helper 球边字幕泡基础上，补齐 ui-cua 官方 `agentPreset:false` 源头去 cua_run_code、球 guard 兜底拒绝原生 `cua`、screen-watch 密码隐私优先修复、preset 镜像同步与 loader-composition 夹具修复；以 `git log -1` 为准。接手时工作树应干净，HEAD 应与 `fork/feat/kernel-0.3-migration` 一致 |
| profile 已装版本 | **`0.2.0-dsh.170`**：profile `package.json` 指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.170.tgz`，`node_modules/dsh-orb/package.json` version 实测 `0.2.0-dsh.170`。tgz mtime `2026-12-23 14:27:16`、大小 `60,057,167` 字节、SHA-256 `FB1F3E8F55783D3E27C49B67288CC51F3ABB602EAB099A0066568641C89505FE`；bundle `version` 已是 dsh.170。同一连续 PowerShell 块删 `node_modules/dsh-orb` 后 `pnpm install --no-frozen-lockfile --update-checksums`：第 1 次 exit 0；备份 `package.json.bak-dsh170-20261223142854`。安装版 dist/cordis 含 `verify_foreground`/`watch-remark`/`speakExternal`/`recoverWedgedChild`/`startCloudRelay`/`act_batch`、新 persona（`严禁调用 cua_run_code`、`绝对不要调用 progress_update 工具`、游戏陪伴不抢鼠标）、`postActionWaitMs: 400`、`thresholdRatio: 0.75`；`.165`–`.169` tgz 保留未覆盖。`orb-agent-models.json` 未改，核对仍为 `overlay=opencode-go/deepseek-v4.1-flash/low`、`background=opencode-go/deepseek-v4.1-flash/high`。profile `cordis.patch.yml` 改前备份 `cordis.patch.yml.bak-dsh170-20261223140608`，`ui-cua` config 现为 `{ enabled: true, agentPreset: false }`，YAML 解析通过。`.169` 为同日中间版本，已被 `.170` 取代 |
| 当前运行实例版本 | **profile 已装 dsh.170，运行中内存宿主仍为 dsh.167（未加载 .168/.169/.170；本轮未重启任何 DSH/helper 进程）**：2026-12-23 14:29 只读 CIM 实测：`DSH NEXT.exe` PID **27016** 命令行含 `resources/app.asar/lib/host.js` 与 profile desktop，启动于 `2026-12-22 14:23:36`，父进程 PID **10092**（Electron 外壳，启动 `14:23:34`），均与 .169 时记录一致。日志证据仍为 `desktop-next-2026-12-23.0.jsonl` `2026-12-23T01:54:47.939Z` 的 `dsh-orb: version 0.2.0-dsh.167`（当日无 .168–.170 version 行）。`.168` 云常驻桥、`.169` 提速/陪伴、`.170` 去 cua_run_code/密码隐私修复都尚未进入该宿主内存；需用户重启 DSH 一次，同时让 profile 新 `ui-cua` 配置与新包生效 |
| 桌面壳版本 | `DSH NEXT.exe` 版本 `2.0.29-next`（装在 `D:\新建文件夹\DSH NEXT\`）；bundle `engines.dsh` 声明 `>=0.3.0-rc.1 <0.4.0-0`（内部内核包此前记录为 0.3.0-rc.x） |
| 远端分支数 | `fork` 5 条（`feat/kernel-0.3-migration` 在本批 dsh.170 推送后指向本批 HEAD，`git ls-remote fork` 与本地 HEAD 一致）、`private` 3 条（均未动）；`origin` 未推 |
| 本地分支数 | 4 条 |
| 鸿蒙 APP 签名包 | **1.1.0 / versionCode 1000114**：`apps/alan-mobile/entry/build/default/outputs/default/entry-default-signed.hap`，别名 `alan-mobile-1.1.0-signed.hap`（同 SHA-256）；磁盘重算主/别名均 1,022,838 字节、SHA-256 `9d152d6be86007d1d70e669fa86b09cb05179a00cfcb2d647c548ae7fee38c10`，mtime `2026-12-23T03:23:04.5198031Z`；最新源 `VoiceInputController.ets` `03:22:50.9846650Z`，源文件晚于/等于 HAP 计数 0。2026-12-24 已用 `hdc install -r` 在本机连接的 Mate 真机（单设备 hdc）上从 `1.0.12` **保留数据覆盖升级成功**（未卸载、保留原 token 与设置），`bm dump` 核实 `versionName=1.1.0`、含 `1000114`、`EntryFormAbility` 与 `ohos.permission.MICROPHONE`，`aa start` 拉起后 `EntryAbility` 进入 `FOREGROUND` 且进程存活；**已装机，具体功能项尚待用户使用验收**。旧 **1.0.13 HAP** 与仓库根 11-26 旧 `alan-mobile-api26-signed.hap` 都已被取代，不要再安装 |

**一句话提醒新会话**：
- **profile 已安装 `0.2.0-dsh.170`，当前宿主 PID 27016 自 2026-12-22 14:23:36 未重启、内存仍是 `.167`（未加载 dsh.168/dsh.169/dsh.170）；需用户自行重启 DSH 一次，即可同时加载 dsh.167 语音自愈、dsh.168 云常驻桥、dsh.169 的 act_batch/降噪/陪看修复、dsh.170 的 ui-cua `agentPreset:false`（原生 `cua` 工具）与密码隐私修复。**不要写成已加载 .168–.170，也不要替用户重启；profile 的 `ui-cua` 新配置也需重启/loader 重载后生效。
- dsh.170 补齐 .169 验收缺口：`cua_run_code` 源头根治（profile `ui-cua` config `agentPreset:false`，官方 `installCuaTools` 完全不注册 `cua_run_code`，只注册全局原生 JSON `cua` 工具；球 allowlist 不含 `cua`，`tools.guard` 对球/陪看 `cua`、`cua_run_code`、`progress_update` 均即时拒绝；非球会话改用原生 `cua`，可还原备份回退，需重启生效）；`screen-watch` 的 deadline 改为进入 `serialize` 后才算，总时限超时后用独立最多 10s 预算补查密码框，检测到密码区域优先返回含「密码输入框」的错误且绝不保存图片；`packages/computer-use/presets/computer-use/agent.cordis.yml` 镜像 persona 与 `postActionWaitMs:400` 同步 bundle；修复 `loader-composition` 夹具的 sessionData/native registry 依赖与 0.3 批调用形状。
- 本轮证据：typecheck/build exit 0；host 定向 16 文件 194 pass/0 fail；voice 144 tests/138 pass/6 skip/0 fail；helper 167 pass/0 fail + node --check 5 文件 + helper tsc 0；client-settings 28 pass；bundle 29 pass；computer-use 全包 37 文件 407 pass / 0 fail（`uia-real` 5/5、`loader-composition` 3/3）；打包安装与 CIM 核对。**不是全仓 `pnpm test` 全绿**；未重启、未做真人/真机验收与 APP 1.1.0 真机验收。


### 1.1 dsh.169 本轮：前台电脑操作提速 + 陪看/陪玩响应修复（2026-12-23 13:45–13:52 实测）

**① 前台 computer use 慢的根因与修复**

- 根因数据（今日会话与日志实锤）：球 overlay 为 `opencode-go/deepseek-v4.1-flash` + `reasoningEffort: high`，每步约 877 个思考 token，模型间隙均值 18.8s（最高 32.8s），工具本身约 3.2s，且每回合只发 1 个 click（107 步 107 回合，约 22s/步）；对比 11:32 用 `deepseek-account/deepseek-flash` 的会话每回合约 4 个工具调用、模型间隙 4.4s（折算约 2~3s/步）。另外 `cua_run_code` 未被球工具遮蔽（单次均值 13.9s、失败率高，模型无视 prompt 仍调用 16 次）；每次截图前后反复隐藏/恢复悬浮球等 ACK 增加约 2s 开销；社区插件 `@eddyskywalker/dsh-chatgpt-subscription` 注入 `progress-updates-nudge`/`runtime-meter`/`deepseek-v41-flash-anchor`/`deepseek-v41-flash-runaway`/`repeat-tool-reminder`/`kimi-repeat-breaker` 等大量 `source.kind` 消息挤占上下文并把解说引向哑巴 `progress_update`。
- 修复：新增原生 `act_batch`（`packages/computer-use/src/batch-actions.ts` + `plugin.ts`），支持 1~10 个 `click`/`input_text`/`hotkey`/`scroll`/`drag`/`wait` 子步骤，坐标校验/映射与现有 click 完全一致，整批一个 `guiTurn`，每步默认间隔 120ms，只在整批结束做一次 `recapture` 返回最终截图；子步骤抛错/abort/`inspectForeground` 发现前台窗口意外变化时立刻刹车，返回已完成步数、失败步/原因与最终画面。球人设提示词鼓励 2~6 个可预判连续动作一次 `act_batch` 做完、明确严禁 `cua_run_code`、进度用普通文本口语回复而不调 `progress_update`；`postActionWaitMs` 600→400。`tool-allowlist.ts` 白名单加入 `act_batch`（现 28 项）、移除 `progress_update`，`CO_WATCH_TOOL_ALLOWLIST` 仍仅 `screen_watch`；`screen-owner.ts` 的 `DESKTOP_TOOLS` 加入 `act_batch`（后台/陪看会话不可抢鼠标）。`plugin.ts` 末尾新增 `ctx.tools.guard`：球 preset `computer-use` 与 `co-watch` 调用 `cua_run_code` 或 `progress_update` 时立即拒绝返回短文案（不再 13.9s CODE_RUN/哑巴卡）。**残余风险（重要）**：Wave 1 源码核对发现 `cua_run_code` 由官方 CUA provider 以 `scope.ctx.tools.include` 注入到 agent 自己的 own 层，`tools.restrict` 只约束继承层、无法从请求工具列表删除它；profile 根 `cordis.patch.yml` 的 `ui-cua` 仍启用（本轮写范围不含该文件），因此“球模型请求列表彻底不含 `cua_run_code`”尚未实机确认，当前保证是 allowlist 不含 + guard 即时拦截；要彻底移除需在 profile 禁用 ui-cua 或让 CUA provider 以 `agentPreset:false` 注册（本次未改）。新 `tests/batch-actions.spec.ts` 7 项与 allowlist 测试全过，`loader-composition.spec.ts` 仍为既有基线失败（`ctx.tools undefined`）。
- profile `orb-agent-models.json`：备份 `orb-agent-models.json.bak-dsh169-20261223134529` 后仅把 `overlay.reasoningEffort` 从 `high` 改为 `low`；`overlay.provider/model` 保持用户选的 `opencode-go/deepseek-v4.1-flash`，`background` 不动（仍 `opencode-go/deepseek-v4.1-flash/high`）；写后 JSON.parse 校验通过。设置页可改回。
- 球会话降噪（`packages/host/src/orb.ts`）：`installSessionNoiseGuard()` 幂等注册 `agent/pre-step` 中间件，仅当消息属于本球主会话 `this.sessionId` 或陪看观察器会话（`CoWatchController` 的 `onSessionCreated/onSessionClosed` 回调维护 `observerSessionIds`）时，过滤 `decision.messages` 中 `source.kind` 属于社区注入干扰（`progress-updates-nudge`、`runtime-meter`、`deepseek-v41-flash-anchor`、`deepseek-v41-flash-runaway`、`repeat-tool-reminder`、`kimi-repeat-breaker` 等）的消息；普通主窗口与 `code_agent` 子代理会话原样透传，`next()` 错误不吞；`halt()` 卸载监听并清空观察器集合。导出 `SESSION_NOISE_SOURCE_KINDS`、`isSessionNoiseMessage`、`sessionIdOfPreStep`。`tests/orb-noise-filter.test.ts` 8 项覆盖。
- 记忆锚点：`memoryPrefix()` 返回纯快照块，`submitPrompt` 用 `joinUserAndMemory(真实用户原话, 快照)` 把用户原话放最前、记忆快照放后（分隔 `MEMORY_SNAPSHOT_SEPARATOR`，含“不是用户刚说的话”提示）；`stripMemoryPrefix/afterSnapshot/recentDigest/mobileSnapshot/flushDiary` 统一走 `stripMemorySnapshot`，新格式取分隔符前用户原话、旧格式（快照在前）仍兼容且只在 `dsh-orb-memory:end` 之后找标记，记忆正文里假 `[用户刚刚说]` 不会串味。`tests/orb-companion-ux.test.ts` 覆盖新旧格式往返。

**② 阿岚陪看视频/游戏时悬浮窗、悬浮球没反应的根因与修复**

- 根因：过去 48h `co_watch` 工具 0 调用、`co-watch` preset 会话 0 个。触发词只写看视频类词，没写游戏陪伴词，用户说“一起/帮我打镜牢”被当成代打进入 14 分钟长回合；长回合中 `isUserBusy` 含 `this.turnRunning` 使 co-watch 饿死，`publishWatchRemark` 也在 `turnRunning` 时拒发；中间步骤解说的 `response` 标记被下一条 assistant 消息抹掉后被折叠隐藏；`progress_update` 只出工具卡不出声不弹气泡；co-watch 解析对 `SILENT.` 或 >180 字 `SAY` 直接判 invalid 丢弃且不写日志；`maxRemarks=30` 太少、`maxSessionCycles=8` 频繁销毁重建会话；未给观察器选低思考快模型；`orb.ts` 记忆快照拼在 `[用户刚刚说]` 前导致锚点 GOAL 抓到记忆里的旧任务。
- 修复（触发与提示词）：`co_watch` 工具描述与 `cordis.patch.yml` 人设同时覆盖视频+游戏陪伴——陪我看/一起看视频/陪我玩/陪我玩会/看我玩/陪我打游戏/一起打游戏 → `start` 持续看屏陪聊、默认绝不移动鼠标；只有明确“帮我打/替我打/代肝”才代打，并要求阶段或每 5~8 个动作用普通文本现场解说进度、用户插话优先；停/别看了/不用陪了 → `stop`。`preset-co-watch` 观察器提示词改为每次只调一次 `screen_watch({seconds:8, quality:"low"})`、有话 `SAY: 一句简短口语`（≤50 字）、没话只输出一行 `SILENT`。
- 修复（控制器 `packages/host/src/co-watch.ts`）：`isUserBusy` 仅 `voice.speechBusy()`（语音播报等必要时刻短暂避让），不再看主回合 `turnRunning`；prompt 插话式 `yieldForUser` 置 paused 并取消在途观察，但只挂 1s 轻量存活 tick（不建会话不调模型），用户空闲持续 ≥2.5s 自动 `resume()` 自愈，绝不永久卡死 paused；`orb.ts` 在 `finishTurn` 与 `cancelTurnForSpeech` 的 `finally` 都调 `coWatch.resume()`。观察器会话创建时 `selectModelKeepDefault(..., reasoningEffort:"low")` 选 overlay 模型（失败仅记 `dsh-orb: co-watch fast model select failed: …` 不致命）。解析宽容：容忍包在引号/反引号/markdown 加粗/代码块/大小写/尾部标点的 `SILENT`；`SAY` 超长（>140）截到 120 字而非整条丢弃；仍要求实际见过 `screen_watch`；短自然口语行（≤45 字、非工具/致歉/套话）也接受；`CoWatchStatus` 新增 `invalid` 计数（工具 output schema 也含 `invalid` 且 `additionalProperties:false` 一致），invalid 与异常写限流日志（前 3 次及之后每 10 次，样例脱敏截短）。预算放宽：`maxDurationMs` 4h、`maxCycles` 1200、`maxSessionCycles` 32、`maxRemarks` 200、`remarkCooldownMs` 18s；`onSessionCreated/onSessionClosed` 在创建、正常轮换、stop/invalidate、迟到 create 回收时成对触发。新增 `co-watch-controller.test.ts`、`co-watch-runtime.test.ts` 覆盖。
- 修复（可见性与发声 `orb.ts` + `voice.ts` + helper）：`publishWatchRemark` 主回合运行中也能发布：规范化空白、限 200 字，`block(key,"assistant",clean,false,"set",undefined,undefined,true,true)`（第 8 个 `silent=true` 跳过 `noteAssistant` 防双播，第 9 个 `forceResponse=true` 常驻可见且不写 `responseKeys`），随后 `voice.speakExternal(clean)` 单次 TTS，并广播 `{type:"watch-remark", text, at}`。`voice.ts` 导出 `speakExternal(text: string): boolean`，有子进程存活且未 muted 时直接 `link.send speak`。长 computer-use 回合的中间解说：`onAssistant` 对带 tool-call/tool_use 的非空 assistant 文本在写入前预登记为 sticky（`isStickyCommentaryMessage`），首帧即 `response:true`、不被下一条 assistant 降级折叠，`stickyCommentaryKeys/Order` 上限 40，溢出最旧者移出并以 `silent=true` 刷新使其自然折叠，`resetTranscript` 清空。helper 端不是把气泡塞进 96×96 球窗口，而是新增**独立透明字幕浮层** `packages/helper/assets/watch-remark.html/.css/.js` + `watch-remark-core.js` + `watch-remark-preload.cjs` + `src/watch-remark.ts`（272×120，`showInactive`、`focusable:false`、`skipTaskbar`、`screen-saver` 层级，默认忽略鼠标；仅在球折叠态 bounds≤104 时显示在球上方 4px，贴顶自动翻到下方并夹在工作区；圆角 12px 白底深字、13px、最多三行 `line-clamp`，显示 8.5s、悬停暂停并临时接收鼠标、移出恢复计时、点击不聚焦打开聊天面板、Esc 关闭；面板展开时隐藏浮层）。球体 `#ball.ball-remark-active` 仅 `box-shadow` 呼吸光效 1.6s，不改 width/height/transform/top/left/right/bottom，不影响拖拽与 ball-style；`did-finish-load` 在 15s 内回放最近一条；浮层纳入 cloak 截屏排除。**限制**：球面板展开（344×444+）时不在球边叠加浮层，依赖面板 transcript 内常驻可见的 response block；真实 Windows 上透明浮层的 hover/click 命中依赖 `setIgnoreMouseEvents(true,{forward:true})` 转发 mousemove，未做真机截图验收。helper 全量 167 pass/0 fail（新增 `watch-remark.test.ts` 11 项），`node --check`（preload/shell/watch-remark 五文件）与 helper tsc 通过。
- 跨模块契约复核：`orb.ts` 调 `this.voice.speakExternal(clean)` 与 `voice.ts` 导出签名一致；`CoWatchController` options 的 `onSessionCreated/onSessionClosed` 与 `orb.ts` 传参一致并在创建/轮换/stop/invalidate 成对触发；`publishWatchRemark` 的 `block` 第 10 个可选参数 `forceResponse` 实参与 `silent=true` 顺序正确（`detail`/`usage` 为 undefined，不会错位）；`tool-co-watch.ts` output schema 字段（ok/active/paused/cycles/remarks/remainingMs/invalid/message）与全部返回一致。

**③ 验证与待用户验收（诚实边界）**

- 本轮实测：`CI=true pnpm typecheck` exit 0；`CI=true pnpm build` exit 0；host 定向 16 文件（新增 `orb-noise-filter`/`orb-companion-ux`/`co-watch-controller`/`co-watch-runtime` 与既有 runtime/runtime-mobile/routes/relay-bridge/relay-client/ball-style/voice-liveness/tool-co-watch/co-watch/voice/memory-lint/diary-append）**tests 194 / pass 194 / fail 0 / skipped 0**；voice 全包 27 文件 **144 tests / 138 pass / 6 skip / 0 fail**；helper 全包 14 文件 **167 pass / 0 fail**，`node --check` 5 个 JS/CJS 全过、helper tsc exit 0；client-settings `section.test.mjs` **28 pass / 0 fail**；bundle 全量 `node --test packages/bundle/tests/*.test.mjs` **29 pass / 0 fail**；computer-use `npx vitest run` **36 files / 404 tests：402 pass / 2 fail**——`loader-composition.spec.ts:112` 既有旧 Loader 契约基线，另 `uia-real.spec.ts:221` 真机密码桌面 `screen_watch` 超时（收到“看屏幕超过总时限”而非“密码输入框”；该文件与 screen-watch 源码未改，Wave 1 worker 13:36 运行及本次单独重跑均复现，按环境型既存失败记录，未修）。
- 按新契约更新的旧断言（未删测试/未弱化等价强度）：`co-watch.test.ts` 允许短平口语并要求 SILENT 包装/长 SAY 截断/仍要求 screen_watch；`runtime.test.ts:1632` 带工具调用中间解说 `response` 由 undefined 改 true（工具卡仍 undefined）；`tool-co-watch.test.ts` 启动文案改为 `陪看/陪玩已启动…不抢鼠标`。
- **待用户重启一次 DSH 后验收**：重启后日志应出现 `dsh-orb: version 0.2.0-dsh.169`；`.168` 云常驻桥应上线（公网 `/health` `pcOnline:true`）；本次 `.169` 的 `act_batch` 真实速度/命中率、`act_batch` 在前台工具列表中的可见性、`cua_run_code` 是否仍出现在真实请求工具列表（残余风险，见上）；真实陪看视频/游戏时 `co_watch` 是否被触发、default 不动鼠标、主回合进行中仍持续观察并对精彩画面出声并出球边字幕泡；CoreSpeechKit/语音 TTS 播报陪看短句；球边字幕泡位置/悬停暂停/点击开面板是否被裁切或穿透；重启后看会话日志确认无 `deepseek-v41-flash-anchor`/`runtime-meter`/`progress-updates-nudge` 来源消息进入球/观察器会话（代码与单测已验证 pre-step 过滤，运行时待日志确认）；paused 空闲自愈与长回合中间解说常驻可见。
- APP 仍是 **1.1.0 / versionCode 1000114**（HAP 未重打，SHA-256 `9d152d6be86007d1d70e669fa86b09cb05179a00cfcb2d647c548ae7fee38c10`，1,022,838 字节；2026-12-24 已通过 `hdc install -r` 保留数据装到 Mate 真机并拉起进入前台，功能项待用户使用验收）；dsh.169/dsh.170 未改 `apps/**`，APP 包本身未变。

---

### 1.2 dsh.170 本轮：ui-cua 源头移除 cua_run_code + 密码看屏隐私优先 + preset 镜像（2026-12-23 14:04–14:33 实测）

**① cua_run_code 为何去不掉、如何真正移除（含副作用与回退）**

- 根因：profile `ui-cua`（`@deepseek-ai/dsh-cua`）默认 `agentPreset:"ptc"`，官方 `installCuaTools` 对非 ptc 预设 agent 走 `createScope(agent.ctx, agent)` + `tools.include(PtcToolRegistry{ name: "cua_run_code" })`，把 `cua_run_code` 注入 agent **own 层**；`dsh-tools` 的 `restrict({allow/deny})` 契约明确豁免 own 层（`visible()` 中 `own?.candidates` 不被 `restrict` 过滤），所以任何 `tools.restrict` 都不可能把球模型列表里的 `cua_run_code` 去掉。`.169` 的 allowlist + guard 只是缓解，模型工具列表仍可能有它。
- 修复：profile `D:\dsh-home\profiles\desktop\cordis.patch.yml` 改前备份为 `cordis.patch.yml.bak-dsh170-20261223140608`；唯一的 `- id: ui-cua`（`name: "@deepseek-ai/dsh-cua"`）的 `config` 由 `{enabled: true}` 改为 `{enabled: true, agentPreset: false}`；`yaml` 解析实测该条等于 `{"id":"ui-cua","name":"@deepseek-ai/dsh-cua","config":{"enabled":true,"agentPreset":false}}`，顶层 27 条其它配置未动（`computer-use` 仍 disabled、`preset-cua-test` 保持、`compaction-basic` 仍 0.75/65536）。官方源码：`config.agentPreset === false` 时 `installCuaTools` 直接 `return register(ctx, tool, rawPrompt)`，**完全不执行创建 PtcToolRegistry / `cua_run_code` 的分支**，只把原生 JSON `cua` 工具（method/params 结构，非程序）注册在插件根 `ctx` 的全局继承层。
- 球侧双重挡住：`ORB_INHERITED_TOOL_ALLOWLIST` 仍 26 项且不含 `cua`/`cua_run_code`/`progress_update`，全局继承层的原生 `cua` 会被 `restrict` 正常滤掉；`plugin.ts` 末尾 `ctx.tools.guard` 增列 `cua`，对 `computer-use`/`co-watch` 调用 `cua`、`cua_run_code`、`progress_update` 一律即时拒绝（标准等非球 preset 放行）。新增 `tests/orb-tool-guard.spec.ts`（真实 ToolRuntime + createScope）：全局注册 fake `cua` 等后 `restrictBallAgentTools` 使球可见列表保留 `act_batch`/`click`、不含三者；guard 对球/陪看三者均 isError，standard 可执行原生 `cua`。该测试还模拟旧 ptc 路径把 `cua_run_code`/`progress_update` 注册进 agent own 层：own 层工具 restrict 遮不掉，.170 的正式移除靠 profile 官方开关在源头不再注入，guard 只负责若仍出现时兜底拒绝执行。
- 副作用与回退：`agentPreset:false` 后，**非球会话（如主窗口）的桌面工具变为原生 `cua` JSON 工具，而不再是 `cua_run_code` 程序工具**（桌面能力仍在，但工具名/调用形态改变；主窗口提示或历史习惯若写 `cua_run_code` 需改用 `cua`）。此配置需重启 DSH（或 loader 重载 profile 补丁）后由官方插件生效；想恢复 `cua_run_code`，还原 `cordis.patch.yml.bak-dsh170-20261223140608` 或删掉 `agentPreset: false` 并重启即可。

**② screen-watch 密码隐私优先于超时原因**

- 根因：`screen-watch.ts` 在进入 `serialize` 串行队列前就计算 `deadline = Date.now() + seconds*1000`，前一次看屏/排队与 `secureBefore()` 全屏 UIA 扫描耗时吃掉 2s 预算，`withWatchDeadline` 抛 `ScreenWatchDeadlineError`（看屏幕超过总时限），外层 catch 只用 `describe(error)` 返回超时，密码框原因被掩盖；隐私结果 `ok:false` 与 `saves:0` 本已正确。
- 修复：`deadline` 移入 `serialize(async () => { ... })` 回调首行、实际拿到串行队列后才计算（`withWatchDeadline` 注释同步）；`withWatchDeadline` 超时拒绝由外层 `.catch` 识别 `ScreenWatchDeadlineError`，用独立 `AbortController` + 定时器最多 **10s**（`SECURE_RECHECK_MS=10_000`）再调一次 `secureRegions(undefined, late.signal)`；若 `lateSecure.length>0` 返回 `{ok:false,error:"检测到密码输入框，已停止看屏，未生成图片。"}`；补查失败/超时仍不保存图片，只保留原超时原因。新增 `expired` 标志在 `saveImage` 前二次检查，超时胜出后被放弃的采集即使晚到也不得保存附件。初版补查预算 3s 在 computer-use 全包并行跑时被 UIA 慢响应耗尽仍报超时，实测后提高到 10s，全包重跑稳定。
- 验证：`tests/uia-real.spec.ts`（真实隐藏密码桌面窗口）**5/5 通过**，`withholds the continuous screen watch on a real password desktop` 返回含「密码输入框」的错误、`saves===0`；`tests/screen-watch-deadline.spec.ts` 新增单测（首次隐私扫描挂起越过 1s 时限、补查返回密码区域 → calls=2、ok:false、含「密码输入框」、无 image、saves=0）**6/6 通过**。

**③ preset 镜像同步与运行时到底读哪份**

- `preset-root.ts` 的 `PRESET_ROOT` 指向 `packages/computer-use/presets/`，只用于源码 overlay / 独立 `agent.cordis.yml` 组合；bundle 打包的 `files` 只含 `lib`/`client.js`/`dist`/`cordis.patch.yml`，解包 `.170` tgz 实测 `presets` 目录数 0。**用户安装后实际运行时 persona 来自 `cordis.patch.yml`（bundle 内联、随 tgz 分发）**，`.169` 已更新它；`agent.cordis.yml` 是测试/独立用镜像。
- 本轮把 `presets/computer-use/agent.cordis.yml` 的 persona 替换为与 `packages/bundle/cordis.patch.yml` **解析后逐字相同**的最新版（含 `act_batch` 2~6 步连招、`严禁调用 cua_run_code`、`绝对不要调用 progress_update 工具`、持续陪看/陪玩默认不抢鼠标且只有明确代打才动手等），`postActionWaitMs` 600→400；保留顶部镜像说明。`tests/preset.spec.ts` 更新断言，`packages/bundle/tests/preset-policy.test.mjs` 独立镜像测试改为 `assert.equal(standalonePersona, persona)` 逐字比对并断言 wait=400。bundle 测试 15 pass 含此。

**④ loader-composition 既有失败真正根因（测试夹具，不是本轮产品代码 bug）**

- `tests/fixtures/cordis.yml` 缺 `@deepseek-ai/dsh-session-data-persisted` 服务，`session-projection`/`system-prompt`/`tools`/`agent` 等 fiber 因依赖未满足一直 inactive（state 0），故 `ctx.tools` undefined；另缺 `@deepseek-ai/dsh-tool-registry-native` 工具根。修复：夹具补 `session-data-persisted`（`session-projection` 只留一行）与 `tool-registry-native`，测试映射表补两个模块 import；期望工具列表补 `.169` 后实有的 `ui_act`/`ui_tree`（共 12 个）；`ctx.tools.execute` 从旧 `callId/name/arguments` 改成 0.3 的 `calls:[{type:"tool-call",id,name,arguments:JSON.stringify(...)}]` 批调用并取 `outcome.results[0].result`。`tests/loader-composition.spec.ts` 3/3 通过（含 overlay inject 测试）。

**⑤ 验证、打包安装与诚实边界**

- 本轮实测：`CI=true pnpm typecheck` exit 0、`CI=true pnpm build` exit 0（bump bundle version 为 .170 后重跑 build + `pnpm --filter dsh-orb run pack` 均 exit 0）；host 定向 16 文件 194 pass/0 fail；voice 全包 27 文件 144 tests/138 pass/6 skip/0 fail；helper 全包 14 文件 167 pass/0 fail，`node --check` 5 个 JS/CJS 全过、helper tsc exit 0；client-settings 28 pass/0 fail；bundle 29 pass/0 fail；computer-use 全包 `npx vitest run` **37 files / 407 tests：407 passed / 0 failed**（`uia-real` 5/5、`loader-composition` 3/3、`orb-tool-guard` 2/2、`tool-allowlist` 7/7、`screen-watch-deadline` 6/6）。
- 打包：`packages/bundle/package.json` version `0.2.0-dsh.169`→`0.2.0-dsh.170`；产出 `dsh-orb-0.2.0-dsh.170.tgz`，mtime `2026-12-23 14:27:16`、大小 **60,057,167 字节**、SHA-256 **FB1F3E8F55783D3E27C49B67288CC51F3ABB602EAB099A0066568641C89505FE**；解包 `package.json` version=.170，标记命中 `verify_foreground`→dist/computer-use/index.js、`watch-remark.html`→dist/helper/lib/main.js、`speakExternal`/`recoverWedgedChild`/`startCloudRelay`→dist/host/index.js、`act_batch`/`陪我打游戏`→cordis.patch.yml+dist、新 persona 四句（禁 cua_run_code / 禁 progress_update / 游戏陪伴不抢鼠标 / act_batch）、`postActionWaitMs: 400`、`thresholdRatio: 0.75`、`maxTokens: 65536` 全部命中；`.165`–`.169` tgz 仍保留（`.169` 60,056,638 字节、mtime 13:45:56 未覆盖）。install 目录（`node_modules/dsh-orb`）复核 version=.170 且同样标记命中。
- 安装：备份 profile `package.json.bak-dsh170-20261223142854` 后依赖改为 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.170.tgz`；同一连续 PowerShell 块删 `node_modulesdsh-orb` 后循环 `pnpm install --no-frozen-lockfile --update-checksums`：**第 1 次 exit 0**，读回 `INSTALLED_VERSION=0.2.0-dsh.170`。只读核对 `orb-agent-models.json`：`overlay=opencode-go/deepseek-v4.1-flash/low`、`background=opencode-go/deepseek-v4.1-flash/high`，未被覆盖。
- 未重启证据：2026-12-23 14:29:36 只读 CIM，PID 27016 `DSH NEXT.exe` 命令行含 `app.asar\lib\host.js`、启动 `2026-12-22 14:23:36`、父 PID 10092（启动 `14:23:34`），与 .169 记录一致；本轮只做文件/包操作与测试，未 Stop-Process/Restart 任何 DSH/helper。profile 已装 .170、内存仍 .167；用户重启一次即可同时加载 .168 云桥、.169 提速/陪伴、.170 修复与新的 `ui-cua` 配置。
- 未完成边界：未重启、未在真实运行会话里验证球请求工具列表确实不含 `cua_run_code`/`cua`（静态证据：官方源码分支 + profile YAML + 单测），未真机验证主窗口原生 `cua` JSON 的桌面操作；未做真人/长时生产验收；独立透明字幕浮层真实 Windows hover/click 命中仍待真机；APP 仍 1.1.0 未重打未真机。`SECURE_RECHECK_MS=10s` 在 UIA 无响应时可能让超时错误最多晚 10s 返回，这是隐私优先的有意取舍（始终不保存图片）。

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
| `feat/kernel-0.3-migration` | 本地 + `fork` | dsh.166 提交 `cdcd3d2`、dsh.167 提交之后，本批 dsh.168 发布提交（父 `b1a38e1`）已推 `fork`，以 `git log -1` / `git ls-remote fork refs/heads/feat/kernel-0.3-migration` 为准。包含此前 `local/orb-build` 的全部历史提交 |
| `main` | 本地 + 三远端 | `0655743`（上游 0.2.0 基线，不动） |
| `fix/orb-turn-watch-lifecycle` | 本地 + `fork` + `private` | `94da11e`，上游 PR #35（**OPEN**） |
| `fix/pack-windows-and-platform-tests` | 本地 + `fork` + `private` | `197dc11`，上游 PR #36（**OPEN**） |
| `fix/ball-ui-render-and-dock-animation` | **仅 `fork` 远端** | `aaefc76`（本地同名分支已删；本地原同名指向 `0655743`） |

**红线：删 `fork` 远端分支前先查上游 PR。** 上游 PR 的 head 若指向 `fork` 的某分支，删掉该分支 GitHub 会自动关闭该 PR（未合并关闭）。
- 本次清理已触发过一次：删掉 `fork/fix/tts-zh-model-digest` 导致上游 PR #89 于 2026-12-22 20:18 被自动关闭。其摘要内容（`78a9fd17…`）已在当前代码里，不影响功能。若需恢复：把 `055a373` 推回 `fork` 的 `fix/tts-zh-model-digest`，再 `gh pr reopen 89 --repo mini-yifan/dsh-orb-cordis`。
- PR #35、#36 的 head 分支都还在，未受影响。
- 清理时删掉的非祖先提交补丁、删除前远端清单备份在 `D:\dsh\.scratch\branch-backup-20261222\`（`*.patch`、`README.txt`、`*-heads-before.txt`）。

### 2.3 保留分支里还没进当前代码的改动（2026-12-23 dsh.167 后复核：halt 已补齐，另两项仍保留）

1. **~~halt 时复位 `turnRunning`~~（`fix/orb-turn-watch-lifecycle` / `94da11e`）— 已在 dsh.167 独立补齐**：`packages/host/src/orb.ts` 的 `halt()` 在 `this.stopWatch()` 后把 `this.turnRunning = false`，随后 `voice.close()` 清除语音侧 `agentBusy/stopping/muted`；`VoiceController` 构造注入 `isTurnRunning: () => this.turnRunning`。`runtime.test.ts` 新增回归（halt 后 `turnRunning` 与语音锁均为 false），`voice-liveness.test.ts` 覆盖状态对账。旧分支补丁其余内容未整体 cherry-pick。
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
#    例如当前 0.2.0-dsh.168 -> 0.2.0-dsh.169（dsh.168 已打包安装；重打前确认同名新版本 tgz 未安装/未发布）
#    重要：packages/bundle/scripts/pack.mjs 不会自动递增版本号！默认读 package.json version（也支持 --version x.y.z 覆盖）。
#    不递增版本 = 同名 tgz 被 pnpm 缓存/复用，用户看到旧代码（踩过多次）。

# 1. 构建 + 打包（产出自包含 tgz，自带运行时 node_modules，装进 profile 不拉 registry）
Set-Location D:\dsh\dsh-orb-cordis
$env:CI = 'true'
pnpm build; if ($LASTEXITCODE -ne 0) { exit 1 }
pnpm --filter dsh-orb run pack; if ($LASTEXITCODE -ne 0) { exit 1 }
# 产物：D:\dsh\dsh-orb-cordis\dsh-orb-0.2.0-dsh.168.tgz

# 2. 修改 D:\dsh-home\profiles\desktop\package.json：
#    "dependencies": { "dsh-orb": "file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.168.tgz" }（正斜杠）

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
- profile `package.json` 改动前可留备份（如 `package.json.bak-dsh168-<日期>`），但不要提交进 orb 仓库。dsh.168 的实际备份是 `package.json.bak-dsh168-20261223113751`（dsh.167 原备份 `package.json.bak-dsh167-20261223042252`、dsh.166 原备份 `package.json.bak-dsh166-20261223033808` 仍在）。

### 3.3 沙箱 / 权限 / 密钥

- 当前会话文件策略若为 `danger-full-access` 且审批提示被关闭：直接执行网络、git、pnpm 命令，**不要**再传 `sandbox_permissions`（审批被拒是自动的）。
- 若新会话沙箱默认受限：git 远端操作（管道错误）、`pnpm install`（卡链接阶段）、工作区外写入（`D:\dsh-home`、`C:\Users\...`）都需要 `danger-full-access`。
- **密钥安全**：`D:\dsh-home\profiles\desktop\orb-voice.json`、profile 的 `cordis.patch.yml` 等可能含 API key / token。不要打印到对话或文档里，不要复制进 git 仓库。改 `orb-voice.json` 前先备份、只改目标字段。

---

## 4. 代码地图（做新功能去哪改）

| 模块 | 关键文件 | 职责与注意点 |
| --- | --- | --- |
| Bundle / 预设与提示词 | `packages/bundle/cordis.patch.yml`、`packages/bundle/package.json` | 球主预设 `preset-computer-use`、陪看预设 `preset-co-watch`、人设提示词、`compaction-basic`（当前 `thresholdRatio: 0.75`、`retainRatio: 0.12`、`headroomTokens: 0`、`maxTokens: 65536`，`modelPolicies` 对 `deepseek-account/deepseek-flash` 也是 0.75）、pruner `thresholdChars: 65536`（head 49152 / tail 8192）、`- id: tool-code-agent`（`dsh-orb/computer-use/code-agent`）已恢复、`orb-code-agent-registry` 保留、官方 web 工具挂载。`exports` 已含 `./computer-use/code-agent` 与 `./computer-use/code-agent-registry` |
| 后台委派 / 前台秘书 | `packages/computer-use/src/code-agent.ts`、`code-agent-registry.ts`、`code-agent-unattended.ts`、`policy.ts`、bundle 人设 | 前台是秘书：小事/实时交互自己做（禁手写 `cua_run_code`），调研/开发/构建/安装/交付物主动非阻塞派 `code_agent`。并发按 `Map<callerId, Map<sessionId, Delegation>>`，每委托独立 watch/AbortController，registry 按 worker sessionId 存槽；`code_agent` 接受后立即返回。worker 是 `standard` preset，新建会话模型读 `orbCodeAgentModel.currentSelection()`（`store.models().background`，不是 overlay pin）；`BACKGROUND_ROLE` 禁止再委派。**残余风险**：`code-agent-unattended.ts` 仍对 worker `approval/request` 自动 `allowed-once`，新增的只是硬规则与测试断言，未改成按命令风险白名单拦截 |
| Bundle 组装/打包 | `packages/bundle/scripts/assemble.mjs`、`pack.mjs`、`packages/bundle/package.json` | `pack.mjs` 把运行时依赖拷进 staging 再用相对路径 `tar` 打包；`version` 决定 tgz 文件名 |
| 球工具白名单 | `packages/computer-use/src/tool-allowlist.ts` | `ORB_INHERITED_TOOL_ALLOWLIST` 当前 **26 项**（含 `act_batch`、`co_watch`、`code_agent`/`code_agent_status`/`code_agent_stop`；不含 `cua`、`cua_run_code`、`progress_update`）；`CO_WATCH_TOOL_ALLOWLIST` 仍仅 `screen_watch`；`restrictBallAgentTools` 仍按 agent scope 调 `tools.getAll(agent)`。**dsh.170**：profile `ui-cua` config `agentPreset:false` 让官方 `installCuaTools` 完全不注册 `cua_run_code`、只注册全局继承层原生 `cua`（可被 restrict 滤掉，白名单保持不含）；`plugin.ts` 末尾 `ctx.tools.guard` 对两球 preset 的 `cua`/`cua_run_code`/`progress_update` 均即时拒绝；若旧 ptc 路径仍把 `cua_run_code` 放 own 层，restrict 不能隐藏但 guard 兜底拒绝。 |
| 宿主核心 | `packages/host/src/orb.ts` | `OrbRuntime`：会话绑定、`submitPrompt` / `interject` / `stopTurn` / `finishTurn` / `halt`、记忆快照、co-watch、语音回调、手机/附件广播。手机来源 user/assistant 块（含流式）与 `block-drop`/`turn`/`status` 实时推 helper socket，重连 `accept()` 回放含手机消息（helper 用 `forHelper()` 带附件视图）；手机回合不发会触发展开的 `voice-hold`/`question`/`agents`；`turnSource` 由 `beginTurn` 按回合捕获，手机回合 `voice.setSilent(true)`（PC 静音仍镜像手机）；`mobileQuiet()` 抑制 PC 麦克风。`halt()` 末尾 `publishScreenOwner(undefined)`；**dsh.167**：`VoiceController` 注入 `isTurnRunning: () => this.turnRunning`，`halt()` 在 `stopWatch()` 后复位 `turnRunning=false`，`voice.close()` 清语音 `agentBusy/stopping/muted`（保留 dsh.166 helper/turnSource/prompt-ack/attachments/compaction 逻辑）。**dsh.169**：`installSessionNoiseGuard` 的 `agent/pre-step` 只对球主会话与观察器会话过滤社区注入 `source.kind`（主窗口/子代理透传），`halt` 卸载；记忆快照改为用户原话在前；`isUserBusy` 仅看 `voice.speechBusy()`，`finishTurn`/`cancelTurnForSpeech` finally 调 `coWatch.resume()`；观察器创建用 `selectModelKeepDefault(..., reasoningEffort:"low")`；`publishWatchRemark` 主回合中可发（`block` 第 8 个 `silent=true`、第 9 个 `forceResponse=true`，不改 `responseKeys`），`voice.speakExternal` 单次 TTS + 广播 `watch-remark`；中间带工具调用的解说预登记 sticky 常驻可见（上限 40） |
| 手机宿主网关 | `packages/host/src/mobile.ts` | 协议 **3**。`prompt` 与 `{type:'interject', text, clientId?, attachments?}`（附件是 `/upload` id）底层都是取消旧轮+等 `turn/end` 再以 mobile 来源开新轮；带 `clientId` 成功回 `accepted(clientId)`，失败回 `error(clientId,message)` 并配 `block-drop`/`status`，不误发 accepted。`MOBILE_MAX_MESSAGE_BYTES` **64 KiB**；WS 接受即发 `hello`，1000ms TTL/版本快照缓存，同 socket 500ms 重复 `sync` 合并；`ping` 即回 `{type:'pong', at}`，`/health` 仍即时 `{ok:true, protocol:3}` |
| 云端常驻桥 / 头像与外观自定义 | `packages/host/relay/server.ts`、`relay/build.mjs`、`src/relay-client.ts`、`src/index.ts`、`src/preferences.ts`、`src/ball-style.ts`、`src/routes.ts` | dsh.168：VPS systemd `--user` 服务常驻单文件 `alan-bridge.cjs`；PC 由 `startCloudRelay` 主动 WSS 外连 `/pc-link`（CA 校验+pcToken）并复用本地 `/ws` 单管道；服务端持久化历史、头像与 LRU 媒体缓存；`POST /avatar` 与 `/avatar/image?id=`/`?preset=` 同步头像（宿主 `AvatarMime`/`sniffAvatarMime` 支持 GIF/PNG/WebP/**JPEG**，写盘扩展名无关、`readAvatar().mime` 返回真实类型）；`POST /ball-style` 在线经 `/pc-link` 转发 `{type:'ball-style-set',patch}` 到 `writeBallStyle` 实时刷电脑球，离线 `200 {ok:false,pcOnline:false,error:'pc-offline'}`；电脑球外观 `orb-ball-style.json` 6 palette/透明度 0.75–1/字号 0.9–1.2，设置页卡片与 APP 入口共用 |
| 语音宿主控制 | `packages/host/src/voice.ts`、`packages/voice/src/noise.ts` | `VoiceController`：`onUtterance`、`speechBodyBusy`、epoch 取消、停止词 `stop-intent`、200ms 附和语义窗、TTS 队列。新增 `micEnabled()`/`setMicEnabled()`（默认 true），持久化经 `persistMicEnabled` → `store.setVoice` 写回 `orb-voice.json`，只切收音不关 TTS；关麦后 `listenMode()` 稳定 `'off'`、迟到 `speechId` 经 `discardedSpeechIds` 丢弃；`mobileQuiet()` 在手机回合抑制 PC 麦克风聆听；`onUtterance` 对空/标点/filler/过短低 RMS 碎片二次过滤，保护短指令/短情绪/停止退下插话。**dsh.167 语音自愈看门狗**：播放卡死硬超时 `playbackDeadlineMs(textLength)=min(180000, max(45000, 25000+700×len))`（短句下限 45s，如 60 字 67s，上限 180s），`poll()` 发现 `queue.playing` 超时即 warn `dsh-orb: playback stuck id=…`（不含正文）+ 发 `stop-speak` 清卡住的 playing、释放 `bodyBusy` 并推进下一句，迟到旧 id 的 `playback end` 不会重复消费；收音自愈：`live && micEnabled && deviceWanted && !micOpen` 持续 `MIC_REOPEN_AFTER_MS=5000ms` → warn `dsh-orb: microphone closed while listening is wanted…` 并强制 `pushListen(true)`（带 device=true），每 5s 一次最多 `MIC_HEAL_ATTEMPTS=3` 次，仍 closed 则 `recoverWedgedChild('mic-not-opening')` 重建语音子进程生命周期（保留 pinned/持久化 voice/tts/micEnabled、questionOpen/silent/seen，清掉旧播放队列/定时器/锁，重新 configure+强制 listen；`SELF_HEAL_COOLDOWN_MS=45000` 内只慢强制 listen、不反复 fork；micEnabled=false 永不触发）；`STOPPING_TIMEOUT_MS=15000` 到期清 stopping、未在真实回合则清 muted 并 `pushListen(false)` 恢复聆听（warn `dsh-orb: clearing stale stopping latch after …`）；`AGENT_BUSY_GRACE_MS=3000` 与宿主真实 `isTurnRunning` 对账，持续不匹配超 3s 对齐并在真实空闲时清 stopping/muted（warn `dsh-orb: voice agentBusy reconciled …`）；`haltSpeech()` 在无运行回合时清 muted/stopping，`beginTurn/clearSession/close/fresh/setMicEnabled/applySettings` 正确复位或先 `expireStopping()` |
| 持续陪看 | `packages/host/src/co-watch.ts`、`tool-co-watch.ts` | `CoWatchController`（宿主时钟、单飞、epoch）。**dsh.169**：预算 4h / 1200 次 / 每会话 32 轮 / 200 旁白 / 18s 冷却；`isUserBusy` 仅 `voice.speechBusy()`，`yieldForUser` paused 后 1s 轻量存活 tick、空闲 ≥2.5s 自动 `resume()`；`onSessionCreated/onSessionClosed` 在创建/换会话/stop/invalidate 成对回调供宿主维护 `observerSessionIds`；`SILENT`/`SAY` 宽容解析（包裹引号/markdown/大小写/尾标点、长 SAY 截到 120 字、仍要求见过 `screen_watch`、短平口语可接受），`invalid` 计数入 `CoWatchStatus`/工具 output schema，invalid 与异常限流脱敏日志；`co_watch` 描述覆盖视频+游戏陪伴（`start/stop/status`）。`co-watch` 会话创建后 `resolveAgent` 再 fail-closed 限工具 |
| 电脑操作 / UIA / 看屏 | `packages/computer-use/src/plugin.ts`、`uia.ts`、`uia-script.ts`、`uia-tools.ts`、`windows.ts`、`observe.ts` | `applyComputerUse` 是入口；自建 UIA 助手跑在独立 PowerShell 5.1 子进程（内存编译 C#，不往宿主塞原生模块）；`windows.ts` 的按键/点击释放统一走 `try/finally` 与 `withHeldKeys`；`screen_watch` 带取消与密码区遮罩 fail-closed ；**dsh.169**：新增 `batch-actions.ts` 与原生 `act_batch`（1~10 步 click/input_text/hotkey/scroll/drag/wait，复用 click 坐标映射，整批单 `guiTurn`、步间默认 120ms、只最终 `recapture` 一次、失败/abort/前台变化刹车并返回已完成步数与最终画面），`DESKTOP_TOOLS` 含 `act_batch`，两球 preset 的 `cua_run_code`/`progress_update` guard 拒绝 |
| 看屏隐私与 preset 镜像（dsh.170） | `packages/computer-use/src/screen-watch.ts`、`presets/computer-use/agent.cordis.yml`、`src/plugin.ts` | `screen_watch` deadline 进入 `serialize` 后才计算；`withWatchDeadline` 超时由外层 catch 识别 `ScreenWatchDeadlineError`，用独立 AbortController 最长 10s 补查 `secureRegions`，检测到密码区域返回「检测到密码输入框…」且不保存；`expired` 标志禁止被超时放弃的采集事后 `saveImage`。独立镜像 `presets/computer-use/agent.cordis.yml` 的 persona 与 bundle `cordis.patch.yml` 逐字一致、`postActionWaitMs:400`；tgz 不含 presets（`PRESET_ROOT` 仅供源码 overlay/独立组合），运行时人设来自 bundle `cordis.patch.yml`。guard 增 `cua`。 |
| 语音子进程与模型清单 | `packages/voice/src/child.ts`、`settings.ts`、`noise.ts`、`manifest.ts` | KWS/ASR/TTS 子进程入口；`vadThreshold` 默认 **0.6**（0.3–0.95，传 sherpa `sileroVad.threshold`）、`minSpeechMs` 默认 **500**、`minSpeechRms` 默认 **0.008**。`mic-mute` 在 `ring`/KWS/VAD/meter 前丢帧、复位 VAD/KWS、清 pending、中止在途云 ASR；`finishDecode` 再次过滤。`isProtectedShortUtterance`（显式短指令表+动作动词前缀 2~6 字+短情绪）与停止/退下/插话关键词豁免时长/RMS；`fromWake` 剥唤醒前缀后跳过声学门槛但仍查 filler（`阿岚啊` 仍拒）；`isSubstantiveInstruction` 拦纯语气。**边界**：`minSpeechMs` 是 ASR 后最终闸，极短非保护噪声段仍可能上传一次云 ASR 但不成为回合/插话/日记，真机声学效果待用户实测。`manifest.ts` 钉 Hub commit 与 sha256 白名单；**dsh.167**：`PlaybackReceipts`（最近 128 id，`PLAYBACK_RECEIPTS_LIMIT=128`）让 `Engine.endPlayback(id, stopped)` 对每个受理/开始的播放 id 恰好发一次 `playback end`——覆盖自然播完、打断/新句顶替、token 已变、`setImmediate` 排空窗口、播放器异常/无输出设备；`stopSpeak()` 同步 finalize armed/player 状态，token 不再吞终态回执（只抑制迟到音频/start）；Qwen/local/custom 共用 armed `finish(stopped)` 与去重账本，local ttsWait 取消即删。抓音自愈：`micGen` 代次守卫 + `capture===source` 忽略旧 capture 迟到 `onPcm/onReady/onFailure`；`stallRestarts>=3` 不再永久 `stopMic`/停 micWatch，而是 `mic open:false` 去重一次并保持 `micWanted` 驱动的 `MIC_SLOW_RETRY_MS=15000` 退避慢重试，恢复供流清 `stallRestarts/captureFailures`；拒权 `MIC_DENIED_RETRY_MS=30000` 重探；`switchMic` 等旧 `NativeCapture` 退出至多 `MIC_LAUNCH_EXIT_WAIT_MS=800` 再拉新，`launchPending` 去重；`checkMic` 用 `peak < MIC_SILENT_PEAK`（0.002）而非 `===0`，0.0003 也判静音，cpal 静音/失败不再被 `forceNative` 阻断切回 native，按退避 `scheduleRelaunch`/`retireCapture`/`handleCpalSilence` 持续重试 |
| 原生抓音与设备回退 | `packages/voice/src/capture.ts` | `NativeCapture` 封装 Windows native helper：**dsh.167** `close()` 先置退出清理（`stdin.end` 有守卫），若 helper 未在 `CLOSE_KILL_MS=500ms` 内退出则由 unref 的 kill 定时器强制结束，exit/close 只回调一次 `onExit` 并清 ready/kill 定时器与 readline（`exited` 字段防重入）；配合 child `switchMic` 等旧进程退出（上限 800ms）后才拉新，避免新旧 helper 同时抢麦克风导致回退到哑 cpal 的连锁失败 |
| Electron 悬浮球窗口 | `packages/helper/src/main.ts`、`geometry.ts`、`preload.cjs`、`assets/shell.js`、`assets/attachments.js`、`floating.html`、`floating.css` | `main.ts` 管窗口/IPC/锚点（`did-finish-load` 清 `lastPinned=false` 并报宿主）；`geometry.ts` 有 `previewExpand`/`expandedOverlayBounds`；`shell.js`、`attachments.js` 是**纯 JS 资源、不被 tsc 检查**（见 §6）。`attachments.js` 被 `shell.js` 顶部 ES module 静态 import，`floating.html` 只加载 `type="module"` 的 `shell.js`，CSP 允许 self 且 `img-src` 含 `blob:`；附件预览条/拖拽/粘贴/本地路径/IPC `showOpenDialog`，纯附件可发送，单文件 24MiB/≤9 个/总量 32MiB 三层门禁与宿主一致；`createHelperLineFramer` O(n) 分帧，超帧丢弃到换行只报一次 status 不断 socket。`prompt` 带 `clientId`，宿主回 `prompt-ack {clientId, ok, message?}`，失败 `shell.js` 合并原文与新输入、恢复缩略图并聚焦；旧无 clientId 路径不发 ack。`setRunning()` 不再自动 `showWorkPanel()`（仅本地面板发送/语音 prompt 展示）；球 `#voice-toggle` 28×28（收起 96×96 窗内 `[66,94)`，四方向镜像距边 ≥2px），点击发 `set-mic` 切收音并显 `mic-state`（docked 6px 边条仍隐藏），右键「麦克风收音」勾选、语音总项改名「语音总开关（唤醒 / 输入 / 播报）」 ；**dsh.169**：`watch-remark` 球边字幕泡是独立透明置顶浮层（`src/overlays.ts` `openRemark`、`src/watch-remark.ts`、`assets/watch-remark.*`），272×120 `showInactive`/`focusable:false`/`screen-saver`，仅球折叠态显示在球上方 4px（贴顶翻下方）、8.5s 自动隐藏、悬停暂停、点击不聚焦开面板、`did-finish-load` 15s 回放、cloak 排除；不动球窗口 bounds/ball-style，球体仅 box-shadow 呼吸光效 1.6s；面板展开时隐藏浮层 |
| 设置页 | `packages/client-settings/src/index.ts`、`packages/client-settings/client.js` | 设置读写路由与前端逻辑；`POST /.dsh-orb/voice` 合并保留 `micEnabled`；模型 pin 只在 select `onChange` 发 POST，已加同值 no-op 守卫；前端测试在 `packages/client-settings/tests/section.test.mjs`（25 过） |
| 记忆 / 人设 / 主动性 | `packages/host/src/chat-mode.ts`、`proactive.ts`、`share.ts`、`tics.ts`、`memory-lint.ts`、`orb.ts` | 球工作区 `D:\dsh-home\dsh_orb`。预算：`MEMORY_INJECT_MAX` **9000**、`MEMORY_TOPIC_BUDGET` **3600**（`TOPIC_MAX_LINES` **80**）、`state.md` **1400**、`short.md` **1800**（未决 ≤900、最近节选 ≤1100）、`people.md` **900**；`recentDigest` 标签 `他：`/`阿岚：`（`chat-mode` 兼容旧标签），`short.md` 本地时间，注入过滤无日期开发备注、保留小节语境；`compaction/end`（含手动 `/compact`）清 `lastMemoryInjected`。`AGENTS.md` 的旧记忆标记块由 `syncMemory()`/`syncChatMode()` 只摘旧记忆、保留 `dsh-orb-chat` 人设块，实时记忆统一走 `memoryPrefix`（首轮/变化/每 8 轮/压缩后全文，中间轮指针） |
| 鸿蒙 APP | `apps/alan-mobile/AppScope/app.json5`、`entry/src/main/ets/mobile/ChatCacheStore.ets`、`OrbClient.ets`、`Attachments.ets`、`Diagnose.ets`、`VoicePlayer.ets`、`pages/Index.ets` | 版本 **1.1.0/1000114**，协议 3。dsh.168 APP 主集成：默认候选云 IP（`wss://124.220.25.171/ws`，旧域名迁移到 IP，保留局域网候选竞速）；仅对 `124.220.25.171` 的 WS/HTTP/上传/附件/音频/诊断/头像/电脑球请求传 `caPath`；`bridge-status`/`pcOnline` 三态提示，普通离线 prompt 入 outbox 且 `flushOutbox` 要求 `pcOnline!==false`，上线自动 flush，离线 interject 留草稿，accepted/error 只匹配已知 clientId；CoreSpeechKit 本地语音输入默认填可编辑草稿、`语音直发` 默认关闭并持久化、切后台/取消/销毁释放；顶栏/助手气泡缓存显示服务端头像并随 `avatar-changed` 刷新，6 预置 `?id=` 与相册压缩 JPEG 上传；聊天外观 `ChatLookStore`（浅/深/跟随系统，当前跟随系统安全回退浅色、5 气泡色、壁纸及透明度）；2×2 `EntryFormAbility` 通过 `alan_widget` preferences 刷新；电脑球外观入口 `POST /ball-style`。`ChatCacheStore` 按 sessionId 缓存最近 200 条到 `context.filesDir` JSON（循环 `writeSync` 写满字节、`finally closeSync`，`tmp`→rename 失败走 `.bak` 备份替换+失败回滚+bak 兜底）；草稿（≤20,000 字）/outbox（≤50 条）/`lastGoodEndpoint` 存 preferences，不缓存图片/音频字节（图片靠 `Attachments` 本地磁盘缓存离线命中）。`OrbClient` 单实例多候选：lastGood（仅主/备配置内）→主→备，首选立即连、700ms 错峰并发第二候选，单次超时 3500ms，落选/迟到回调按独立 socket+attemptId 隔离关闭；退避 0.5/1/2/4 最高 5s；`reconnectNow(force=false)` 健康时 no-op；20s ping、50s 无消息判死重连、`sync()` 节流 2s、回前台立即重连；`activeEndpoint()` 同步给 Uploader/Attachments/VoicePlayer（地址未变不清缓存）。`Index.ets` 启动先恢复缓存/草稿/outbox 再 `connect()`，300ms 防抖落盘、切后台/退出 flush、`hello` 按 key 合并不清屏、session 变化切缓存；IP/Token 移入设置弹层+状态 pill；运行中「打断插入」/「停止」；乐观气泡 + `accepted(clientId)`/`error(clientId)`/`block-drop` 幂等，outbox queued 不参与快照匹配、sending 只匹配基线之后新 server user block，普通文本离线入 outbox FIFO、离线 interject 不排队留输入框；长按复制、上翻不强拉底+回到底部、`status` 顶部短提示节流、`notice` 不进手机记录 |

---

## 5. 周边依赖与 profile 配置（改代码前要知道的外部耦合）

- **profile `D:\dsh-home\profiles\desktop`**：
  - `package.json` 的 `dsh-orb` 当前指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.168.tgz`，已装版本 `0.2.0-dsh.168`；本次改依赖前的备份实测为 `package.json.bak-dsh168-20261223113751`（dsh.167 原备份 `package.json.bak-dsh167-20261223042252`、dsh.166 原备份 `package.json.bak-dsh166-20261223033808` 保留）。
  - `package.json` 里 `dsh-context` 指向 `file:D:/dsh/dsh-context/dsh-context-0.95.3.tgz`。旁边仓库 `D:\dsh\dsh-context` 是本地修过的 context 插件（fold worker 的 begin/chunk/done 全改 JSON 传输修 `DataCloneError`，文档记录提交 `3ab5322`）。若动上下文折叠或会话统计，要知道这一层是本地 fork，不是官方原版。
  - profile 的 `cordis.patch.yml`（在 profile 目录）中：官方 `computer-use` 与 `computer-use-cua-driver-native` 已禁用，全局 `cua_run_code` 已移除（`preset-cua-test` 自有 provider/native 保留）；球只用自己的原生 UIA / 截图工具 + `co_watch`。改工具链时若发现工具「没注册」或「少了」，先看 profile 这份 patch 与球白名单两处。
  - 模型：profile `agent-default-model` 当前实测为 `kimi-code/k3.2-flash`（本轮未动）。球 `orb-agent-models.json` 的 `overlay` 与 `background` 两轨现均为 `{"provider":"deepseek-account","model":"deepseek-flash"}`（已从故障的 `opencode-go` 改掉；原件在备份目录）。不要再把 `opencode-go` 写回球的模型 pin（曾 `NGHTTP2_ENHANCE_YOUR_CALM`/`ECONNREFUSED 127.0.0.1:7890`）；请求失败时当前代码无自动换 provider 回退，`catalog.ts` 的 1.5s 超时降级只用于模型目录读取。
  - 压缩：profile 根级 `compaction-basic` 与球 preset 均已对齐 `thresholdRatio: 0.75, retainRatio: 0.12, headroomTokens: 0, maxTokens: 65536`，两处 `modelPolicies` 对 `deepseek-account/deepseek-flash` 均 0.75；pruner `thresholdChars: 65536`（`headChars: 49152, tailChars: 8192`，仅单条工具输出码点超 64K 才裁中段）。安装版 `dsh-compaction-basic` 0.3.0-rc.3 公式 `thresholdTokens = floor(min(W×thresholdRatio, W−O−headroomTokens))`；W=1,048,576、O=256,000 时触发 **786,432**，保留 95,109；小窗 W=262,144、O=32,768 时触发 196,608。双监听安全已源码核实：`agent/pre-step` 是 waterfall 串行，先压者降到阈值下后后压者重测直接返回，锁是持久日志 `compaction/start`/`compaction/end`。配置已用安装版 `BasicCompactionEngine.Config` 校验通过。
  - 语音：`orb-voice.json` 实际写入 `micEnabled:true, vadThreshold:0.6, minSpeechMs:500, minSpeechRms:0.008`，保留 `wakeThreshold:0.35`/`wakeScore:1.2`，全部 `*Key` 字段未改。
  - 记忆与配置备份：`D:\dsh\.scratch\polish-backup-20261223-032718` 先备份 8 个文件且 sha256 与原件一致，未放进 `memory/archive`：`dsh-home\dsh_orb\AGENTS.md`、`memory\{diary,MEMORY,short,state}.md`，以及 `dsh-home\profiles\desktop\{cordis.patch.yml,orb-agent-models.json,orb-voice.json}`。最小清理：`AGENTS.md` 6429→2137 字符（旧记忆块已摘，人设块逐字未变）；`MEMORY.md` 51→50 行（维护上限 80 行/约 3600 字、旧“未经明确指令不许派 code_agent”替换为 12-23 前台秘书规则并带来源、删开发备注行、`语音 Bella` 更正为实际 `语音 Cherry`）；`state.md` 顶部 1400 字上限、`手机通道` 过期 503 状态改为当前真实状态；`short.md` 仅节选 17 行标签改 `他：`/`阿岚：`；`diary.md` 仅删 1 行明确噪声 `2026-12-21 他：啊，我牛哥。`。未删改原始会话 jsonl 与 archive。`memory-lint` 当前实测 exit 0：`0 ERROR / 1 WARN`（既有 `MEMORY.md [source-missing]`：最近 3 条中 1 条旧游戏条目缺来源，未编造来源补写）；`renderMemoryBlock` 实测 5139 字符，含新秘书规则、不含旧禁派与过期 503。残余边界：若 pre-step 压缩发生在当前消息算完 `pendingMemoryPrefix` 之后，这一请求可能只带指针、下一轮补全。
- **云端常驻中继（dsh.168，2026-12-23 11:35–11:38 实测）**：VPS `124.220.25.171` 上 systemd `--user` 单元 `alan-bridge.service`：`ExecStart=/usr/bin/node /var/www/alan/bridge/server.cjs /var/www/alan/bridge/config.json`、`Restart=always`、`RestartSec=3`；用户 `alan-relay` 的 `Linger=yes`；`ActiveState=active`、`SubState=running`、MainPID 2002297，且 `ss -ltnp` 仅见 `127.0.0.1:17390`。部署目录 `/var/www/alan/bridge/` 含 `server.cjs`（644，166,747 字节，SHA-256 `33e0401d834224f50f2e79b035f376405c6d3d955bd8bdde2c390b41e7fd4fc6`）、6 个预置 `avatars/{point,rice,heart,cheer,cheeks,smile}.gif`、`data/history.json`（持久化历史）、`data/avatar-image` 与 `data/avatar-meta.json`（当前为 PC 同步的预置头像）、`data/cache/`（附件/音频 LRU 磁盘缓存，上限 256MB）和 `config.json`（chmod 600，含 port/clientToken/pcToken/dataDir，**不记录内容**）。本机配置 `D:\dsh-home\dsh-orb\cloud-relay.json` 的字段名为 `enabled`/`serverUrl`/`wsUrl`/`pcToken`/`caPath`（值不写入文档）；`serverUrl=https://124.220.25.171`，`wsUrl=wss://124.220.25.171/pc-link`，`caPath=D:/dsh-home/dsh-orb/relay-ca.pem`。
- **TLS 与网络实测（dsh.168）**：Caddy 配置 `/var/www/alan/config/Caddyfile` 保留原 `alan.evanyuepersonalagent.site` 块并新增 `https://124.220.25.171` IP 块（`tls /var/www/alan/config/relay-ip-cert.pem /var/www/alan/config/relay-ip-key.pem`，反代 `127.0.0.1:17390`），全局 `default_sni 124.220.25.171` 是因为 Windows Schannel curl 对 IP URL 不发 SNI、Caddy 无 SNI 握手报 internal error。Caddyfile 备份 `/var/www/alan/config/Caddyfile.bak-20261223-104846` 与 `Caddyfile.bak-20261223-105118-pre-sni`。网络边界：非 443 端口公网被拦、域名 SNI 被 RST、IP 443 可用。服务器证书/私钥在 VPS `/var/www/alan/config/relay-ip-cert.pem` / `relay-ip-key.pem`；**根 CA 私钥只在本机 `D:\dsh-home\dsh-orb\relay-tls\ca.key.pem`（VPS 上已删，实测 absent）**。公开根证书副本：`packages/host/relay/relay-ca.pem`、`D:\dsh-home\dsh-orb\relay-ca.pem`、APP `entry/src/main/resources/rawfile/relay-ca.pem`（均仅 CERTIFICATE，无私钥）。Windows Schannel 因本地自签叶子无公网 CRL/OCSP，必须 `curl.exe --noproxy '*' --ssl-no-revoke --cacert D:/dsh-home/dsh-orb/relay-ca.pem`（`--ssl-no-revoke` 只跳过吊销查询，仍校验证书链/SAN；**禁止 `-k`**）。2026-12-23 11:35 实测公网 `/health` 200 `{"ok":true,"protocol":3,"bridge":true,...}`，无 token `POST /ball-style` 401；VPS 本机 `17390/health` 与旧隧道 `17381/health` 均 200、`alan-caddy` active。原计划任务 `AlanMobileLocal` 与 `17381` SSH 反向隧道保留作局域网/旧路径兼容。
- **dsh.168 新功能行为**：PC 宿主的 `startCloudRelay` 主动建立 WSS 外连 `/pc-link`（用 CA 校验证书、pcToken 鉴权，退避自动重连上限≤10s），不依赖 SSH 隧道；与本地 `/ws` 移动网关建立单管道 WS 转发，并把附件/音频 HTTP 代理到本地；服务端磁盘历史与头像/媒体缓存使 APP 离线也能秒开 `hello`/头像/历史，`hello.pcOnline=false, bridge=true`，上线广播 `bridge-status` 并自动 flush 离线留言队列。`POST /avatar` 可由 APP 同步服务器头像并下发桌面球（GIF/PNG/WebP/**JPEG**，魔数与 MIME 一致校验）；`POST /ball-style` 把 palette/panelOpacity/fontScale 补丁透传给电脑球 `writeBallStyle` 实时刷新，PC 离线明确返回 `pc-offline`。电脑球外观持久化 `orb-ball-style.json`（6 palette + 透明度 0.75–1 + 字号 0.9–1.2，clamp 校验），电脑设置页「悬浮球外观」卡片和 APP 入口共用。APP 侧还新增 CoreSpeechKit 语音输入（默认填可编辑草稿、「语音直发」默认关闭）、聊天外观（浅/深/跟随系统、5 气泡色、壁纸）和鸿蒙 2×2 桌面卡片；这些 APP 功能只做了构建/静态核对，**未连真机验收**。
- **插件数据目录 `D:\dsh-home\dsh-orb`**：`electron-runtime/`（helper 的 Electron）、`voice/`（模型与 `capture.json` 抓音回退标记）、`helper-data/`、`floating-session.json`（球当前会话指针）与 `floating-session.json.bak-*`、`orb-proactive-state.json`。
- **附件库双桶**：`D:\dsh-home\attachments\v1\objects\`（图片 `saveImage`）与 `file-objects\`（文件 `saveFile`）。`readAttachment` / `send_to_phone` 取附件时两个桶都要考虑（历史上只查 `objects/` 导致发出去的文件全 404）。
- **肥鱼 TTS（可选自建后端）**：服务目录 `D:\feiyu_voice\astrbot_plugin_feiyu_voice-main\server`，XPU 采样修复在 `feiyu_runtime/xpu_sampling.py`（XPU RNG 不播种会导致抽越界 token → 静音，必须把 top-p 采样放 CPU）。CPU 回退约 23× 实时很慢。日常默认后端以 `orb-voice.json` 为准（当前实测 `ttsBackend=qwen`）。
- **手机中继**：新路径为上述 VPS `alan-bridge` + PC 主动 WSS `/pc-link`（dsh.168）；旧计划任务 `AlanMobileLocal` 带每 5 分钟重复触发（防 0xC000013A 静默退出后不自启）与 `17381` SSH 反向隧道仍保留作局域网/旧路径兼容，旧路径说明见 `docs/10-project-map.md` / `docs/12-mobile.md`。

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
- **最近实测基线（2026-12-23 14:20–14:28 dsh.170 打包收口时实测；仅下列命令在本轮重跑）**：本仓基于 0.2.0 源码迁到 0.3.x 内核，本轮没有跑全仓 `pnpm test`，不要把定向全绿写成「全仓全绿」：
  - `CI=true pnpm typecheck` exit 0（computer-use/host/helper/client-settings/voice 五个 tsconfig）；`CI=true pnpm build` exit 0（bundle version 手动 bump 为 .170 后再跑 build + `pnpm --filter dsh-orb run pack` 均 exit 0）。
  - 本次 host 定向 16 文件（`orb-noise-filter`、`orb-companion-ux`、`co-watch-controller`、`co-watch-runtime`、`tool-co-watch`、`runtime`、`runtime-mobile`、`routes`、`relay-bridge`、`relay-client`、`ball-style`、`voice-liveness`、`memory-lint`、`co-watch`、`voice`、`diary-append`，`--experimental-transform-types --disable-warning=ExperimentalWarning --test --test-isolation=none --test-force-exit`）：**tests 194 / pass 194 / fail 0 / cancelled 0 / skipped 0 / todo 0**；含新增 noise-filter/companion-ux/co-watch-controller/co-watch-runtime 与更新后的 3 处旧断言。
  - **voice 全包 27 文件**（同上 node 参数，展开 `packages/voice/tests/*.test.ts`）：**tests 144 / pass 138 / fail 0 / skipped 6 / todo 0**（6 个为既有条件跳过）。
  - **helper 全包 14 文件**（同上 node 参数，展开 `packages/helper/tests/*.test.ts`）：**tests 167 / pass 167 / fail 0 / skipped 0 / todo 0**（原基线 156 + 新增 `watch-remark.test.ts` 11 项）；`node --check` 跑 `preload.cjs`、`assets/shell.js`、`assets/watch-remark-core.js`、`assets/watch-remark.js`、`assets/watch-remark-preload.cjs` 全 exit 0；`npx tsc --noEmit -p packages/helper/tsconfig.json` exit 0。
  - `node --test packages/client-settings/tests/section.test.mjs`：**tests 28 / pass 28 / fail 0**；`node --test packages/bundle/tests/*.test.mjs` 全量：**tests 29 / pass 29 / fail 0**。
  - **computer-use 全包 `npx vitest run`**：**37 files / 407 tests：407 passed / 0 failed**（Duration 约 14s）。`tests/uia-real.spec.ts` **5/5 通过**（含真实密码桌面 screen_watch 返回「密码输入框」且 saves=0）；`tests/loader-composition.spec.ts` **3/3 通过**（夹具补 session-data-persisted/native registry 服务链、期望列表补 ui_act/ui_tree、execute 改 0.3 批调用形状）；新增 `orb-tool-guard.spec.ts` 2 项、`screen-watch-deadline.spec.ts` 新增超时后补查密码单测（共 6 项）、`tool-allowlist.spec.ts` 7 项全过。全包首轮曾因并行负载下 UIA 慢响应耗尽 3s 补查预算导致 uia-real 再现超时，提高到 10s 后全包重跑 407/407。
  - 历史：dsh.168 时 host 14 文件 178 pass、voice 138 pass/6 skip、helper 156 pass、computer-use 396 pass/1 fail；dsh.167 的 voice 144/138 pass/6 skip、host 7 文件 135 pass 仅存档。
  - 正确做法：跑改动模块的**定向测试 + 相关包测试**，如有失败与改动前基线对比，并在交付说明里如实写通过/失败数字。本轮 typecheck/build、host 定向 16、voice 全、helper 全、client-settings、bundle 全、computer-use 全包均通过；仍未跑全仓其它未列出的 host 文件与真机，不要把本报告写成全仓 `pnpm test` 全绿或真机验收。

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

## 7. 下一步（等用户验收与保留事项）

按交接时的证据整理，优先级由用户在下一句话里指定：

1. **用户自行重启 DSH 后验收 dsh.170（同一次重启也会加载 dsh.168 云常驻桥、dsh.169 提速/陪伴与 dsh.170 修复及新 ui-cua 配置；当前宿主内存仍是 .167）**：
   - **dsh.170 CUA 与密码看屏（必验）**：重启后日志应见 `dsh-orb: version 0.2.0-dsh.170`；确认 `ui-cua` 按 `agentPreset:false` 生效，球请求工具列表不再出现 `cua_run_code` 也不再出现 `cua`（allowlist 不含、guard 兜底），前台 `act_batch`/`click` 正常；主窗口等非球会话的桌面工具应变为原生 JSON `cua` 工具（不再是 `cua_run_code` 程序工具），验证仍可完成点击/输入/截图等桌面操作；如新形态有问题可还原 `cordis.patch.yml.bak-dsh170-20261223140608` 并重启回退。真实密码框桌面调 `screen_watch` 应返回含「密码输入框」的拒绝且不产生图片附件，即使超时也不保存。`dsh.169` 提速与 `act_batch` 命中率/速度、`cua_run_code` 旧风险仍需在重启后一并实机观察。球 overlay 设置应为 `opencode-go/deepseek-v4.1-flash` / 思考 `low`（`.169` 已备份改好）。
   - **dsh.169 陪看/陪玩（必验）**：对阿岚说“陪我看视频/陪我玩/看我玩/一起打游戏”应触发 `co_watch({action:"start"})` 并进入持续观察，默认不动鼠标；明确“帮我打/替我打/代肝”才代打且阶段/每 5~8 步用普通文本现场解说，进度解说在长回合中不被折叠隐藏并照常播报；说“停/别看了”应停止。主回合运行中（如长代打）陪看仍继续、有精彩画面时 TTS 出声且球边出现圆角字幕泡约 8.5s、悬停暂停、点击不聚焦开面板；观察器会话应选择 overlay 模型 low 思考、`CoWatchStatus.invalid` 有计数、无效输出有限流日志。用户插话暂停后空闲约 2.5s 应自动恢复而非永久 paused。
   - **dsh.169 球会话降噪（运行时待日志确认）**：重启后在球主会话/陪看观察器会话的请求与日志中确认 `progress-updates-nudge`、`runtime-meter`、`deepseek-v41-flash-anchor`、`deepseek-v41-flash-runaway`、`repeat-tool-reminder`、`kimi-repeat-breaker` 等 `source.kind` 注入不再进入（主窗口与 code_agent 会话不受影响，代码与单测已验证 pre-step 过滤）。同时确认新的球会话请求里用户原话在最前、记忆快照在后（锚点 GOAL 不再抓到旧任务），长回合中带工具调用的中间 assistant 解说常驻可见。
   - **dsh.170 未真机边界**：未重启，运行中宿主仍是 .167，故球真实请求工具列表无 cua_run_code/cua、主窗口原生 cua JSON 可用、ui-cua 配置重载生效均待用户重启后实测；独立透明字幕浮层真实 Windows hover/click 命中（`setIgnoreMouseEvents(true,{forward:true})` 转发 mousemove）仍待真机；球面板展开时球边字幕泡不显示（只在折叠态显示）；APP 1.1.0 未重打未真机。`.169` 的 `uia-real` 超时与 `loader-composition` 夹具失败已在 `.170` 修复并有全包 407/407 证据。
   - **云常驻桥（dsh.168 必验）**：重启后公网 `/health` 应显示 `pcOnline:true`，PC 不靠 SSH 隧道主动外连 `/pc-link`；APP 默认候选云端 `wss://124.220.25.171/ws`，只对 IP 带 CA；电脑离线时服务器仍秒回历史 `hello(pcOnline:false,bridge:true)` 与缓存头像，APP 说法清楚区分「已连服务器·电脑离线」，普通文字留言排队并在 `bridge-status` 上线后自动 flush，离线 interject 不丢草稿。电脑设置页「悬浮球外观」卡片和 APP 外观入口改 palette/透明度/字号后电脑球实时生效并持久化 `orb-ball-style.json`（透明度 0.75–1、字号 0.9–1.2）；服务器 `/avatar` 预置或 `POST /avatar` 自定义（含 JPEG）应同步顶栏/助手气泡/桌面球。
   - **真机待验项（未连真机，不能写成已验收）**：手机离线留言与上线自动发送、CoreSpeechKit 语音权限弹窗/本地离线模型/识别与直发/切后台取消、相册自定义 JPEG 头像同步与电脑球显示、2×2 桌面卡片添加/点击/刷新；另聊天外观「跟随系统」当前安全回退浅色，「语音直发」默认关闭。以上需安装 APP 1.1.0 后在 Mate 60 真机实测。
   - **语音久用自愈（dsh.167 必验，dsh.168 仍保留）**：长时间连续对话/播报/收音，不再需要为了“语音失效”重启整个 DSH。模拟或自然遇到卡死后，确认能否在数十秒内自愈恢复：麦克风 closed→强制 listen（每 5s，最多 3 次）→自动重启语音子进程（约 15–20s 内），之后仍持续失败则每 45s 冷却后重试；状态锁残留应在 15s（stopping）或 3s（agentBusy 对账）内解除；播放卡死的硬超时按句长 45s–180s 释放队列/bodyBusy（长句可达 180s，不是数十秒）。观察 `dsh-orb:` 新增看门狗 warn 日志：`dsh-orb: playback stuck id=…`、`dsh-orb: microphone closed while listening is wanted; re-requesting listen (attempt N/3)`、`dsh-orb: microphone still closed after 3 listen requests; restarting the voice helper`、`dsh-orb: clearing stale stopping latch after …`、`dsh-orb: voice agentBusy reconciled …`，并确认 warn 不含说话正文。
   - **前台秘书与后台委派**：让它派一个带显式 `cwd` 的 `code_agent` 做调研/构建，前台仍能随叫随应；同一调用方多个后台任务可并行，停止一个不影响其它；完成通知回来先核验产物再简报，不念 session id；确认 worker 用的是 `background` 轨的 `deepseek-account/deepseek-flash`。
   - **球上麦克风开关**：`#voice-toggle` 在各停靠方向图标不裁切，点击只切收音（TTS 仍播），右键「麦克风收音」与设置页一致；手机回合期间 PC 麦不再录进外放声；真机评估 `vadThreshold`/`minSpeechMs`/`minSpeechRms` 对噪声与常用短指令/短情绪/唤醒前缀/停止词的效果。
   - **悬浮窗输入**：拖拽、粘贴截图、本地路径/`file://`、`📎` 文件选择器与纯附件发送；单文件 24MiB/9 个/总量 32MiB 门禁；失败后草稿与缩略图恢复。
   - **手机同步**：手机回合内容实时出现在悬浮窗但不自动展开/抢焦点，重连回放含手机消息，手机端每事件只收一份；APP `interject`、`accepted`/`error` 回执与离线 outbox。
   - **上下文**：长任务跑到约 **786,432 tokens**（1M 窗口、256K 预留）时日志出现 `compaction/start → summary → end`；单条工具输出超过 64K 码点才裁中段。
2. **APP 1.1.0 真机功能项验收（2026-12-24 已覆盖装机并拉起，待用户逐项试用）**：HAP 位于 `apps/alan-mobile/entry/build/default/outputs/default/entry-default-signed.hap`（别名 `alan-mobile-1.1.0-signed.hap`，SHA-256 `9d152d6be86007d1d70e669fa86b09cb05179a00cfcb2d647c548ae7fee38c10`、1,022,838 字节）。已用 `hdc install -r` 在 Mate 真机上保留数据从 1.0.12 升级成功并启动验证通过，**不用再重复安装**；接下来待用户体验：冷启动历史与缓存头像、默认云 IP 与 CA、pcOnline 三态/离线 outbox 自动 flush（电脑重启加载 dsh.168+ 后云桥常驻生效）、CoreSpeechKit 语音输入权限与离线模型/草稿/直发、相册头像上传同步桌面、聊天深浅色/气泡/壁纸、2×2 桌面卡片添加/点击/刷新、电脑球样式入口。
3. **保留小遗留（dsh.167 后复核）**：§2.3 的 halt 复位 `turnRunning` 已在 dsh.167 补齐；仍未做：`.gitattributes`（单独提交）、工具卡复制按钮。
4. **Watchdog 边界**：dsh.166 已恢复 `code_agent`/`code_agent_status`/`code_agent_stop` 到球 preset 与白名单（26 项），但 §8 的自动 Watchdog 仍未建设；若要基于恢复后的 worker 做，先按 §8 的证据门槛和用户指示再动手。另 `code-agent-unattended.ts` 对 worker 审批的自动 `allowed-once` 未改成按命令风险白名单拦截，是后台委派残余安全风险。
5. **项目地图 §4 待办表里的按触发条件项与用户新需求**：如 DSH 将来把路由默认改成 `auth:'required'` 时放行 helper 令牌（判据在 `docs/11-upstream-triage.md` §4.2）、pixel 坐标模式对比实验等。用户新提功能以当场指令为准；改动代码后按 §3 递增 `0.2.0-dsh.N`（当前 `.170`）打包、装进 profile、推 `fork`，并同步更新 `docs/10-project-map.md` 与本文件（若交接状态变化）。当前 dsh.170 已提交并推 `fork`，profile 已装 `0.2.0-dsh.170`；DSH Host 仍需用户自行重启一次，一并加载 dsh.168 云桥、dsh.169 提速/陪伴与 dsh.170 修复及新 `ui-cua` 配置。

---

## 8. 新会话开场白（用户可直接复制到新对话）

```text
我们要继续开发自建分支的 DSH 悬浮球插件。仓库在 D:\dsh\dsh-orb-cordis。
请先读这三份文件再动手：
1. D:\dsh\AGENTS.md（铁律：只推 fork，不推 origin/不提上游 PR；出包必须递增版本并装进 profile；不自动重启 DSH）
2. D:\dsh\dsh-orb-cordis\docs\16-handoff.md（上一次会话交接文档：当前状态、代码地图、踩坑清单）
3. D:\dsh\dsh-orb-cordis\docs\10-project-map.md（项目地图，按需查历史细节）

当前分支是 feat/kernel-0.3-migration，profile 已装 0.2.0-dsh.170（含备份的 ui-cua `agentPreset:false`），但运行中的 DSH Host 尚未重启、仍跑内存里的 .167（未加载 dsh.168/dsh.169/dsh.170；用户重启一次即可同时加载并在重启后验证球工具列表不再有 cua_run_code/cua）。接下来我要开发的功能是：
【在这里写你要做的功能】
```
