# 交接文档：dsh-orb 自维护分支（2026-12-23 04:24 更新）

> **写给下一个新会话**：接手本插件开发前，先读三份：
> 1. `D:\dsh\AGENTS.md`（工作区四条铁律，工作区内会话会自动加载）
> 2. 本文件 `docs/16-handoff.md`（交接时点状态、代码地图、踩坑与下一步候选）
> 3. `docs/10-project-map.md`（完整项目地图与历史批次档案）
>
> 本文件中的版本号、进程启动时间、tgz 大小/哈希、测试数字和文件路径均在 **2026-12-23 04:22–04:24（dsh.167 发布收口时）**实测核对过；提交 SHA 以 `git log -1` / `git ls-remote fork` 为准。若之后有新会话继续改过代码，以 `git status` / `git log` / profile `package.json` 实时结果为准。

---

## 1. 60 秒现状速览

| 项 | 当前实测值 |
| --- | --- |
| 本地仓库 | `D:\dsh\dsh-orb-cordis` |
| 当前开发分支 | `feat/kernel-0.3-migration`（唯一活跃开发分支） |
| 交接时代码基线 | 本批 dsh.167 提交（父 `cdcd3d2`，提交信息 `fix(voice): 修复久用失声需重启 DSH 的播放与抓音自锁（dsh.167）`），叠加在 dsh.166 综合批次提交 `cdcd3d2` 之上；以 `git log -1` 为准。接手时工作树应干净，HEAD 应与 `fork/feat/kernel-0.3-migration` 一致 |
| profile 已装版本 | **`0.2.0-dsh.167`**：profile `package.json` 指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.167.tgz`；`node_modules/dsh-orb/package.json` 的 `version` 实测为 `0.2.0-dsh.167`。tgz mtime `2026-12-23 04:20:52`、大小 `60,030,475` 字节、SHA-256 `FA245A18307ADED1C714C37DB2F7FD2B4E59FC106E3F8FE352AE449735F4008E`；bundle `version` 已是 dsh.167。2026-12-23 04:23:00–04:23:09 连续删装；改动前备份 `package.json.bak-dsh167-20261223042252`。安装版 `dist/voice/child.js` 与 `dist/host/index.js` SHA-256 分别与解包核验件一致（`989C78FC…`/`143909B5…`） |
| 当前运行实例版本 | **尚未重启，仍跑内存中的旧版（dsh.165），未加载 dsh.166/dsh.167**：2026-12-23 04:23:44 只读 CIM 实测 Host 主进程 `DSH NEXT.exe`（命令行含 `host.js`，PID 27016）启动于 `2026-12-22 14:23:36`；语音子进程 PID 3304（命令行含 `dsh-orb`/`child.js`，Electron-as-node 显示为 `DSH NEXT.exe`）启动于 `2026-12-22 14:23:48`；原生抓音 helper PID 45808 启动于 `2026-12-22 23:15:50`；Electron helper `electron.exe` PID 37140 启动于 `2026-12-22 14:23:48`。全部早于本次装机 04:23:00–04:23:09，本任务未重启任何 DSH 进程。**profile 已安装 0.2.0-dsh.167，但运行中 DSH 未重启；用户重启一次即可同时加载 dsh.166 八大改动与 dsh.167 语音自愈修复** |
| 桌面壳版本 | `DSH NEXT.exe` 版本 `2.0.29-next`（装在 `D:\新建文件夹\DSH NEXT\`）；bundle `engines.dsh` 声明 `>=0.3.0-rc.1 <0.4.0-0`（内部内核包此前记录为 0.3.0-rc.x） |
| 远端分支数 | `fork` 5 条（`feat/kernel-0.3-migration` 在本次 dsh.167 推送后指向本批 HEAD，`git ls-remote fork` 与本地 HEAD 一致）、`private` 3 条（均未动）；`origin` 未推 |
| 本地分支数 | 4 条 |
| 鸿蒙 APP 签名包 | `apps/alan-mobile/entry/build/default/outputs/default/entry-default-signed.hap`（别名 `alan-mobile-1.0.13-signed.hap` 同 SHA-256）；717,530 字节，SHA-256 `72f558f1fdb148ca0aa852ce64273bfc83aa55294e34d59926144dfee277390b`，mtime `2026-12-23 03:00:48` 晚于最新 `.ets` `02:51:32`；`hdc list targets` 为 `[Empty]`，**尚未装到手机、未做真机验收**；本次 dsh.167 未改 APP 源码，只读核对 HAP mtime `03:00:48` 仍晚于最新 `.ets`（`Index.ets` `02:51:32`），HAP 无需变更 |

**一句话提醒新会话**：
- **profile 已安装 `0.2.0-dsh.167`，但当前运行中的 DSH 尚未重启、仍跑内存里的旧版 dsh.165（未加载 dsh.166/dsh.167）；需用户自行重启 DSH 一次，即可同时加载 dsh.166 八大改动和 dsh.167 语音自愈修复。**不要写成已加载 dsh.167，也不要替用户重启。
- dsh.167 是语音久用失效专项修复（播放回执必达+宿主播放看门狗、抓音/收音无需重启 DSH 自愈、stopping/muted/agentBusy 状态锁对账、halt 复位 turnRunning）；同一重启还会加载 dsh.166 综合批次（手机同步/打断插入、麦克风开关与抗噪、输入框附件、恢复 `code_agent` 后台委派、1M 上下文阈值、记忆治理、APP 1.0.13）。用户重启后的验收要点见 §7，细节与证据见项目地图 dsh.167 / dsh.166 条目。
- 真人/长时生产验收（含本次语音久用自愈）与 APP 真机验收都还没补齐；本轮证据是 typecheck/build/定向测试/打包安装与静态核验，**不是全仓 `pnpm test` 全绿**，详见 §6。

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
| `feat/kernel-0.3-migration` | 本地 + `fork` | dsh.166 综合批次提交为 `cdcd3d2`；其上叠加本批 dsh.167 发布提交并已推 `fork`，以 `git log -1` / `git ls-remote fork refs/heads/feat/kernel-0.3-migration` 为准。包含此前 `local/orb-build` 的全部历史提交 |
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
#    例如当前 0.2.0-dsh.167 -> 0.2.0-dsh.168（dsh.167 已打包安装；重打前确认同名新版本 tgz 未安装/未发布）
#    重要：packages/bundle/scripts/pack.mjs 不会自动递增版本号！默认读 package.json version（也支持 --version x.y.z 覆盖）。
#    不递增版本 = 同名 tgz 被 pnpm 缓存/复用，用户看到旧代码（踩过多次）。

# 1. 构建 + 打包（产出自包含 tgz，自带运行时 node_modules，装进 profile 不拉 registry）
Set-Location D:\dsh\dsh-orb-cordis
$env:CI = 'true'
pnpm build; if ($LASTEXITCODE -ne 0) { exit 1 }
pnpm --filter dsh-orb run pack; if ($LASTEXITCODE -ne 0) { exit 1 }
# 产物：D:\dsh\dsh-orb-cordis\dsh-orb-0.2.0-dsh.167.tgz

# 2. 修改 D:\dsh-home\profiles\desktop\package.json：
#    "dependencies": { "dsh-orb": "file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.167.tgz" }（正斜杠）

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
- profile `package.json` 改动前可留备份（如 `package.json.bak-dsh167-<日期>`），但不要提交进 orb 仓库。dsh.167 的实际备份是 `package.json.bak-dsh167-20261223042252`（dsh.166 原备份 `package.json.bak-dsh166-20261223033808` 仍在）。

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
| 球工具白名单 | `packages/computer-use/src/tool-allowlist.ts` | `ORB_INHERITED_TOOL_ALLOWLIST` 当前 **26 项**（含 `co_watch` 与恢复的 `code_agent`/`code_agent_status`/`code_agent_stop`）；`CO_WATCH_TOOL_ALLOWLIST` 仍仅 `screen_watch`。`restrictBallAgentTools` 仍只按 agent scope 调 `tools.getAll(agent)`（见 §6 坑） |
| 宿主核心 | `packages/host/src/orb.ts` | `OrbRuntime`：会话绑定、`submitPrompt` / `interject` / `stopTurn` / `finishTurn` / `halt`、记忆快照、co-watch、语音回调、手机/附件广播。手机来源 user/assistant 块（含流式）与 `block-drop`/`turn`/`status` 实时推 helper socket，重连 `accept()` 回放含手机消息（helper 用 `forHelper()` 带附件视图）；手机回合不发会触发展开的 `voice-hold`/`question`/`agents`；`turnSource` 由 `beginTurn` 按回合捕获，手机回合 `voice.setSilent(true)`（PC 静音仍镜像手机）；`mobileQuiet()` 抑制 PC 麦克风。`halt()` 末尾 `publishScreenOwner(undefined)`；**dsh.167**：`VoiceController` 注入 `isTurnRunning: () => this.turnRunning`，`halt()` 在 `stopWatch()` 后复位 `turnRunning=false`，`voice.close()` 清语音 `agentBusy/stopping/muted`（保留 dsh.166 helper/turnSource/prompt-ack/attachments/compaction 逻辑） |
| 手机宿主网关 | `packages/host/src/mobile.ts` | 协议 **3**。`prompt` 与 `{type:'interject', text, clientId?, attachments?}`（附件是 `/upload` id）底层都是取消旧轮+等 `turn/end` 再以 mobile 来源开新轮；带 `clientId` 成功回 `accepted(clientId)`，失败回 `error(clientId,message)` 并配 `block-drop`/`status`，不误发 accepted。`MOBILE_MAX_MESSAGE_BYTES` **64 KiB**；WS 接受即发 `hello`，1000ms TTL/版本快照缓存，同 socket 500ms 重复 `sync` 合并；`ping` 即回 `{type:'pong', at}`，`/health` 仍即时 `{ok:true, protocol:3}` |
| 语音宿主控制 | `packages/host/src/voice.ts`、`packages/voice/src/noise.ts` | `VoiceController`：`onUtterance`、`speechBodyBusy`、epoch 取消、停止词 `stop-intent`、200ms 附和语义窗、TTS 队列。新增 `micEnabled()`/`setMicEnabled()`（默认 true），持久化经 `persistMicEnabled` → `store.setVoice` 写回 `orb-voice.json`，只切收音不关 TTS；关麦后 `listenMode()` 稳定 `'off'`、迟到 `speechId` 经 `discardedSpeechIds` 丢弃；`mobileQuiet()` 在手机回合抑制 PC 麦克风聆听；`onUtterance` 对空/标点/filler/过短低 RMS 碎片二次过滤，保护短指令/短情绪/停止退下插话。**dsh.167 语音自愈看门狗**：播放卡死硬超时 `playbackDeadlineMs(textLength)=min(180000, max(45000, 25000+700×len))`（短句下限 45s，如 60 字 67s，上限 180s），`poll()` 发现 `queue.playing` 超时即 warn `dsh-orb: playback stuck id=…`（不含正文）+ 发 `stop-speak` 清卡住的 playing、释放 `bodyBusy` 并推进下一句，迟到旧 id 的 `playback end` 不会重复消费；收音自愈：`live && micEnabled && deviceWanted && !micOpen` 持续 `MIC_REOPEN_AFTER_MS=5000ms` → warn `dsh-orb: microphone closed while listening is wanted…` 并强制 `pushListen(true)`（带 device=true），每 5s 一次最多 `MIC_HEAL_ATTEMPTS=3` 次，仍 closed 则 `recoverWedgedChild('mic-not-opening')` 重建语音子进程生命周期（保留 pinned/持久化 voice/tts/micEnabled、questionOpen/silent/seen，清掉旧播放队列/定时器/锁，重新 configure+强制 listen；`SELF_HEAL_COOLDOWN_MS=45000` 内只慢强制 listen、不反复 fork；micEnabled=false 永不触发）；`STOPPING_TIMEOUT_MS=15000` 到期清 stopping、未在真实回合则清 muted 并 `pushListen(false)` 恢复聆听（warn `dsh-orb: clearing stale stopping latch after …`）；`AGENT_BUSY_GRACE_MS=3000` 与宿主真实 `isTurnRunning` 对账，持续不匹配超 3s 对齐并在真实空闲时清 stopping/muted（warn `dsh-orb: voice agentBusy reconciled …`）；`haltSpeech()` 在无运行回合时清 muted/stopping，`beginTurn/clearSession/close/fresh/setMicEnabled/applySettings` 正确复位或先 `expireStopping()` |
| 持续陪看 | `packages/host/src/co-watch.ts`、`tool-co-watch.ts` | `CoWatchController`（宿主时钟、单飞、epoch、预算：2h / 240 次 / 每会话 8 次换新 / 30 旁白 / 15s 冷却）与 `co_watch` 工具注册（在 `index.ts` 的 `ctx.effect` 中注册/卸载）。`co-watch` 会话创建后 `resolveAgent` 再 fail-closed 限工具 |
| 电脑操作 / UIA / 看屏 | `packages/computer-use/src/plugin.ts`、`uia.ts`、`uia-script.ts`、`uia-tools.ts`、`windows.ts`、`observe.ts` | `applyComputerUse` 是入口；自建 UIA 助手跑在独立 PowerShell 5.1 子进程（内存编译 C#，不往宿主塞原生模块）；`windows.ts` 的按键/点击释放统一走 `try/finally` 与 `withHeldKeys`；`screen_watch` 带取消与密码区遮罩 fail-closed |
| 语音子进程与模型清单 | `packages/voice/src/child.ts`、`settings.ts`、`noise.ts`、`manifest.ts` | KWS/ASR/TTS 子进程入口；`vadThreshold` 默认 **0.6**（0.3–0.95，传 sherpa `sileroVad.threshold`）、`minSpeechMs` 默认 **500**、`minSpeechRms` 默认 **0.008**。`mic-mute` 在 `ring`/KWS/VAD/meter 前丢帧、复位 VAD/KWS、清 pending、中止在途云 ASR；`finishDecode` 再次过滤。`isProtectedShortUtterance`（显式短指令表+动作动词前缀 2~6 字+短情绪）与停止/退下/插话关键词豁免时长/RMS；`fromWake` 剥唤醒前缀后跳过声学门槛但仍查 filler（`阿岚啊` 仍拒）；`isSubstantiveInstruction` 拦纯语气。**边界**：`minSpeechMs` 是 ASR 后最终闸，极短非保护噪声段仍可能上传一次云 ASR 但不成为回合/插话/日记，真机声学效果待用户实测。`manifest.ts` 钉 Hub commit 与 sha256 白名单；**dsh.167**：`PlaybackReceipts`（最近 128 id，`PLAYBACK_RECEIPTS_LIMIT=128`）让 `Engine.endPlayback(id, stopped)` 对每个受理/开始的播放 id 恰好发一次 `playback end`——覆盖自然播完、打断/新句顶替、token 已变、`setImmediate` 排空窗口、播放器异常/无输出设备；`stopSpeak()` 同步 finalize armed/player 状态，token 不再吞终态回执（只抑制迟到音频/start）；Qwen/local/custom 共用 armed `finish(stopped)` 与去重账本，local ttsWait 取消即删。抓音自愈：`micGen` 代次守卫 + `capture===source` 忽略旧 capture 迟到 `onPcm/onReady/onFailure`；`stallRestarts>=3` 不再永久 `stopMic`/停 micWatch，而是 `mic open:false` 去重一次并保持 `micWanted` 驱动的 `MIC_SLOW_RETRY_MS=15000` 退避慢重试，恢复供流清 `stallRestarts/captureFailures`；拒权 `MIC_DENIED_RETRY_MS=30000` 重探；`switchMic` 等旧 `NativeCapture` 退出至多 `MIC_LAUNCH_EXIT_WAIT_MS=800` 再拉新，`launchPending` 去重；`checkMic` 用 `peak < MIC_SILENT_PEAK`（0.002）而非 `===0`，0.0003 也判静音，cpal 静音/失败不再被 `forceNative` 阻断切回 native，按退避 `scheduleRelaunch`/`retireCapture`/`handleCpalSilence` 持续重试 |
| 原生抓音与设备回退 | `packages/voice/src/capture.ts` | `NativeCapture` 封装 Windows native helper：**dsh.167** `close()` 先置退出清理（`stdin.end` 有守卫），若 helper 未在 `CLOSE_KILL_MS=500ms` 内退出则由 unref 的 kill 定时器强制结束，exit/close 只回调一次 `onExit` 并清 ready/kill 定时器与 readline（`exited` 字段防重入）；配合 child `switchMic` 等旧进程退出（上限 800ms）后才拉新，避免新旧 helper 同时抢麦克风导致回退到哑 cpal 的连锁失败 |
| Electron 悬浮球窗口 | `packages/helper/src/main.ts`、`geometry.ts`、`preload.cjs`、`assets/shell.js`、`assets/attachments.js`、`floating.html`、`floating.css` | `main.ts` 管窗口/IPC/锚点（`did-finish-load` 清 `lastPinned=false` 并报宿主）；`geometry.ts` 有 `previewExpand`/`expandedOverlayBounds`；`shell.js`、`attachments.js` 是**纯 JS 资源、不被 tsc 检查**（见 §6）。`attachments.js` 被 `shell.js` 顶部 ES module 静态 import，`floating.html` 只加载 `type="module"` 的 `shell.js`，CSP 允许 self 且 `img-src` 含 `blob:`；附件预览条/拖拽/粘贴/本地路径/IPC `showOpenDialog`，纯附件可发送，单文件 24MiB/≤9 个/总量 32MiB 三层门禁与宿主一致；`createHelperLineFramer` O(n) 分帧，超帧丢弃到换行只报一次 status 不断 socket。`prompt` 带 `clientId`，宿主回 `prompt-ack {clientId, ok, message?}`，失败 `shell.js` 合并原文与新输入、恢复缩略图并聚焦；旧无 clientId 路径不发 ack。`setRunning()` 不再自动 `showWorkPanel()`（仅本地面板发送/语音 prompt 展示）；球 `#voice-toggle` 28×28（收起 96×96 窗内 `[66,94)`，四方向镜像距边 ≥2px），点击发 `set-mic` 切收音并显 `mic-state`（docked 6px 边条仍隐藏），右键「麦克风收音」勾选、语音总项改名「语音总开关（唤醒 / 输入 / 播报）」 |
| 设置页 | `packages/client-settings/src/index.ts`、`packages/client-settings/client.js` | 设置读写路由与前端逻辑；`POST /.dsh-orb/voice` 合并保留 `micEnabled`；模型 pin 只在 select `onChange` 发 POST，已加同值 no-op 守卫；前端测试在 `packages/client-settings/tests/section.test.mjs`（25 过） |
| 记忆 / 人设 / 主动性 | `packages/host/src/chat-mode.ts`、`proactive.ts`、`share.ts`、`tics.ts`、`memory-lint.ts`、`orb.ts` | 球工作区 `D:\dsh-home\dsh_orb`。预算：`MEMORY_INJECT_MAX` **9000**、`MEMORY_TOPIC_BUDGET` **3600**（`TOPIC_MAX_LINES` **80**）、`state.md` **1400**、`short.md` **1800**（未决 ≤900、最近节选 ≤1100）、`people.md` **900**；`recentDigest` 标签 `他：`/`阿岚：`（`chat-mode` 兼容旧标签），`short.md` 本地时间，注入过滤无日期开发备注、保留小节语境；`compaction/end`（含手动 `/compact`）清 `lastMemoryInjected`。`AGENTS.md` 的旧记忆标记块由 `syncMemory()`/`syncChatMode()` 只摘旧记忆、保留 `dsh-orb-chat` 人设块，实时记忆统一走 `memoryPrefix`（首轮/变化/每 8 轮/压缩后全文，中间轮指针） |
| 鸿蒙 APP | `apps/alan-mobile/AppScope/app.json5`、`entry/src/main/ets/mobile/ChatCacheStore.ets`、`OrbClient.ets`、`Attachments.ets`、`Diagnose.ets`、`VoicePlayer.ets`、`pages/Index.ets` | 版本 1.0.13/1000113，协议 3。`ChatCacheStore` 按 sessionId 缓存最近 200 条到 `context.filesDir` JSON（循环 `writeSync` 写满字节、`finally closeSync`，`tmp`→rename 失败走 `.bak` 备份替换+失败回滚+bak 兜底）；草稿（≤20,000 字）/outbox（≤50 条）/`lastGoodEndpoint` 存 preferences，不缓存图片/音频字节（图片靠 `Attachments` 本地磁盘缓存离线命中）。`OrbClient` 单实例多候选：lastGood（仅主/备配置内）→主→备，首选立即连、700ms 错峰并发第二候选，单次超时 3500ms，落选/迟到回调按独立 socket+attemptId 隔离关闭；退避 0.5/1/2/4 最高 5s；`reconnectNow(force=false)` 健康时 no-op；20s ping、50s 无消息判死重连、`sync()` 节流 2s、回前台立即重连；`activeEndpoint()` 同步给 Uploader/Attachments/VoicePlayer（地址未变不清缓存）。`Index.ets` 启动先恢复缓存/草稿/outbox 再 `connect()`，300ms 防抖落盘、切后台/退出 flush、`hello` 按 key 合并不清屏、session 变化切缓存；IP/Token 移入设置弹层+状态 pill；运行中「打断插入」/「停止」；乐观气泡 + `accepted(clientId)`/`error(clientId)`/`block-drop` 幂等，outbox queued 不参与快照匹配、sending 只匹配基线之后新 server user block，普通文本离线入 outbox FIFO、离线 interject 不排队留输入框；长按复制、上翻不强拉底+回到底部、`status` 顶部短提示节流、`notice` 不进手机记录 |

---

## 5. 周边依赖与 profile 配置（改代码前要知道的外部耦合）

- **profile `D:\dsh-home\profiles\desktop`**：
  - `package.json` 的 `dsh-orb` 当前指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.167.tgz`，已装版本 `0.2.0-dsh.167`；本次改依赖前的备份实测为 `package.json.bak-dsh167-20261223042252`（dsh.166 原备份 `package.json.bak-dsh166-20261223033808` 保留）。
  - `package.json` 里 `dsh-context` 指向 `file:D:/dsh/dsh-context/dsh-context-0.95.3.tgz`。旁边仓库 `D:\dsh\dsh-context` 是本地修过的 context 插件（fold worker 的 begin/chunk/done 全改 JSON 传输修 `DataCloneError`，文档记录提交 `3ab5322`）。若动上下文折叠或会话统计，要知道这一层是本地 fork，不是官方原版。
  - profile 的 `cordis.patch.yml`（在 profile 目录）中：官方 `computer-use` 与 `computer-use-cua-driver-native` 已禁用，全局 `cua_run_code` 已移除（`preset-cua-test` 自有 provider/native 保留）；球只用自己的原生 UIA / 截图工具 + `co_watch`。改工具链时若发现工具「没注册」或「少了」，先看 profile 这份 patch 与球白名单两处。
  - 模型：profile `agent-default-model` 当前实测为 `kimi-code/k3.2-flash`（本轮未动）。球 `orb-agent-models.json` 的 `overlay` 与 `background` 两轨现均为 `{"provider":"deepseek-account","model":"deepseek-flash"}`（已从故障的 `opencode-go` 改掉；原件在备份目录）。不要再把 `opencode-go` 写回球的模型 pin（曾 `NGHTTP2_ENHANCE_YOUR_CALM`/`ECONNREFUSED 127.0.0.1:7890`）；请求失败时当前代码无自动换 provider 回退，`catalog.ts` 的 1.5s 超时降级只用于模型目录读取。
  - 压缩：profile 根级 `compaction-basic` 与球 preset 均已对齐 `thresholdRatio: 0.75, retainRatio: 0.12, headroomTokens: 0, maxTokens: 65536`，两处 `modelPolicies` 对 `deepseek-account/deepseek-flash` 均 0.75；pruner `thresholdChars: 65536`（`headChars: 49152, tailChars: 8192`，仅单条工具输出码点超 64K 才裁中段）。安装版 `dsh-compaction-basic` 0.3.0-rc.3 公式 `thresholdTokens = floor(min(W×thresholdRatio, W−O−headroomTokens))`；W=1,048,576、O=256,000 时触发 **786,432**，保留 95,109；小窗 W=262,144、O=32,768 时触发 196,608。双监听安全已源码核实：`agent/pre-step` 是 waterfall 串行，先压者降到阈值下后后压者重测直接返回，锁是持久日志 `compaction/start`/`compaction/end`。配置已用安装版 `BasicCompactionEngine.Config` 校验通过。
  - 语音：`orb-voice.json` 实际写入 `micEnabled:true, vadThreshold:0.6, minSpeechMs:500, minSpeechRms:0.008`，保留 `wakeThreshold:0.35`/`wakeScore:1.2`，全部 `*Key` 字段未改。
  - 记忆与配置备份：`D:\dsh\.scratch\polish-backup-20261223-032718` 先备份 8 个文件且 sha256 与原件一致，未放进 `memory/archive`：`dsh-home\dsh_orb\AGENTS.md`、`memory\{diary,MEMORY,short,state}.md`，以及 `dsh-home\profiles\desktop\{cordis.patch.yml,orb-agent-models.json,orb-voice.json}`。最小清理：`AGENTS.md` 6429→2137 字符（旧记忆块已摘，人设块逐字未变）；`MEMORY.md` 51→50 行（维护上限 80 行/约 3600 字、旧“未经明确指令不许派 code_agent”替换为 12-23 前台秘书规则并带来源、删开发备注行、`语音 Bella` 更正为实际 `语音 Cherry`）；`state.md` 顶部 1400 字上限、`手机通道` 过期 503 状态改为当前真实状态；`short.md` 仅节选 17 行标签改 `他：`/`阿岚：`；`diary.md` 仅删 1 行明确噪声 `2026-12-21 他：啊，我牛哥。`。未删改原始会话 jsonl 与 archive。`memory-lint` 当前实测 exit 0：`0 ERROR / 1 WARN`（既有 `MEMORY.md [source-missing]`：最近 3 条中 1 条旧游戏条目缺来源，未编造来源补写）；`renderMemoryBlock` 实测 5139 字符，含新秘书规则、不含旧禁派与过期 503。残余边界：若 pre-step 压缩发生在当前消息算完 `pendingMemoryPrefix` 之后，这一请求可能只带指针、下一轮补全。
- **插件数据目录 `D:\dsh-home\dsh-orb`**：`electron-runtime/`（helper 的 Electron）、`voice/`（模型与 `capture.json` 抓音回退标记）、`helper-data/`、`floating-session.json`（球当前会话指针）与 `floating-session.json.bak-*`、`orb-proactive-state.json`。
- **附件库双桶**：`D:\dsh-home\attachments\v1\objects\`（图片 `saveImage`）与 `file-objects\`（文件 `saveFile`）。`readAttachment` / `send_to_phone` 取附件时两个桶都要考虑（历史上只查 `objects/` 导致发出去的文件全 404）。
- **肥鱼 TTS（可选自建后端）**：服务目录 `D:\feiyu_voice\astrbot_plugin_feiyu_voice-main\server`，XPU 采样修复在 `feiyu_runtime/xpu_sampling.py`（XPU RNG 不播种会导致抽越界 token → 静音，必须把 top-p 采样放 CPU）。CPU 回退约 23× 实时很慢。日常默认后端以 `orb-voice.json` 为准（当前实测 `ttsBackend=qwen`）。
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
- **最近实测基线（2026-12-23 dsh.167 打包收口时实测；仅下列命令在本轮重跑）**：本仓基于 0.2.0 源码迁到 0.3.x 内核，全仓 `pnpm test` **仍不是全绿**，不要把既有失败算到自己头上，也不要声称「全仓全绿」：
  - `CI=true pnpm typecheck` exit 0（五个 tsconfig）；`CI=true pnpm build` exit 0；`node --check packages/helper/assets/shell.js` exit 0（本次未改 helper）；`node --check` 安装版 child/host 产物 exit 0。
  - **voice 全包 27 文件**（`node --experimental-transform-types --disable-warning=ExperimentalWarning --test --test-isolation=none --test-force-exit` 展开 `packages/voice/tests/*.test.ts`）：**tests 144 / pass 138 / fail 0 / cancelled 0 / skipped 6 / todo 0**，duration ~67.2s。相较 dsh.166 的 25 文件 125 pass / 6 skip，新增 13 个测试通过（`voice-liveness-child.test.ts`、`capture.test.ts` 等）；6 个 skip 为既有条件跳过。
  - **host 7 个定向文件**（`voice.test.ts`、`voice-mic.test.ts`、`voice-liveness.test.ts`、`runtime.test.ts`、`runtime-mobile.test.ts`、`mobile.test.ts`、`routes.test.ts`，同一组 node 参数含 `--test-force-exit`）：**tests 135 / pass 135 / fail 0 / cancelled 0 / skipped 0**，duration ~27.7s；本轮未遇 Windows libuv 退出断言。新增 `voice-liveness.test.ts` 11 项与 `runtime.test.ts` 的 halt 复位回归通过。
  - dsh.166 基线（本轮未重跑，仅存档）：host 11 个定向文件 184 pass / 0 fail，`send-to-phone` 5/5；helper 148 pass / 0 fail；bundle 定向 4 文件 22 pass / 0 fail；client-settings 25 pass / 0 fail；computer-use 全包 vitest 396 pass / 1 fail（既有 `tests/loader-composition.spec.ts:112` 旧 Loader `ctx.tools` undefined 契约，`code-agent.spec` 37/37、`tool-allowlist` 7/7、`preset.spec` 7/7）。
  - 正确做法：跑改动模块的**定向测试 + 相关包测试**，如有失败与改动前基线对比，并在交付说明里如实写「新增/相关 N 项通过、0 fail、既有失败 M 项未变」。本轮证据是 typecheck/build/定向测试/打包安装与静态核验，不是全仓 `pnpm test` 全绿（dsh.166 记录的既有 `loader-composition` 失败本轮未重跑）。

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

1. **用户自行重启 DSH 后验收 dsh.167（同一次重启也会加载 dsh.166 八大改动；当前运行实例仍是旧版 dsh.165）**：
   - **语音久用自愈（dsh.167 必验）**：长时间连续对话/播报/收音，不再需要为了“语音失效”重启整个 DSH。模拟或自然遇到卡死后，确认能否在数十秒内自愈恢复：麦克风 closed→强制 listen（每 5s，最多 3 次）→自动重启语音子进程（约 15–20s 内），之后仍持续失败则每 45s 冷却后重试；状态锁残留应在 15s（stopping）或 3s（agentBusy 对账）内解除；播放卡死的硬超时按句长 45s–180s 释放队列/bodyBusy（长句可达 180s，不是数十秒）。观察 `dsh-orb:` 新增看门狗 warn 日志：`dsh-orb: playback stuck id=…`、`dsh-orb: microphone closed while listening is wanted; re-requesting listen (attempt N/3)`、`dsh-orb: microphone still closed after 3 listen requests; restarting the voice helper`、`dsh-orb: clearing stale stopping latch after …`、`dsh-orb: voice agentBusy reconciled …`，并确认 warn 不含说话正文。
   - **前台秘书与后台委派**：让它派一个带显式 `cwd` 的 `code_agent` 做调研/构建，前台仍能随叫随应；同一调用方多个后台任务可并行，停止一个不影响其它；完成通知回来先核验产物再简报，不念 session id；确认 worker 用的是 `background` 轨的 `deepseek-account/deepseek-flash`。
   - **球上麦克风开关**：`#voice-toggle` 在各停靠方向图标不裁切，点击只切收音（TTS 仍播），右键「麦克风收音」与设置页一致；手机回合期间 PC 麦不再录进外放声；真机评估 `vadThreshold`/`minSpeechMs`/`minSpeechRms` 对噪声与常用短指令/短情绪/唤醒前缀/停止词的效果。
   - **悬浮窗输入**：拖拽、粘贴截图、本地路径/`file://`、`📎` 文件选择器与纯附件发送；单文件 24MiB/9 个/总量 32MiB 门禁；失败后草稿与缩略图恢复。
   - **手机同步**：手机回合内容实时出现在悬浮窗但不自动展开/抢焦点，重连回放含手机消息，手机端每事件只收一份；APP `interject`、`accepted`/`error` 回执与离线 outbox。
   - **上下文**：长任务跑到约 **786,432 tokens**（1M 窗口、256K 预留）时日志出现 `compaction/start → summary → end`；单条工具输出超过 64K 码点才裁中段。
2. **安装 APP 1.0.13 签名 HAP 到 Mate 60 真机验收**：`D:\dsh\dsh-orb-cordis\apps\alan-mobile\entry\build\default\outputs\default\entry-default-signed.hap`（别名 `alan-mobile-1.0.13-signed.hap` 同 SHA-256 `72f558f1fdb148ca0aa852ce64273bfc83aa55294e34d59926144dfee277390b`，717,530 字节）。`hdc list targets` 为 `[Empty]`，**未装机、未真机运行验收**；需通过 USB/无线 hdc 或 DevEco/文件安装后验收：冷启动离线历史、草稿/outbox 恢复、秒连与重连、打断插入、乐观气泡回执幂等、离线普通文本 FIFO 自动发。仓库根 `alan-mobile-api26-signed.hap`（11-26）是历史旧包，不要用错。
3. **保留小遗留（dsh.167 后复核）**：§2.3 的 halt 复位 `turnRunning` 已在 dsh.167 补齐；仍未做：`.gitattributes`（单独提交）、工具卡复制按钮。
4. **Watchdog 边界**：dsh.166 已恢复 `code_agent`/`code_agent_status`/`code_agent_stop` 到球 preset 与白名单（26 项），但 §8 的自动 Watchdog 仍未建设；若要基于恢复后的 worker 做，先按 §8 的证据门槛和用户指示再动手。另 `code-agent-unattended.ts` 对 worker 审批的自动 `allowed-once` 未改成按命令风险白名单拦截，是后台委派残余安全风险。
5. **项目地图 §4 待办表里的按触发条件项与用户新需求**：如 DSH 将来把路由默认改成 `auth:'required'` 时放行 helper 令牌（判据在 `docs/11-upstream-triage.md` §4.2）、pixel 坐标模式对比实验等。用户新提功能以当场指令为准；改动代码后按 §3 递增 `0.2.0-dsh.168`（或更高）打包、装进 profile、推 `fork`，并同步更新 `docs/10-project-map.md` 与本文件（若交接状态变化）。

---

## 8. 新会话开场白（用户可直接复制到新对话）

```text
我们要继续开发自建分支的 DSH 悬浮球插件。仓库在 D:\dsh\dsh-orb-cordis。
请先读这三份文件再动手：
1. D:\dsh\AGENTS.md（铁律：只推 fork，不推 origin/不提上游 PR；出包必须递增版本并装进 profile；不自动重启 DSH）
2. D:\dsh\dsh-orb-cordis\docs\16-handoff.md（上一次会话交接文档：当前状态、代码地图、踩坑清单）
3. D:\dsh\dsh-orb-cordis\docs\10-project-map.md（项目地图，按需查历史细节）

当前分支是 feat/kernel-0.3-migration，profile 已装 0.2.0-dsh.167，但运行中的 DSH 尚未重启、仍跑旧版 dsh.165（未加载 dsh.166/dsh.167；用户重启一次即可同时加载）。接下来我要开发的功能是：
【在这里写你要做的功能】
```
