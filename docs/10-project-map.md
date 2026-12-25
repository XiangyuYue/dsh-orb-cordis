# 项目地图：自维护的悬浮球分支

> 建立于 2026-10-31，最近整理 2026-12-25（最新为 dsh.172：computer-use A 方案 GDI+ JPEG q82 采集提速、`captureSample` 内存网格、`act_batch` `wait_until`/`loop` 条件宏与官方 `image/offload` 历史旧截图折叠（只留最近 2 张工具截图）；前一批 dsh.171 + APP 1.1.1：手机端 `block-drop` 按来源分流防假退回、草稿同步落盘与回声防护、在途气泡跨会话保留、语音段代次与 30s 超时，宿主侧 `block-drop` kind 过滤与先轮换会话再发用户气泡；dsh.170 的 ui-cua `agentPreset:false` 源头移除 `cua_run_code` 与密码隐私优先修复一并保留；保留 dsh.169/dsh.168 等全部历史）。上下文被压缩后先读这一页；它替代「回忆」。
>
> **跨会话交接（2026-12-25）**：新开会话接手开发时，先读 `docs/16-handoff.md`（交接时点快照、代码地图、踩坑清单、可直接复制的开场白），再回来看本页历史细节。

## 1. 定位

- 仓库：`D:\dsh\dsh-orb-cordis`，上游 `mini-yifan/dsh-orb-cordis`，**MIT**（版权归 mini-yifan，保留 LICENSE 与声明）。
- 自 2026-10-30 起按**自维护分支**推进：不再向上游提 PR、不推上游，也不让官方更新覆盖本地构建；自维护提交只推到 `fork`。
- 用户 GitHub 账号现登录名为 `XiangyuYue`（旧登录名 `xianyuyijinban`，同一账号 ID `U_kgDOBxoLMA` 改名；本机 `gh auth status` 有时仍显示旧登录名）。对上游 `mini-yifan/dsh-orb-cordis` 只有只读权限。
- 机器：Intel Core Ultra X7 358H + **Arc B390**（Xe3 核显）+ 32 GB，Windows。

## 2. 路径地图

| 用途 | 路径 |
| --- | --- |
| 源码 | `D:\dsh\dsh-orb-cordis` |
| 构建产物 | `D:\dsh\dsh-orb-cordis\dsh-orb-<version>.tgz`（`pack.mjs` 不自动改版本；当前为 **`dsh-orb-0.2.0-dsh.172.tgz`**，mtime `2026-12-25 14:08:06`、**60,068,775 字节**、SHA-256 **`D4F5DBD162A3606272EB07426BB5EE4E632599719B8CF16998F48EE9D0694E21`**；旧 `.165`–`.171` 全部保留未覆盖，大小与 mtime 实测未变（`.171` 的大小/SHA-256 档案保留在下方 §4 dsh.171 条目中）） |
| DSH profile | `D:\dsh-home\profiles\desktop` |
| profile 依赖声明 | 同上 `package.json` → 当前 **`"dsh-orb": "file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.172.tgz"`**（每次出新包先改成新文件名；dsh.172 改动前备份 **`package.json.bak-dsh172-20261225140841`**；更早的 `.171` 备份 `package.json.bak-dsh171-20261225121929`、`.170` 备份 `package.json.bak-dsh170-20261223142854`、`cordis.patch.yml.bak-dsh170-20261223140608` 仍在；模型配置 `.169` 备份 `orb-agent-models.json.bak-dsh169-20261223134529`，本轮未动模型配置与 profile `cordis.patch.yml`） |
| 已安装插件 | `D:\dsh-home\profiles\desktop\node_modules\dsh-orb` |
| 插件数据 | `D:\dsh-home\dsh-orb`（`electron-runtime/`、`voice/`、`helper-data/`） |
| 设置文件 | profile 目录：`orb-voice.json`、`chat-style.json`、`orb-agent-models.json`、`observation-frame.json` … |
| 附件/截图 | `D:\dsh-home\attachments\` |
| 肥鱼语音服务 | `D:\feiyu_voice\astrbot_plugin_feiyu_voice-main\server` |
| 肥鱼模型 | 同上 `models\FeiyuVoice-CosyVoice3`（6.94 GiB，32 文件） |
| 肥鱼 TTS 环境 | `D:\feiyu_voice\xpu\tts`（`source/` + `venv/`） |
| 设计文档 | `docs\01-analysis.md` … `docs\09-voice-tts.md`；手机端见 `docs\12-mobile.md`；**拟人化工程见 `docs\14-humanize.md`；Windows 全双工见 `docs\15-full-duplex.md`** |
| HarmonyOS 手机工程 | `apps\alan-mobile`（DevEco 打开这个目录本身） |

## 3. 远端与分支（2026-12-23 实测；2026-12-22 清理后 `fork` 5 条、`private` 3 条）

### 远端（`git remote -v`）

| 远端名 | URL | 用途与红线 |
| --- | --- | --- |
| `origin` | `https://github.com/mini-yifan/dsh-orb-cordis.git` | **上游**：只读参考、对比代码；**禁止 push、不提 PR**（除非用户明确要求） |
| `fork` | `https://github.com/XiangyuYue/dsh-orb-cordis.git` | **自维护主远端**：日常 commit / push 都推这里（是上游仓库的 fork） |
| `private` | `https://github.com/XiangyuYue/dsh-orb.git` | 旧私有留档仓库（2026-11-28 建）：不再往里推新构建，剩余分支仅作历史保留 |

> **删分支红线**：`fork` 上的分支若被上游 PR 当作 head 引用，删掉该远端分支会让 GitHub **自动关闭对应上游 PR**。删远端分支前先查：`gh pr list --repo mini-yifan/dsh-orb-cordis --state open --json number,headRefName,headRepository`。

### 现存分支

| 分支 | 所在位置 | 内容 / 状态 |
| --- | --- | --- |
| `feat/kernel-0.3-migration` | 本地 + `fork`（同步；dsh.166 提交 `cdcd3d2`、dsh.167 之后为本批 dsh.168 发布提交（父 `b1a38e1`），以 `git log -1` / `git ls-remote fork` 为准） | **唯一活跃开发分支**：0.3 内核适配、语音全双工、持续陪看、压缩与插话、dsh.166 综合批次、dsh.167 语音自愈、dsh.168 云端常驻桥/APP 1.1.0/头像外观、dsh.169 提速/降噪、dsh.170 去 cua_run_code、dsh.171 + APP 1.1.1 手机聊天显示修复与宿主 block-drop kind 过滤、dsh.172 computer-use A 方案提速都在这条线上；已删的 `local/orb-build` 的全部提交也都是它的祖先 |
| `main` | 本地 + `origin`/`fork`/`private` | 上游 0.2.0 基线（`0655743`），保持不动 |
| `fix/orb-turn-watch-lifecycle` | 本地 + `fork` + `private` | 上游 PR #35（`94da11e`，仍 **OPEN**）；旧补丁未整体进当前开发分支，但其中 halt 复位 `turnRunning` 已由 dsh.167 独立补齐并有回归测试 |
| `fix/pack-windows-and-platform-tests` | 本地 + `fork` + `private` | 上游 PR #36（`197dc11`，仍 **OPEN**）；新增 `.gitattributes`（当前开发分支仍无此文件，本地 `core.autocrlf=true`） |
| `fix/ball-ui-render-and-dock-animation` | 仅 `fork` 远端（`aaefc76`） | 旧工具卡复制按钮/展开动画修复；`model.url` 那项已进当前代码，工具卡复制按钮部分未进。本地原先同名分支指向 `0655743`（= `main`），清理时已删 |

### 2026-12-22 分支清理记录

- **远端共删 9 条**：
  - `private`（6）：`feat/orb-chat-style`、`local/orb-build`、`fix/ball-ui-render-and-dock-animation`（当时 = `main`）、`fix/line-endings-crlf`、`fix/tts-zh-model-digest`、`fix/windows-release-input-on-abort` → `private` 由 9 条降到 3 条。
  - `fork`（3）：`feat/transcript-harness-style`、`fix/tts-zh-model-digest`、`fix/windows-release-input-on-abort` → `fork` 由 8 条降到 5 条。
- **本地共删 6 条**：与已删远端对应且无独立未留档改动的本地分支，本地由 10 条降到 4 条（剩上表 4 条本地分支）。工作树干净，仍在 `feat/kernel-0.3-migration`。
- **安全依据与备份**：`feat/orb-chat-style`、`local/orb-build` 的 tip 都是当前 HEAD 的祖先；TTS 中文摘要 `78a9fd17…`、取消时释放按键/修饰键（`withHeldKeys` 及 click/drag/chord `try/finally`）已在当前代码里。被删的非祖先提交补丁与删除前远端清单备份在 `D:\dsh\.scratch\branch-backup-20261222`。
- **已知副作用（上游 PR #89 被自动关闭）**：删除 `fork/fix/tts-zh-model-digest`（`055a373`）时，GitHub 自动关闭了上游 PR #89（未合并关闭，2026-12-22 20:18:37 +08:00）。该摘要已含在当前代码，符合不回推上游策略。若以后要恢复该 PR：把 `055a373` 推回 `fork` 的同名分支，再 `gh pr reopen 89 --repo mini-yifan/dsh-orb-cordis`。上游 PR #35/#36 的 head 分支均保留未删，仍正常 OPEN。

## 4. 任务地图

> **当前装机与运行版本（2026-12-25 14:09–14:12 只读核对）**：
> - **电脑 profile 已安装 `0.2.0-dsh.172`**：`node_modules/dsh-orb/package.json` version 实测 `0.2.0-dsh.172`，profile `package.json` 指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.172.tgz`；tgz mtime `2026-12-25 14:08:06`、大小 **60,068,775 字节**、SHA-256 **`D4F5DBD162A3606272EB07426BB5EE4E632599719B8CF16998F48EE9D0694E21`**；改前备份 **`package.json.bak-dsh172-20261225140841`**；同一连续 PowerShell 块删 `node_modules/dsh-orb` 并循环 `pnpm install --no-frozen-lockfile --update-checksums`，**第 1 次 exit 0**。解包与安装版含 `wait_until`/`roundsCompleted`/`max_seconds`/JPEG CLSID `557cf401`/`captureSample`/`image/offload` 及 `act_batch`/`verify_foreground`/`startCloudRelay`/`speakExternal`（全 true）；`.165`–`.171` 等全部 80 个旧 tgz 大小/mtime 未变。`orb-agent-models.json` 与 profile `cordis.patch.yml` 未改。测试：typecheck/build exit 0；computer-use `npx vitest run` **463 pass / 0 fail**（40 文件，含 `uia-real` 5/5）；bundle `node --test` **30 pass / 0 fail**；host 源码未改，抽查 `mobile.test.ts` **9 pass / 0 fail**。
> - **运行中的电脑 DSH 宿主未重启、未加载 `.171`/`.172`**：只读 CIM 实测命令行含 `app.asar\lib\host.js` 的 `DSH NEXT.exe` PID **46952**（父 `44924`），启动于 **`2026-12-25 08:23:29`**，装机前后不变；日志 `D:\dsh-home\logs\desktop-next-2026-12-25.0.jsonl` 在 `2026-12-25T00:23:40.561Z` 由 pid `46952` 打印 `dsh-orb: version 0.2.0-dsh.170`，故**当前运行内存宿主为 `0.2.0-dsh.170`**。本轮全程未 Stop-Process/Restart 任何 DSH/host/helper。**用户项目跑完后自然重启一次 DSH 即可同时加载 `.171` 与 `.172` 的全部宿主改动**。
> - **手机 APP 已装 `1.1.1 (1000115)`，手机端修复无需重启电脑 DSH 即已生效**：2026-12-25 约 11:56 已通过 `hdc install -r` 在 Mate 真机（`9CN0223901020909`）从 `1.1.0 (1000114)` **保留数据覆盖安装成功**，`bm dump` 核实 `versionName=1.1.1`、`versionCode=1000115`，`aa start` 后 `EntryAbility` `FOREGROUND`。HAP 大小 `1,080,141` 字节、SHA-256 `50de245d7c89742b287f69fdeae73e8b1fc53da7ee72f60953940d91ac10f82f`、别名 `alan-mobile-1.1.1-signed.hap`。release-171 复核时 `hdc list targets` 返回 `[Empty]`；本轮 release-172 零手机操作（未重装/未写入手机）。**`1.1.0`（含 `alan-mobile-1.1.0-signed.hap`）、`1.0.13` 与仓库根旧 `alan-mobile-api26-signed.hap` 均已被取代，不要再装！**
>
- **dsh.172 computer-use A 方案：采集 JPEG 提速 + `act_batch` `wait_until`/`loop` 条件宏 + 官方 `image/offload` 历史截图减负（2026-12-25 14:00–14:14 打包收口；profile 已装 `.172`，运行宿主仍 `.170` 未重启，需用户自然重启加载 `.171`+`.172`）**：
  - **交付与装机核验**：`packages/bundle/package.json` version `0.2.0-dsh.171`→`0.2.0-dsh.172`；`CI=true pnpm build` 与 `pnpm --filter dsh-orb run pack` exit 0，产出 `dsh-orb-0.2.0-dsh.172.tgz`（**60,068,775 字节**，mtime `2026-12-25 14:08:06`，SHA-256 `D4F5DBD162A3606272EB07426BB5EE4E632599719B8CF16998F48EE9D0694E21`），`.165`–`.171` 等全部 80 个旧 tgz 大小/mtime 未变（`OLD_TGZ_CHANGED_COUNT=0`）。解包 `rel172-unpack` 与安装版 `node_modules/dsh-orb` 均核验：`wait_until`、`roundsCompleted`/`max_seconds`、JPEG CLSID `557cf401-1a04-11d3-9a73-0000f81ef32e`、`captureSample`、`image/offload`/`history image folding active` 与旧 `act_batch`/`verify_foreground`/`startCloudRelay`/`speakExternal` 全部 true。profile 备份 `package.json.bak-dsh172-20261225140841` 后指向 `.172`，同一连续 PowerShell 块删 `node_modules/dsh-orb` 立即 `pnpm install --no-frozen-lockfile --update-checksums` **第 1 次 exit 0**，读回 `installed version: 0.2.0-dsh.172`（构建产物 `windows-native-BIjWAx9W.js` 与安装文件 SHA256 一致；对该同一份产物只读 `ops.captureRaster` 实测 JPEG `ffd8ff` 头、SOF 1280×720、`isUsableObservationRaster=true`）。
  - **① 采集编码提速**：默认 GDI+ JPEG q82（`koffi` 调系统 `gdiplus.dll`，`GdiplusStartup` 每进程一次不 Shutdown，`GdipCreateBitmapFromScan0` `PixelFormat32bppRGB=139273` + `GdipSaveImageToFile` 质量 82，临时 jpg 读回后 `finally` 删除，失败/异常回退 `Uint32Array` 视图 + `deflateSync level:1` 快速 PNG）；**密码框 `before`/`after` UIA TOCTOU 对比与先 BGRA 遮罩后编码不变**，`SecureRegions` C# 改 `CacheRequest`（`cache.Activate()`、默认 `TreeScope.Element`、`Cached` 优先回退 `Current`，勿设 `Descendants`）；`listWindowsCached` TTL 80ms 使单次 `observeDesktop` `listWindows` 3→1；新增 `captureSample(screenIndex, signal?)` 返回 ≤96×64 BGRA 内存网格（不查 UIA/不编码/不落盘，采样前后查 abort）。实测：纯原生 JPEG q82 均值 **79.09ms**（137KB vs PNG 126.44ms/1406KB），含前后真实 UIA 的 `backend.capture` JPEG 均值 **225.04ms**（PNG 370.98ms），大窗口 `observeDesktop` JPEG 均值 **274.60ms**（对比旧 ~2.5s 重截图在 UIA 轻窗口快 ~9 倍）；`captureSample` 大窗中位 **29.28ms**（小窗中位 5.62ms）。**剩余瓶颈**：Unity 游戏单次 UIA `secure_regions` 仍 ~416–582ms，因此游戏内循环靠 `captureSample` 本地判变化、只在最后给模型出一张图。
  - **② `act_batch` `wait_until` 与 `loop`**：新增子步骤 `action:'wait_until'`（`condition:'change'|'still'` 默认 `still`，可选 `region` `[x,y,w,h]` 0–1000，`threshold` 0.001–1 默认 0.02，`still_ms` 100–10000 默认 800，`timeout_seconds` 0.2–30 默认 10，`poll_ms` 50–1000 默认 250），满足即走、超时放行并如实记录、采样不可用回退 ≤1s 短盲等并标 `unsupported`；新增顶层 `loop`（`times` 整数 1–30 默认 1，`max_seconds` 整数 1–300 默认 `min(300,max(30,times*30))`）本地多轮连跑（`times===1` 不传 `loop` 保持旧单批无预算截断行为）。每采样/每步/每轮查 `exec.signal`，abort 立即抛出；`verify_foreground`（默认 true）检测前台应用+标题变化即停，任一步失败即停。摘要压缩为 `Rounds [...]` + 末轮摘要（<1000 字符），最后只 `recapture` 一张图。
  - **③ 历史截图减负机制与边界**：`src/history-images.ts` `installHistoryImageFolding(ctx)` 走**内核官方 `image/offload` 消息投影**（非 prompt 字符串替换中间件、非 compaction 参数修改、非 monkey-patch）。挂 `agent/pre-step`（先 `await next()`，在瀑布返回 loop 调 `deriveMessages()` 之前），**每个 step（每次模型请求前）**执行一次；**只作用于 preset 为 `computer-use` 与 `co-watch` 的阿岚受限会话**（`isRestrictedOrbPreset`），主窗口其他 preset 不受影响。在当前 surface 节点的 `tool/result`（非 `source.kind==='user'`）和 `computer-use` 来源 `user/message` 中保留最近 **2 张**未省略截图，更早的经官方 `session.append('image/offload', { targets })` 标记 `offloaded: true`（仅改模型侧派生投影副本；**不改原持久 `tool/result`/`user/message` 事件、不删磁盘附件、不改用户可见 transcript、绝不碰用户上传图片 `source.kind==='user'`**）。模型实际看到的占位文本是内核 `offloadedImageText`（`[image omitted to fit request image limits; ...]`，非测试纯函数里的中文 `HISTORY_IMAGE_PLACEHOLDER`）；折叠异常仅记日志不阻塞回合。
  - **④ preset 指引同步**：`packages/bundle/cordis.patch.yml` 与 `packages/computer-use/presets/computer-use/agent.cordis.yml` 同步教模型游戏/重复刷本用 `loop`（建议 `max_seconds` 60～180）+ `wait_until` 替代长盲等 `wait_seconds`，普通窗口仍优先 `ui_tree`/`ui_act`。
  - **测试与边界（本轮真实数字）**：`CI=true pnpm typecheck` exit 0、`CI=true pnpm build` exit 0；computer-use `npx vitest run` **40 files / 463 tests：463 pass / 0 fail**（基线 407 增至 463，`uia-real` 5/5 全过，未删改既有测试断言）；bundle `node --test packages/bundle/tests/*.test.mjs` **30 pass / 0 fail**；host 源码未改，抽查 `host/tests/mobile.test.ts` **9 pass / 0 fail**（未跑 host 全套，不声称全仓全绿）。装机前后 CIM 实测 host PID **46952**（父 44924）启动 **`2026-12-25 08:23:29`** 不变，日志确认 pid 46952 内存为 `dsh-orb: version 0.2.0-dsh.170`；**本轮全程未重启 DSH，一次自然重启可同时加载 `.171` 与 `.172` 全部宿主改动**。手机 APP 仍为 **`1.1.1 (1000115)`**（手机端修复已立即生效，`1.1.0`/`1.0.13`/根旧 HAP 已取代勿再装），本轮零手机操作。**真实游戏代打速度、TTFT 改善与画面手感待用户自然重启 DSH 后亲手实测**。

- **dsh.171 + APP 1.1.1 手机聊天两个显示问题修复与宿主源头过滤（2026-12-25 12:10–12:25 打包收口；profile 已装 `.171`，运行宿主仍 `.170` 未加载 `.171`，APP 1.1.1 已装机立即生效）**：
  - **交付与装机核验**：`packages/bundle/package.json` version `0.2.0-dsh.170`→`0.2.0-dsh.171`；`CI=true pnpm build` 与 `pnpm --filter dsh-orb run pack` 均 exit 0，产出 `dsh-orb-0.2.0-dsh.171.tgz`（60,057,239 字节，mtime `2026-12-25 12:18:49`，SHA-256 `B7D6ADCFBA2A5CCF195B3177920BC4F251A0BB52ABBF4752B32723C6CEDDBF76`），`.165`–`.170` tgz 大小/mtime 未变。`tar.exe` 解包核验与 profile 安装目录核验均含：`block-drop` 新过滤（编译产物中为 `if (record.kind !== "user" && record.kind !== void 0) return void 0;`）、`orb.ts` 发布 block-drop 附 `kind`、`act_batch`、`verify_foreground`、`startCloudRelay`、`recoverWedgedChild`、`speakExternal`、`code_agent`、`thresholdRatio: 0.75`（全 true）。profile 备份 `package.json.bak-dsh171-20261225121929` 后改指向 `.171`，同一连续 PowerShell 块删 `node_modules/dsh-orb` 并 `pnpm install --no-frozen-lockfile --update-checksums` **第 1 次 exit 0**，`installed version` 为 `0.2.0-dsh.171`。
  - **根因 1「显示发送失败已退回输入框但框里无字」与修复边界**：旧宿主 `dropBlock` 广播所有 `block-drop` 且 `mobile.ts publicEvent` 不区分 kind 全推手机；旧 APP `Index.ets handleBlockDrop` 只看 key 在 `messages` 找到（含 `record===undefined` 的 assistant 块）且草稿为空就删块并设固定文案 `发送未成功，附件已退回输入框。`，但 `restoreText===''` 根本没写字（假退回、框里无字）。真用户块撤回时只 300ms 防抖写草稿，随后 `handleHello` 的 `loadDraft` 或 `TextArea` 单向 `text` 绑定迟到 `onChange('')` 回声覆盖草稿，`handleHello` 还无脑 `notice=''` 清提示。**APP 1.1.1 已修且立即生效（无需重启电脑 DSH）**：`decideBlockDropAction` 把非本地跟踪待发记录且非 `localState` 乐观用户块归为 `housekeeping-remove`（只按精确 key 移除块，不改 draft、不弹退回提示、不污染去重集合）；真待发且空草稿走 `restore-draft`（`setDraftProgrammatic(..., true)` 立即同步 `saveDraft` 落盘、`droppedRestoredClients` 标记使随后同 `clientId` 伴随 `error` 只处理一次）；草稿非空/无恢复文本走 `keep-failed-bubble`（保留草稿、标 `failed` 手动重试，文案明确「草稿未改动」，绝不说谎已退回）；`shouldIgnoreDraftEcho`（200ms）防 `TextArea` 回声覆盖、`shouldClearNoticeOnHello`（8s）保留刚出的重要提示、`noticeTone` 区分红/琥珀/中性。**宿主 `.171` 额外加固（待下次重启 DSH 生效）**：`orb.ts dropBlock` 附带 `kind`（helper 仍收全量清 DOM），`mobile.ts publicEvent` 只转发 `kind==='user'` 或缺省 kind 的 `block-drop` 且输出严格 `{type, key}`。
  - **根因 2「语音发后没气泡」与修复边界**：旧 APP `handleHello` 会话不匹配分支与 `switchSession` 直接 `outgoing.clear()` 并从缓存/`withOutboxBlocks` 重建，丢掉未进 `outbox` 的直接发送本地 `sending` 气泡；宿主旧 `onPrompt` 先建用户气泡、`submitPrompt` 内 `maybeRotateSession` 后切会话，手机收到 `session`/`hello` 把气泡抹掉；语音结束后迟到 `onPartial`/`onFinal` 继续覆盖草稿；WS 断连 `sending` 卡 300s。**APP 1.1.1 已修且立即生效**：`collectInflightBlocks`/`mergeInflightIntoBase`/`mergeSnapshotBlocks` 在切会话与快照合并时保留本地 `sending/accepted/queued` 在途用户气泡（按 key 去重），`loadSessionDraftPreservingRecent`（15s 窗）防陈旧空 `loadDraft` 覆盖刚恢复的非空草稿；语音段代次 `voiceGen`/`voiceSentGen` 忽略本段已发送后的迟到识别回调（不覆盖草稿、不重复自动发送），非直发给中性提示「语音已识别填入输入框，确认后点发送」、直发成功给非红「语音已发送」；断连把未确认 `sending` 转可手动重试 `failed`（不自动重发防重复），`sending` 超时缩至 **30s**。**宿主 `.171` 配套（已完成，待下次重启 DSH 生效）**：`orb.ts` `onPrompt` 与 `interjectCommand` 在发用户气泡**之前**先 `await this.maybeRotateSession()`，用 `alreadyRotated` 保证每条消息至多轮换一次（内部无用户气泡的 3 个 `submitPrompt` 调用点行为不变）。
  - **APP 1.1.1 与 HAP（磁盘重算 + 真机装机记录）**：`app.json5` 实测 `1.1.1`/`1000115`；`hvigor assembleHap --no-daemon` BUILD SUCCESSFUL（0 error、SignHap 成功，前置任务构建，release-171 未重编）。主 HAP `entry-default-signed.hap` 与别名 `alan-mobile-1.1.1-signed.hap` 均 **1,080,141 字节**、SHA-256 **`50de245d7c89742b287f69fdeae73e8b1fc53da7ee72f60953940d91ac10f82f`**、mtime `2026-12-25T03:55:55.438Z`；26 个 `.ets/.ts/.json/.json5` 源文件 mtime ≥ HAP 计数 **0**。2026-12-25 约 11:56 用 `hdc install -r` 在 Mate 真机（`9CN0223901020909`）保留数据从 `1.1.0` 覆盖安装成功，`bm dump` 确认 `1.1.1`/`1000115`、`aa start` 进 `FOREGROUND`（PID `36077`）且会话缓存 mtime 更新（重连同步）。release-171 复核 `hdc list targets` 为 `[Empty]`（手机未接在电脑 hdc），未再动手机。**`1.1.0`、`1.0.13` 与根目录旧 `alan-mobile-api26-signed.hap` 均已被取代、不要再装**。
  - **测试与边界（本轮真实数字）**：`CI=true pnpm typecheck` exit 0、`CI=true pnpm build` exit 0；host 指定 7 文件（`mobile-block-drop`/`mobile`/`runtime-mobile`/`runtime`/`orb-companion-ux`/`orb-noise-filter`/`voice-liveness`）**102 pass / 0 fail**，另抽 `voice`+`voice-mic` **45 pass / 0 fail**、`send-to-phone`（不加 `--test-force-exit`）**5 pass / 0 fail**（加 `--test-force-exit` 时 5 子测全过后触发 libuv `UV_HANDLE_CLOSING` 强退断言属 teardown 问题，已复跑证实）；voice 全包 **144 tests / 138 pass / 6 skip / 0 fail**（与 `.170` 一致，`voice.ts` 未改）；helper `ball-style` **8/0**、client-settings `section` **28/0**；bundle **29 pass / 0 fail**（`0.75` 与 `code_agent` 策略未动）；computer-use **407 pass / 0 fail**（保持 `.170` 基线，含 `uia-real` 5/5）；APP `ChatMergeLogic` 纯逻辑单测 **59 pass / 0 fail**。未向会话或手机注入测试 prompt；真机连续语音/流式/切会话手感待用户亲手验收，宿主 `.171` 改动待下次自然重启 DSH 生效。只推 `fork feat/kernel-0.3-migration`，未推 `origin`/`private`。
### 当前长期目标

- **dsh.170 补齐验收缺口：ui-cua 源头移除 cua_run_code + screen-watch 密码隐私优先 + preset 镜像（2026-12-23 14:04–14:33；profile 已装 `0.2.0-dsh.170`，宿主内存仍 .167）**：
  - **交付与装机**：`packages/bundle/package.json` version `0.2.0-dsh.169`→`0.2.0-dsh.170`；`pnpm build` + `pnpm --filter dsh-orb run pack` exit 0，产出 `D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.170.tgz`，mtime `2026-12-23 14:27:16`、**60,057,167 字节**、SHA-256 `FB1F3E8F55783D3E27C49B67288CC51F3ABB602EAB099A0066568641C89505FE`；`.165`–`.169` tgz 保留未覆盖。解包 `package.json` version `.170`，标记命中 `verify_foreground`（dist/computer-use/index.js）、`watch-remark.html`（dist/helper/lib/main.js）、`speakExternal`/`recoverWedgedChild`/`startCloudRelay`（dist/host/index.js）、`act_batch`/`陪我打游戏`（cordis.patch.yml+dist）、新 persona（`严禁调用 cua_run_code`、`绝对不要调用 progress_update 工具`、`绝不替他点鼠标操作游戏`）、`postActionWaitMs: 400`、`thresholdRatio: 0.75`、`maxTokens: 65536`；解包目录无 `presets`（镜像不进 tgz，运行时人设来自 bundle `cordis.patch.yml`）。profile `package.json` 备份 `package.json.bak-dsh170-20261223142854` 后指向 .170；同一连续块删 `node_modules/dsh-orb` + `pnpm install --no-frozen-lockfile --update-checksums` 第 1 次 exit 0，安装目录读回 `0.2.0-dsh.170`。`orb-agent-models.json` 未改，仍 overlay `opencode-go/deepseek-v4.1-flash/low`、background 同模型 high。
  - **cua_run_code 根因与修复**：官方 `ui-cua` 默认 `agentPreset:"ptc"` 对非 ptc 预设走 `createScope(agent.ctx, agent)` + `tools.include(PtcToolRegistry{name:"cua_run_code"})` 注入 agent own 层，`dsh-tools.restrict` 明确豁免 own 层（`visible()` 的 `own?.candidates`），故 restrict/allowlist 去不掉球列表里的它。`.170` 把 profile `cordis.patch.yml` 唯一的 `ui-cua` config 设为 `{enabled:true, agentPreset:false}`（备份 `cordis.patch.yml.bak-dsh170-20261223140608`，yaml 解析通过，其它 27 条配置未动）；官方 `installCuaTools` 在该配置下直接 `return register(ctx, tool, rawPrompt)`，完全不执行 PtcToolRegistry/`cua_run_code` 分支，只注册全局继承层的原生 JSON `cua` 工具（method/params，非程序）。球 allowlist 仍 26 项且不含 `cua`/`cua_run_code`/`progress_update`，全局 `cua` 被 `restrict` 滤出球可见列表；`plugin.ts` 的 `ctx.tools.guard` 增列 `cua`，对 `computer-use`/`co-watch` 调用三者即时拒绝、standard 等非球放行。新增 `tests/orb-tool-guard.spec.ts` 用真实 ToolRuntime 验证全局 `cua` 被滤出、`act_batch`/`click` 保留、guard 对球/陪看三者 isError、standard 可执行原生 `cua`；还模拟旧 ptc own 层：restrict 遮不掉 own 层的 `cua_run_code`，.170 的正式移除依赖 profile 官方开关，guard 是兜底拒绝而非移除 own 层工具。
  - **副作用/回退/生效条件**：`agentPreset:false` 使非球会话（主窗口等）桌面工具变成原生 `cua` JSON 工具而非 `cua_run_code` 程序工具，桌面能力仍在但工具名/调用形状变了；需重启 DSH（或 loader 重载 profile 补丁）后由官方插件生效。想恢复 `cua_run_code` 只需还原 `cordis.patch.yml.bak-dsh170-20261223140608` 或删掉 `agentPreset: false` 并重启。
  - **screen-watch 密码隐私优先**：`screen-watch.ts` 原来在进入 `serialize` 队列前算 deadline，排队/UIA 扫描耗时耗尽 2s 预算导致 `ScreenWatchDeadlineError` 超时盖过密码框原因（ok:false/saves:0 本正确）。改为在 `serialize` 回调首行、实际拿到队列时才算 deadline；外层 catch 识别 `ScreenWatchDeadlineError` 后用独立 AbortController 最多 10s 补查 `secureRegions(undefined, late.signal)`（初版 3s 在 computer-use 全包并行负载下被 UIA 慢响应耗尽，实测后提高），若有密码区域返回 `{ok:false,error:"检测到密码输入框，已停止看屏，未生成图片。"}`；补查异常/超时仍不保存；新增 `expired` 标志在 `saveImage` 前二次检查，超时胜出后被放弃的采集不得事后保存。`tests/uia-real.spec.ts` 5/5 通过（真机密码桌面项返回密码原因、saves=0）；`tests/screen-watch-deadline.spec.ts` 6/6（新增隐私扫描挂起→超时→补查命中密码区域、无图不保存）。10s 补查在 UIA 无响应时可能让错误晚返回最多 10s，是隐私优先的有意取舍。
  - **preset 镜像同步**：`preset-root.ts` 的 `PRESET_ROOT` 指向 `packages/computer-use/presets`，只供源码 overlay/独立组合；bundle `files` 不含 presets（.170 tgz 解包 presets 目录 0），运行时实际读的是随包 `cordis.patch.yml` 内联 persona。`presets/computer-use/agent.cordis.yml` 的 persona 已替换为与 `packages/bundle/cordis.patch.yml` 解析后逐字相同的最新版（含 act_batch 连招、严禁 cua_run_code、绝对不要调用 progress_update、游戏陪伴默认不抢鼠标等），`postActionWaitMs` 600→400；`packages/bundle/tests/preset-policy.test.mjs` 改为 deepEqual/assert.equal 整段 persona 逐字对比并断言 wait=400；`packages/computer-use/tests/preset.spec.ts` 同步断言。
  - **loader-composition 夹具修复**：`tests/fixtures/cordis.yml` 缺 `@deepseek-ai/dsh-session-data-persisted` 与 `@deepseek-ai/dsh-tool-registry-native`，导致 session-projection/system-prompt/tools/agent 等 fiber 依赖不满足 inactive、`ctx.tools undefined`；补服务行与测试模块映射（import 对应模块），期望工具列表补 `.169` 后实有的 `ui_act`/`ui_tree`（12 个），`ctx.tools.execute` 从旧 callId/name/arguments 改为 0.3 的 `calls:[{type:"tool-call",id,name,arguments:JSON.stringify(...)}]` 批调用并取 `outcome.results[0].result`。`loader-composition.spec.ts` 3/3 通过；这是测试夹具跟内核 0.3 契约，不是产品逻辑改动。
  - **验证精确数字（2026-12-23 14:20–14:28）**：`CI=true pnpm typecheck` exit 0；`CI=true pnpm build` exit 0；host 定向 16 文件 **tests 194 / pass 194 / fail 0 / skipped 0**；voice 全包 27 文件 **144 tests / 138 pass / 6 skip / 0 fail**；helper 全包 14 文件 **167 pass / 0 fail** + `node --check` preload/shell/watch-remark 5 文件全 0 + helper tsc 0；client-settings **28 pass / 0 fail**；bundle 全量 **29 pass / 0 fail**（含新增整段 persona 镜像比对与 0.75/65536 断言）；computer-use 全包 `npx vitest run` **37 files / 407 tests：407 pass / 0 fail**（`uia-real` 5/5、`loader-composition` 3/3、`orb-tool-guard` 2/2、`tool-allowlist` 7/7、`screen-watch-deadline` 6/6）。未跑全仓未列出的 host 文件，不写成全仓 `pnpm test` 全绿。
  - **未重启/未真机边界**：2026-12-23 14:29:36 只读 CIM：`DSH NEXT.exe` PID 27016 命令行含 `app.asar\lib\host.js`、启动 `2026-12-22 14:23:36`（父 10092，启动 `14:23:34`），未重启；内存仍 .167。球真实请求列表不再含 cua_run_code/cua、主窗口原生 cua JSON 可用、profile ui-cua 配置重载生效需用户重启后实机验证；未做真人/长时生产验收；独立透明字幕浮层真实 Windows hover/click 命中仍待真机；APP 仍 1.1.0 未重打未真机。

- **dsh.169 前台电脑操作批量提速 + 球会话降噪 + 陪看/陪玩响应修复（2026-12-23 13:45–13:52 打包收口；profile 已装 `0.2.0-dsh.169`，宿主内存仍 .167，需用户重启一次）**：
  - **交付与装机核验**：`packages/bundle/package.json` version 由 `0.2.0-dsh.168` 手动升至 `0.2.0-dsh.169`；根 `CI=true pnpm build` exit 0 后 `pnpm --filter dsh-orb run pack` exit 0，产出 `D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.169.tgz`，mtime `2026-12-23 13:45:56`、**60,056,638 字节**、SHA-256 `7C78C533CB2C3FABA42BD85675D189398453D050C7A17F15EBD4D276C6666B86`；`.165`–`.168` tgz 保留未覆盖。解包核对 `package.json` version `.169`；`dist/computer-use/index.js` 与 `cordis.patch.yml` 含 `act_batch`，`dist/helper/assets/watch-remark-*` 与 `dist/helper/lib/main.js` 含 `watch-remark`，`dist/host/index.js` 含 `speakExternal`、`agent/pre-step`、`deepseek-v41-flash-anchor`、`progress-updates-nudge`、`recoverWedgedChild`、`startCloudRelay`、`writeBallStyle`；`cordis.patch.yml` 含 `thresholdRatio: 0.75`、`act_batch` 指引、`陪我玩` 触发词、`code_agent`。profile `package.json` 先备份 `package.json.bak-dsh169-20261223134625` 再指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.169.tgz`；同一连续 PowerShell 块内删 `node_modules/dsh-orb` 后循环 `pnpm install --no-frozen-lockfile --update-checksums` 最多 3 次：第 1 次 pnpm 退出 `-1073740791`（非零），第 2 次 exit 0，读回 `installed version=0.2.0-dsh.169`；安装版 dist 标记复核通过。`orb-agent-models.json` 备份 `orb-agent-models.json.bak-dsh169-20261223134529`，仅 `overlay.reasoningEffort` 从 `high` 改为 `low`；`overlay.provider/model` 保持用户选的 `opencode-go/deepseek-v4.1-flash`，`background` 保持 `opencode-go/deepseek-v4.1-flash/high`，写后 JSON.parse 通过。APP 仍 1.1.0（未重打，不影响 APP）。
  - **运行实例只读 CIM（未重启）**：`DSH NEXT.exe` PID 27016 命令行含 `app.asar/lib/host.js`，启动 `2026-12-22 14:23:36`，父进程 10092（Electron 外壳，`14:23:34`）；`desktop-next-2026-12-23.0.jsonl` 在 `2026-12-23T01:54:47.939Z` 由 `pid:27016` host.stderr 打印 `dsh-orb: version 0.2.0-dsh.167`，当日仅此一条 version 行；语音 PID 40464 启动 `09:54:50`，helper PID 52360 启动 `13:47:05`（父 27016）。结论：今晨 09:54 为同一宿主进程内插件热重载至 `.167`，host.js 进程自 12-22 14:23:36 未重启；profile 已装 `.169` 但内存宿主仍 `.167`，未加载 `.168`/`.169`，用户重启一次 DSH 即可同时加载 `.167` 语音自愈、`.168` 云常驻桥与 `.169` 修复。纠正旧记录：PID 27016 是 host.js 进程而非 Electron 主壳（主壳 PID 10092）；旧“27016 跑 .165”已被今晨 .167 日志取代。
  - **① CUA 慢根因与修复**：今日实测球 overlay 为 `opencode-go/deepseek-v4.1-flash` + `reasoningEffort: high`，约 877 thinking tokens/步，模型间隙均值 18.8s（最高 32.8s）、工具约 3.2s，每回合只发 1 个 click（107 步/107 回合，约 22s/步）；对比 11:32 `deepseek-account/deepseek-flash` 会话每回合约 4 个工具调用、间隙 4.4s（约 2~3s/步）。`cua_run_code` 漏屏蔽（单次均值 13.9s、失败率高、模型调用 16 次）；截图前后隐藏/恢复悬浮球等 ACK 约 +2s；社区插件 `@eddyskywalker/dsh-chatgpt-subscription` 注入 `progress-updates-nudge`/`runtime-meter`/`deepseek-v41-flash-anchor`/`deepseek-v41-flash-runaway` 等挤占上下文并引向哑巴 `progress_update`。修复：新增 `packages/computer-use/src/batch-actions.ts` 与原生 `act_batch`（1~10 步 click/input_text/hotkey/scroll/drag/wait，校验/坐标映射与 click 一致，整批一个 `guiTurn`、步间默认 120ms，只最终 `recapture` 一次；失败/abort/前台窗口意外变化刹车并返回已完成步数/原因/最终画面）；人设鼓励 2~6 步可预判动作一次 `act_batch`、严禁 `cua_run_code`、进度用普通文本不调 `progress_update`；`postActionWaitMs` 600→400；`ORB_INHERITED_TOOL_ALLOWLIST` 加 `act_batch`（现 28 项）、移除 `progress_update`，`DESKTOP_TOOLS` 加 `act_batch`；`plugin.ts` 末尾 `ctx.tools.guard` 对 `computer-use`/`co-watch` preset 的 `cua_run_code`/`progress_update` 即时拒绝。**残余风险**：`cua_run_code` 由官方 CUA provider 以 `scope.ctx.tools.include` 注入 agent-own 层，`tools.restrict` 只能过滤继承层，无法从请求工具列表删除；profile 根 `cordis.patch.yml` 的 `ui-cua` 仍启用（本轮未改该文件），故“球请求列表彻底无 cua_run_code”尚未实机确认；彻底移除需 profile 禁用 ui-cua 或 CUA provider `agentPreset:false`。
  - **② 球会话降噪与记忆顺序**：`orb.ts` 的 `installSessionNoiseGuard()` 幂等注册 `agent/pre-step`，仅对本球主会话与陪看观察器会话（`CoWatchController.onSessionCreated/onSessionClosed` 回调维护集合）过滤 `decision.messages` 中 `source.kind` 属于 `progress-updates-nudge`/`runtime-meter`/`deepseek-v41-flash-anchor`/`deepseek-v41-flash-runaway`/`repeat-tool-reminder`/`kimi-repeat-breaker` 等社区注入消息；普通主窗口与 code_agent 原样透传，`halt()` 卸载并清集合。`memoryPrefix()` 返回纯快照，`submitPrompt` 改为 `joinUserAndMemory(用户原话, 快照)`（分隔 `MEMORY_SNAPSHOT_SEPARATOR`）——用户真实意图在前、记忆在后防锚点 GOAL 串味；`stripMemoryPrefix/afterSnapshot/recentDigest/mobileSnapshot/flushDiary` 走 `stripMemorySnapshot`，兼容旧“快照在前”格式且不把记忆正文里的假 `[用户刚刚说]` 当用户原话。
  - **③ 陪看/陪玩无反应根因与修复**：过去 48h `co_watch` 0 调用、`co-watch` 会话 0 个——触发词只写看视频类，缺游戏陪伴词，用户“一起/帮我打镜牢”被当纯代打进入 14 分钟长回合；长回合 `isUserBusy` 含 `turnRunning` 饿死 co-watch，`publishWatchRemark` 也在 `turnRunning` 拒发；中间解说 response 标记被下一条 assistant 抹掉折叠隐藏；`progress_update` 只出哑巴工具卡；解析对 `SILENT.`/超 180 字 SAY 直接 invalid 丢弃且无日志；`maxRemarks=30`、`maxSessionCycles=8` 过小；未给观察器选低思考模型；记忆快照串味。修复：`co_watch` 描述与 persona 覆盖视频+游戏陪伴（陪我看/一起看视频/陪我玩/陪我玩会/看我玩/陪我打游戏/一起打游戏→start 持续看屏陪聊、默认不动鼠标；明确帮我打/替我打/代肝才代打，并要求每阶段或每 5~8 步普通文本现场解说；停/别看了→stop）；`isUserBusy` 仅 `voice.speechBusy()`；`yieldForUser` paused 只挂 1s 轻量存活 tick，用户空闲 ≥2.5s 自动 `resume()`，`orb.ts` 在 `finishTurn` 与 `cancelTurnForSpeech` 的 `finally` 都调 `coWatch.resume()`；观察器创建用 `selectModelKeepDefault(..., reasoningEffort:"low")`（失败只记日志）；解析宽容 SILENT 包装/引号/markdown/大小写/尾标点，SAY >140 截到 120 字，仍要求见过 `screen_watch`，短自然口语也接受；`CoWatchStatus`/工具 output schema 加必填 `invalid`，invalid 与异常写限流脱敏日志（前 3 次及之后每 10 次）；预算放宽 4h/1200 次/32 轮每会话/200 旁白/18s 冷却；`onSessionCreated/onSessionClosed` 在创建/轮换/stop/invalidate 成对触发，权限失败/工具表仍 fail-closed。
  - **④ 可见解说与球边字幕泡**：`publishWatchRemark` 主回合中可发布：规范化空白、限 200 字，`block(key,"assistant",clean,false,"set",undefined,undefined,true,true)`（第 8 个 `silent=true` 防 `noteAssistant` 双播，第 9 个独立可选 `forceResponse=true` 常驻可见且不写 `responseKeys`），随后 `voice.speakExternal(clean)` 单次 TTS（`voice.ts` 导出 `speakExternal(text): boolean`，子进程存活且未 muted 时 `link.send speak`），并广播 `{type:"watch-remark", text, at}`。长 computer-use 回合带 tool-call/tool_use 的中间 assistant 文本在写入前预登记 sticky（`isStickyCommentaryMessage`），首帧即 `response:true` 不被下一条 assistant 降级折叠，上限 40，溢出最旧者移出并 `silent=true` 刷新自然折叠，`resetTranscript` 清空。helper 采用**独立透明字幕浮层**（不是塞进 96×96 球窗口）：`src/watch-remark.ts` + `src/overlays.ts` `openRemark()` + `assets/watch-remark.html/.css/.js`、`watch-remark-core.js`、`watch-remark-preload.cjs`，272×120、`showInactive`/`focusable:false`/`skipTaskbar`/`screen-saver`、默认鼠标穿透；仅球折叠态（bounds≤104）显示在球上方 4px，贴顶自动翻下方并夹在工作区；白底深字圆角 12px、13px、最多 3 行 line-clamp；显示 8.5s、悬停暂停计时并临时接收鼠标、移出恢复、点击不聚焦打开面板、Esc 关闭；面板展开时隐藏浮层；`did-finish-load` 15s 内回放最近一条；纳入 cloak 截屏排除。球体 `#ball.ball-remark-active` 只做 1.6s `box-shadow` 呼吸光效，不改宽高/transform/top/left/right/bottom，不动几何与 ball-style。**限制**：面板展开（344×444+）时球边不叠加浮层，依赖 transcript 常驻 response block；真实 Windows hover/click 命中依赖 `setIgnoreMouseEvents(true,{forward:true})` 转发 mousemove，未真机截图验收。
  - **验证基线（2026-12-23 dsh.169 实测）**：`CI=true pnpm typecheck` exit 0、`CI=true pnpm build` exit 0；host 定向 16 文件 **tests 194 / pass 194 / fail 0 / skipped 0**；voice 全包 27 文件 **144 tests / 138 pass / 6 skip / 0 fail**；helper 全包 14 文件 **167 pass / 0 fail**，`node --check`（preload/shell/watch-remark 5 文件）与 helper tsc exit 0；client-settings **28 pass / 0 fail**；bundle 全量 **29 pass / 0 fail**；computer-use `npx vitest run` **36 files / 404 tests：402 pass / 2 fail**——`loader-composition.spec.ts:112` 既有基线 + `uia-real.spec.ts:221` 真机密码桌面 screen_watch 环境型超时（文件与 screen-watch 源码未改，Wave1 worker 13:36 与本次单独重跑均复现，未修）；新增 `batch-actions.spec.ts` 7 项、`orb-noise-filter.test.ts` 8 项、`orb-companion-ux.test.ts` 11 项、`co-watch-controller.test.ts`、`co-watch-runtime.test.ts`、`watch-remark.test.ts` 11 项全过。按新意图更新旧断言（保留等价强度）：co-watch 宽容解析（短平口语为 say、SILENT 包装、长 SAY 截断、仍要求 screen_watch）；runtime.test.ts:1632 带工具调用中间解说 response=true（工具卡仍 undefined）；tool-co-watch 新启动文案含“陪看/陪玩已启动…不抢鼠标”。**不是全仓 `pnpm test` 全绿**。
  - **待用户重启验收/未真机边界**：需用户重启一次 DSH 加载 `.168` 云常驻桥与 `.169`；真机验证 `act_batch` 速度/命中率、请求工具列表是否可见 act_batch 且无 cua_run_code（残余风险见上）、陪看视频/游戏时 `co_watch` 触发、默认不动鼠标、长代打中现场解说/出声与球边字幕泡位置/悬停/点击是否正常、CoreSpeechKit/语音 TTS 播报陪看短句、paused 2.5s 自愈与长回合解说常驻可见；重启后看会话日志确认无 `deepseek-v41-flash-anchor`/`runtime-meter`/`progress-updates-nudge` 等来源进入球/观察器会话（代码与单测已验证 pre-step 过滤）。APP 仍 1.1.0（未重打），本轮不改 `apps/**`。

  - **交付与装机核验**：`packages/bundle/package.json` version 手动由 `0.2.0-dsh.167` 升至 `0.2.0-dsh.168`；根 `CI=true pnpm build` 后 `pnpm --filter dsh-orb run pack` 产出 `D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.168.tgz`，mtime `2026-12-23 11:36:23`、**60,044,464 字节**、SHA-256 `511573E3CB3E3848529706E455BD8FA51EDB80F3F343A8BB91172282E5F91150`；`.165`/`.166`/`.167` tgz 保留未覆盖。解包核对 `package.json` version 为 `0.2.0-dsh.168`，`package/dist/host/index.js` 含 `startCloudRelay`、`writeBallStyle`、`ball-style`、`recoverWedgedChild`、JPEG 支持（`image/jpeg`），`package/cordis.patch.yml` 含 `code_agent` 与 `thresholdRatio: 0.75`（均实测 true）。profile `package.json` 先备份为 `package.json.bak-dsh168-20261223113751`，再指向正斜杠 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.168.tgz`；在**同一连续 PowerShell 块**内删 `node_modules/dsh-orb` 并 `pnpm install --no-frozen-lockfile --update-checksums`（一次成功），输出 `installed version: 0.2.0-dsh.168`；安装版同样实测含上述全部标记。只推 `fork feat/kernel-0.3-migration`，以 `git log -1` / `git ls-remote fork` 为准；未推 `origin`/`private`。只读 CIM：Host 主进程 PID 27016 仍启动于 `2026-12-22 14:23:36.157`，语音子进程 PID 40464（`09:54:50.033`）、Electron helper 主进程 PID 8952（`09:54:49.632`）、原生抓音 PID 6560（`11:08:07.780`）；本任务未重启 DSH。
  - **云常驻桥架构与部署**：VPS `124.220.25.171` 的 systemd `--user` 服务 `alan-bridge.service`：`Restart=always`、`RestartSec=3`、`Linger=yes`，`ActiveState=active`/`SubState=running`，MainPID 2002297（2026-12-23 11:35:19 CST 启动），实测只监听 `127.0.0.1:17390`；VPS 本机 `/health` 200。部署目录 `/var/www/alan/bridge/`：`server.cjs`（重新打包的新单文件，644、166,747 字节、SHA-256 `33e0401d834224f50f2e79b035f376405c6d3d955bd8bdde2c390b41e7fd4fc6`，与本地 `packages/host/relay/dist/alan-bridge.cjs` 一致，dist 被 `.gitignore` 排除不提交）、`config.json`（chmod 600，值不记录）、`avatars/{point,rice,heart,cheer,cheeks,smile}.gif`、`data/history.json`、`data/avatar-image`/`data/avatar-meta.json`、`data/cache/`（附件/音频 LRU，上限 256MB）。本机配置 `D:/dsh-home/dsh-orb/cloud-relay.json` 字段名 `enabled`/`serverUrl`/`wsUrl`/`pcToken`/`caPath`（不写值）。PC 宿主由 `startCloudRelay` 主动 WSS 外连 `/pc-link`（CA+pcToken，重连退避≤10s），不依赖 SSH 隧道；连本地 `/ws` 移动网关做单管道 WS 转发和附件/音频 HTTP 代理，服务端缓存历史/头像/媒体供离线秒开；`hello` 带 `bridge:true,pcOnline`，上线广播 `bridge-status` 并自动 flush 离线留言；`ping` 本地 pong、`sync` 缓存回放并转发。原计划任务 `AlanMobileLocal` 与 `17381` SSH 反向隧道保留作局域网/旧路径兼容（VPS 本地旧隧道 health 仍 200）。
  - **TLS 与网络**：Caddy 配置 `/var/www/alan/config/Caddyfile` 保留原 `alan.evanyuepersonalagent.site` 块，并新增 `https://124.220.25.171` 块（`tls /var/www/alan/config/relay-ip-cert.pem /var/www/alan/config/relay-ip-key.pem`，反代 127.0.0.1:17390）；`alan-caddy` 实测 active。全局 `default_sni 124.220.25.171` 用于修复 Windows Schannel curl 对 IP URL 不发 SNI 导致 Caddy 握手 internal error。Caddyfile 备份 `/var/www/alan/config/Caddyfile.bak-20261223-104846`、`Caddyfile.bak-20261223-105118-pre-sni`。网络边界：非 443 端口公网被拦、域名 SNI 被 RST、IP 443 可用。VPS `/var/www/alan/config/relay-ip-cert.pem`/`relay-ip-key.pem` 是服务器证书/私钥；**CA 私钥只在本机 `D:/dsh-home/dsh-orb/relay-tls/ca.key.pem`，VPS `/var/www/alan/config/ca.key.pem` 已删除（实测不存在）**。公开根证书仅 CERTIFICATE：`packages/host/relay/relay-ca.pem`、`D:/dsh-home/dsh-orb/relay-ca.pem`、APP `entry/src/main/resources/rawfile/relay-ca.pem`。Windows Schannel 对本地自签叶子无公网吊销信息，实测必须带 `--ssl-no-revoke`（绝不加 `-k`）：`curl.exe --noproxy '*' --ssl-no-revoke --cacert D:/dsh-home/dsh-orb/relay-ca.pem ... https://124.220.25.171/health` → HTTP 200 且 JSON 含 `"bridge":true`；无 token `POST /ball-style` → 401。
  - **宿主契约补齐**：`packages/host/src/preferences.ts` 的 `AvatarMime`、`sniffAvatarMime`（JPEG 魔数 `FF D8 FF`）与 `readAvatarMime` 白名单增加 `image/jpeg`；`ProfileStore` 以扩展名无关的 `orb-avatar` 写盘并用 `orb-avatar.json` 记录 MIME，实测 `readAvatar()` JPEG 往返返回 `{bytes, mime:'image/jpeg'}`；`routes.ts` 头像 POST 走 sniff 白名单，web `/avatar` 用 `custom.mime` 返回正确 Content-Type，`index.ts` onAvatarSet custom 走 sniff 后 `writeAvatar` 并 `publishChrome`，JPEG 自定义头像桌面同步闭环。`packages/host/relay/server.ts` 新增鉴权 `POST /ball-style`（Bearer/?token，无 token 401；≤16KiB，非法 JSON/非 plain object 400，仅透传 `palette`/`panelOpacity`/`fontScale`）：在线发送 `{type:'ball-style-set',patch}` 给 PC 并立即 `200 {ok:true,pcOnline:true}`，离线 `200 {ok:false,pcOnline:false,error:'pc-offline'}`；`relay-client.ts` 收到 `ball-style-set` 调 `options.applyBallStyle(patch)`（`index.ts` 传 `writeBallStyle(store.dir,patch)` 同步通知 helper 实时刷新）。`/avatar/image` 兼容 `?id=` 与 `?preset=` 取预置。测试补了 JPEG 识别/读写、web 路由 JPEG、桥在线转发/离线/401/非法请求/大小上限与 `?preset=`。
  - **新功能行为（电脑与 APP）**：电脑球外观 `orb-ball-style.json` 持久化 6 palette（default/ocean/sakura/mint/amber/lavender）+ `panelOpacity` 0.75–1 + `fontScale` 0.9–1.2，写入 clamp、helper 以 rgba alpha 与 CSS 变量实时应用，设置页「悬浮球外观」卡片与 APP 入口共用；服务器头像 `/avatar`、`/avatar/image`、`POST /avatar` 支持 GIF/PNG/WebP/JPEG 同步桌面球。APP 1.1.0 默认候选云 IP（`wss://124.220.25.171/ws`），旧域名迁移替换并保留局域网候选竞速，仅对 `124.220.25.171` 的 WS/HTTP/上传/附件/音频/诊断/头像/电脑球传 `caPath`；`bridge-status`/`pcOnline` 三态提示，电脑离线普通 prompt 入本地 outbox 且 `flushOutbox` 要求 `pcOnline!==false`、上线自动 flush，离线 interject 保留草稿，accepted/error 只匹配已知 clientId。CoreSpeechKit 本地语音输入：权限 MICROPHONE、默认填草稿可编辑、「语音直发」默认关闭并持久化、partial 整段快照替换、取消/切后台/销毁释放。阿岚头像顶栏/助手气泡本地缓存秒显并随 `avatar-changed` 刷新；6 预置与相册压缩上传自定义 JPEG（≤4MiB）调 `POST /avatar`。聊天外观 `ChatLookStore`：浅色/深色/跟随系统（跟随系统当前安全回退浅色）、5 气泡色、壁纸选图/清除/透明度；2×2 桌面卡片 `EntryFormAbility` + `alan_widget` preferences 刷新；APP 外观页有电脑悬浮球配色/透明度/字号入口调 `POST /ball-style`，离线明确提示。
  - **APP 版本与 HAP（磁盘重算）**：`apps/alan-mobile/AppScope/app.json5` 实测 `versionName: 1.1.0`、`versionCode: 1000114`；`hvigor assembleHap --no-daemon` 最终 `BUILD SUCCESSFUL`（APP 定稿后未由本次 release 重编）。主 HAP `apps/alan-mobile/entry/build/default/outputs/default/entry-default-signed.hap` 与别名 `alan-mobile-1.1.0-signed.hap` 均 **1,022,838 字节**、SHA-256 **`9d152d6be86007d1d70e669fa86b09cb05179a00cfcb2d647c548ae7fee38c10`**、mtime `2026-12-23T03:23:04.5198031Z`；扫描 `entry/src` 与 `AppScope` 下 `.ets/.json/.json5`，最新源 `VoiceInputController.ets`/`ChatLookStore.ets` 为 `03:22:50.968–.985Z`，源文件 mtime ≥ HAP 的计数 **0**。2026-12-24 已用 `hdc install -r` 在 Mate 真机上从 `1.0.12` 保留数据覆盖安装成功并 `aa start` 启动验证（`EntryAbility` FOREGROUND、进程存活），**已装机，功能项待用户使用验收**。**旧 1.0.13 HAP 与仓库根 11-26 旧 `alan-mobile-api26-signed.hap` 均已被取代，不要再安装**。（**注意：以上为 dsh.168/1.1.0 当时历史记录，现已过时——当前手机已装 APP 1.1.1 (1000115)，1.1.0 HAP 已被取代、不要再安装，见上方 dsh.171 条目。**）
  - **验证基线（本轮实测）**：`CI=true pnpm typecheck` exit 0；`CI=true pnpm build` exit 0；host 本次定向 14 文件（relay-bridge、relay-client、ball-style、routes、runtime、runtime-mobile、mobile、voice-liveness、preferences、voice、voice-mic、voice-models、voice-download、mobile-audio，`--experimental-transform-types --disable-warning=ExperimentalWarning --test --test-isolation=none --test-force-exit`）**tests 178 / pass 178 / fail 0 / skipped 0**（32.4s）；voice 全包 27 文件 **tests 144 / pass 138 / fail 0 / skipped 6**（~69.7s，6 个既有条件跳过）；helper 全包 13 文件 **tests 156 / pass 156 / fail 0**（~8.0s），另 `node --check packages/helper/assets/shell.js` 与 `node --check packages/helper/preload.cjs` 均 exit 0；`node --test packages/client-settings/tests/section.test.mjs` **28 pass / 0 fail**；bundle 定向 4 文件（compaction-policy/preset-policy/co-watch/install）**22 pass / 0 fail**。未跑全仓 `pnpm test`，computer-use 既有 `loader-composition` 失败未重跑；不声称全仓全绿。
  - **已知待真机项（未连真机，如实写未做真机验收）**：手机离线留言/上线自动 flush、CoreSpeechKit 麦克风权限弹窗与离线模型/识别/直发/后台取消、相册自定义 JPEG 头像上传及电脑球同步、2×2 桌面卡片添加/点击/刷新；聊天外观「跟随系统」当前只安全回退浅色；PC 在线时 `/pc-link` 实际常驻需用户重启 DSH 加载 .168 后才会由 `index.ts` 启动。
- **dsh.167 语音久用失效需重启 DSH 根因修复（2026-12-23 凌晨打包；profile 已安装 `0.2.0-dsh.167`，运行中 DSH 未重启仍跑旧版，需用户重启一次同时加载 dsh.166 八大改动与 dsh.167）**：
  - **交付与装机核验**：`dsh-orb-0.2.0-dsh.167.tgz` mtime `2026-12-23 04:20:52`、60,030,475 字节、SHA-256 `FA245A18307ADED1C714C37DB2F7FD2B4E59FC106E3F8FE352AE449735F4008E`；解包校验 `version=0.2.0-dsh.167`，`cordis.patch.yml` 仍含 `tool-code-agent` 与 `thresholdRatio: 0.75`。profile `package.json` 指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.167.tgz`，`node_modules/dsh-orb/package.json` 实测 `version=0.2.0-dsh.167`；安装版 `dist/voice/child.js` SHA-256 `989C78FCE4DE597C1461224DDCB696D18D21FBF0A6E1037DDF5EB91F263047AD`、`dist/host/index.js` SHA-256 `143909B5ABC8B53869CA7ED34D6525546B310F36DCF1E3D058B1212F6BDF4EBA` 均与解包核验件一致，`node --check` 两者 exit 0。child 含 `PlaybackReceipts`、`endPlayback`、`MIC_SLOW_RETRY_MS=15e3`、`MIC_DENIED_RETRY_MS=3e4`、`MIC_LAUNCH_EXIT_WAIT_MS=800`、`PLAYBACK_RECEIPTS_LIMIT=128`、`handleCpalSilence`、`scheduleRelaunch`、`retireCapture`、`CLOSE_KILL_MS=500`、`onExit` 及慢重试/抓音关闭日志；host dist 含 `playback-watchdog`、`MIC_REOPEN_AFTER_MS=5e3`、`MIC_HEAL_ATTEMPTS=3`、`SELF_HEAL_COOLDOWN_MS=45e3`、`STOPPING_TIMEOUT_MS=15e3`、`AGENT_BUSY_GRACE_MS=3e3`、`playbackDeadlineMs`、`recoverWedgedChild`、`isTurnRunning` 及 `dsh-orb: playback stuck id=`、`dsh-orb: microphone closed while listening is wanted…`、`dsh-orb: microphone still closed after …`、`dsh-orb: clearing stale stopping latch after …`、`dsh-orb: voice agentBusy reconciled …` 等 warn 文本。`.165`/`.166` tgz SHA-256/mtime 与装机前基线一致（`.166` `35CB619D…`、`.165` `E6971CA1…`）。
  - **① 播放 `playback end` 回执丢失 → `queue.playing`/`bodyBusy` 永久卡死**：`packages/voice/src/child.ts` 的 `createStreamPlayer` 尾帧先把 `finished=true` 再 `setImmediate` 异步 `onEnded(false)`；间隙内 `stopSpeak` 先 bump `speakToken` 再调 `player.stop()`（对已 finished 的 player 是 no-op），随后 `onEnded(false)` 到外层 `speakWithQwen.finish(false)` 时因 `token!==this.speakToken && !stopped` 直接 return，不发 `playback end`（`playPcm`/custom/local 同类隐患）。`voice-debug.log` 02:16:45 实证：`v2` 派发 16ms 后 utterance 打断，此后再无 `playback-end` → 宿主 `queue.playing` 永久停在 v2、`bodyBusy` 永为 true，后续句全进 held，`listenMode` 进不了 wake。**修法**：child 新增有界 `PlaybackReceipts`（最近 128 id）与 `Engine.endPlayback(id, stopped)`，先 claim 再发终态 end，每个受理/开始的 id 恰好一次，覆盖自然播完、打断、新句顶替、token 已变、`setImmediate` 排空窗口、player 异常/无输出设备；`stopSpeak()` 同步 finalize armed/player 状态；token 不匹配只抑制迟到音频/start，不再吞终态回执，late callbacks 由账本去重；Qwen/local/custom 共用 armed `finish(stopped)`；local `ttsWait` 取消即删。宿主 `VoiceController` 新增播放硬超时 `playbackDeadlineMs(textLength)=min(180000, max(45000, 25000+700×len))`（下限 45s、60 字 67s、上限 180s），`poll()` 超时后 warn `dsh-orb: playback stuck id=… chars=… elapsed=…ms limit=…ms; releasing queue`（不含正文）、向当前 link 发 `{type:'stop-speak', id}`、`apply({type:'playback-ended', id})` 清 playing/释放 `bodyBusy` 并推进下一句；迟到真实 end 因 id 不符被忽略，不重复消费。
  - **② 抓音/收音自锁（永远打不开麦）**：`listenMode` 在 `micOpen=false` 时返 off → 宿主 `pushListen` 把 mode 改 off 只发一次 listen，之后双方 mode/device 不再变，`pushListen(false)` 被去重不再发；宿主 250ms `poll()` 只做 `stepIdle`，不检查 `deviceWanted && micOpen===false`。子进程 `checkMic` 的 `stallRestarts` 满 3 次后永久 `stopMic` 并停 `micWatch`；`cpal` `onFailure` 直接 return 不重试；回退 cpal 时 `forceNative=true` 使运行期静音检测永不切回，且只认 `===0` 精确零，peak=0.0003 被 `toFixed(3)` 打成 0.000 漏检；`NativeCapture.close` 只 `stdin.end` 不 kill、不等退出就拉新进程抢设备失败，连锁退回哑 cpal；旧 capture 迟到回调还会误关新 capture。**修法（宿主）**：`live && micEnabled() && deviceWanted() && !micOpen` 持续 `MIC_REOPEN_AFTER_MS=5000ms` 先强制 `pushListen(true)` 重开抓音（每 5s 一次，warn `dsh-orb: microphone closed while listening is wanted; re-requesting listen (attempt N/3)`）；`MIC_HEAL_ATTEMPTS=3` 次仍 closed 则 `recoverWedgedChild('mic-not-opening')` 自动重启语音子进程生命周期，保留 pinned/持久化 voice/tts/micEnabled/questionOpen/silent/seen 等用户期望状态，清掉旧 link/播放队列/定时器/stopping/muted 等残留后重新 configure+强制 listen；`SELF_HEAL_COOLDOWN_MS=45000` 内只做慢强制 listen，不反复 fork；micEnabled=false 永不触发。**修法（子进程）**：`micGen` 代次隔离 + `capture===source` 使旧 capture 迟到 `onPcm/onReady/onFailure` 失效；`stallRestarts>=3` 不再放弃，只去重发一次 `mic open:false` 并保留 micWatch，`micWanted` 时按 `MIC_SLOW_RETRY_MS=15000` 持续退避慢重试，恢复供流清 `stallRestarts/captureFailures`；拒权按 `MIC_DENIED_RETRY_MS=30000` 慢探测；cpal 静音判定改 `peak < MIC_SILENT_PEAK`（0.002，0.0003 被正确判静音），不再被 `forceNative` 阻断切回 native，运行时按退避 `handleCpalSilence`/`scheduleRelaunch`/`retireCapture` 持续重试；`switchMic` 等旧 `NativeCapture` 退出至多 `MIC_LAUNCH_EXIT_WAIT_MS=800`，`launchPending` 去重防重复 listen 取消启动；`NativeCapture.close()` 守卫 `stdin.end`，500ms（`CLOSE_KILL_MS`）内未退出则 unref kill 强制结束，exit/close 只回调一次 `onExit` 并清定时器/readline。
  - **③ `stopping`/`muted`/`agentBusy` 状态锁残留**：`stopping`/`muted` 在 `prepareNewTurn`/`interject`/`dismiss` 置 true 后只靠 `endTurn` 或特定失败回调清除；异常中止、丢 `turn end` 或 `halt` 时永久 true → `listen.ts:75` 的 `input.stopping` 使 `listenMode` 恒 `'off'`，`muted` 禁 TTS，连 `setMicEnabled` 开关也救不了；`orb.ts` 的 `halt()` 也未复位 `turnRunning`。**修法**：所有 `stopping` 写入统一走 `setStopping()` 并记录 `stoppingSince`；`STOPPING_TIMEOUT_MS=15000` 到期由 `poll()` 自动复位 `stopping`（不在真实回合时一并清 `muted`，warn `dsh-orb: clearing stale stopping latch after …ms; restoring listening`）并 `pushListen(false)` 恢复 listen；`AGENT_BUSY_GRACE_MS=3000` 用宿主真实 `isTurnRunning` 对账 `agentBusy`，持续不匹配超 3s 即对齐，真实空闲时同时清 `stopping/muted`（warn `dsh-orb: voice agentBusy reconciled …`）；`haltSpeech()` 在无运行回合时清 muted/stopping（真实回合进行中仍保留旧停止语义，由 endTurn/15s 超时/3s 对账兜底）；`beginTurn`/`clearSession`/`close`/`fresh` 正确复位锁；`setMicEnabled(true)`/`applySettings` 先 `expireStopping()` 再 pushListen。`orb.ts` 向 `VoiceController` 注入 `isTurnRunning: () => this.turnRunning`，`halt()` 在 `stopWatch()` 后置 `turnRunning=false`，`voice.close()` 清语音 `agentBusy/stopping/muted`；dsh.166 的 helper/turnSource/prompt-ack/attachments/compaction 逻辑保持不变。
  - **测试与产物基线（本轮实测）**：`CI=true pnpm typecheck` exit 0；`CI=true pnpm build` exit 0；voice 27 文件 **tests 144 / pass 138 / fail 0 / skipped 6**（~67.2s；dsh.166 为 25 文件 125 pass/6 skip，新增 13 项通过）；host 7 个定向文件（voice、voice-mic、voice-liveness、runtime、runtime-mobile、mobile、routes）**tests 135 / pass 135 / fail 0 / skipped 0**（~27.7s，新增 `voice-liveness.test.ts` 11 项与 runtime halt 复位回归）；`node --check packages/helper/assets/shell.js` exit 0（本次未改 helper）。未重跑全仓 `pnpm test`，不声称全仓全绿。
  - **残余风险与验收边界**：播放硬超时上限 180s 对极长单句是存活兜底，超 180s 的合法单句可能被截断并丢弃余下文本；麦克风永久故障时每 45s 冷却才再重启一次子进程（其间每 5s 慢强制 listen）；真实回合进行中的 `haltSpeech` 仍保留 stopping/muted 到 endTurn/15s 超时/3s 对账，这是既有停止语义测试要求。**已装 profile 未重启，等用户重启一次后按 §7 实测长时间使用自愈与新增 `dsh-orb:` warn 日志；本次未改 APP/HAP 源码（HAP mtime 2026-12-23 03:00:48 仍晚于最新 .ets 02:51:32，SHA-256 未变）。**

- **dsh.166 综合批次（2026-12-23 凌晨打包；profile 已安装 `0.2.0-dsh.166`，但运行中 DSH 尚未重启、仍跑 dsh.165，需用户自行重启后生效）**：
  - **交付与装机核验**：tgz `dsh-orb-0.2.0-dsh.166.tgz` mtime `2026-12-23 03:37:25`、大小 60,024,844 字节；profile `package.json` 指向 `file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.166.tgz`，`node_modules/dsh-orb/package.json` 实测 `version=0.2.0-dsh.166`，bundle version 也是 dsh.166。安装版 `cordis.patch.yml` 含 `tool-code-agent`（1 处）、无 `tool-read-feed`，球 preset `thresholdRatio: 0.75`/`maxTokens: 65536`（无 0.2）；`dist/helper/assets/attachments.js` 已在包内；安装版 `shell.js` 有 `onPromptAck`/`unackedPrompts`，`dist/helper/lib/main.js` 与 `preload.cjs` 有 `prompt-ack`/`onPromptAck` 桥接；host dist 有 `mic-state`/`prompt-ack`/`dataBase64`/`compaction/end`；`dist/voice/child.js` 有 `mic-mute`/`vadThreshold`；从 profile 用 `createRequire.resolve` 能解析 `dsh-orb/computer-use/code-agent` 与 `dsh-orb/computer-use/code-agent-registry` 到存在文件。只读 CIM 实测 Host 主进程 PID 27016（`host.js`）启动于 `2026-12-22 14:23:36`，语音 child PID 3304 与 Electron helper PID 37140 启动于 `2026-12-22 14:23:48`，全部早于 03:37 装机，故内存仍是 dsh.165；**不要写已加载 dsh.166，也不要替用户重启**。本批代码/测试/文档提交父 `3df5ecc`，只推 `fork feat/kernel-0.3-migration`，`origin`/`private` 未推。
  - **① 手机对话同步到悬浮窗（不强弹窗）**：`orb.ts` 把手机来源 user/assistant 块（含流式）、`block-drop`/`turn`/`status` 实时推 helper socket，重连 `accept()` 回放含手机消息（helper 重放走 `forHelper()` 带附件视图）；手机回合不向 helper 发会触发展开的 `voice-hold`/`question`/`agents`；helper `setRunning()` 不再调 `showWorkPanel()` 自动展开（只有本地面板发送和语音 prompt 展示面板）；`notice` 仍不上手机；手机端每事件只收一份；`turnSource` 改为 `beginTurn` 捕获、按回合隔离，手机回合 `voice.setSilent(true)`（PC 音量 0 仍镜像手机到手机端）不被排队指令串改。`mobile.test.ts`/`runtime-mobile.test.ts` 覆盖。
  - **② 手机 `interject` 与连接/握手提速（协议保持 `3`）**：`mobile.ts` 支持 `{type:'interject', text, clientId?, attachments?: string[]}`（附件为 `/upload` id），与 `prompt` 底层同为取消旧轮+等 `turn/end` 接管起新 mobile 来源回合；带 `clientId` 回执成功 `accepted(clientId)`，失败 `error(clientId,message)` 与 `block-drop`/`status`，失败不再误发 `accepted`。`MOBILE_MAX_MESSAGE_BYTES` 16KiB→**64KiB**（修 8000 中文超 16KiB 被断）；WS 接受即发 `hello`，加 1000ms TTL/版本快照缓存、同 socket 500ms 重复 `sync` 合并，避免重连瞬间重复全量快照构建；`ping` 即回 `{type:'pong', at}`，`/health` 仍即时 `{ok:true,protocol:3}`。
  - **③ 麦克风收音开关 `micEnabled` 与抗噪**：新增 `micEnabled`（默认 true）只切收音不关 TTS。`VoiceController.micEnabled()`/`setMicEnabled()`（持久化经 `persistMicEnabled` → `store.setVoice` 写回 `orb-voice.json`；设置页 `POST /.dsh-orb/voice` 合并保留 `micEnabled`）：关麦丢弃关麦期间 PCM（child `mic-mute` 在 `ring`/KWS/VAD/meter 前丢帧、复位 VAD/KWS、清 pending、中止在途云 ASR）、`listenMode()` 稳定 `'off'`，迟到旧 `speechId` ASR 经 `discardedSpeechIds` 丢弃，`setPinned`/turn end/idle poll/`setVoiceEnabled` 都不能偷偷重开麦；开麦按当前 pinned/busy 合理恢复 wake/command/interject。手机回合期间 `mobileQuiet()` 抑制 PC 麦克风聆听（根因：手机回合 `silent` 播放音量 0使 AEC 参考信号弱，PC 麦保持 interject 会把手机外放/环境声录进去），回合结束恢复 wake。球上 `#voice-toggle` 改 28×28，收起 96×96 窗内占 `[66,94)`，四方向镜像均距边 ≥2px 不裁切；点击发 `set-mic` 切收音（不再切 command 模式），收 `mic-state` 显正常/斜杠麦（docked 6px 边条仍隐藏）；右键新增「麦克风收音」勾选，原语音项改名「语音总开关（唤醒 / 输入 / 播报）」。
    抗噪根因与三层修复：原 child VAD 硬编码 `threshold:0.5, minSpeechDuration:0.25` 无 RMS 门 + 云 ASR（`asrSilenceMs:1000`）对噪声幻觉短句（日记曾混入“啊，我牛哥”等） + dsh.165 无播报态直接插话不要求唤醒词 → 一点动静就插话开轮写日记。现 `vadThreshold` 默认 **0.6**（0.3–0.95，传 sherpa `sileroVad.threshold`）、`minSpeechMs` 默认 **500**、`minSpeechRms` 默认 **0.008**；新增 `packages/voice/src/noise.ts`，在 child `finishDecode` 与 host `onUtterance` 双重过滤空/纯标点/纯语气 filler/过短低 RMS 碎片，同时 `isProtectedShortUtterance`（显式短指令表+动作动词前缀 2~6 字+短情绪表达）与停止/退下/插话关键词豁免时长/RMS；`fromWake` 让 `阿岚开灯` 剥前缀后跳过声学门槛但仍查 filler（`阿岚啊` 仍拒）；`isSubstantiveInstruction` 放行保护短指令与短情绪表达但拦纯语气。**已知边界**：`minSpeechMs` 是 ASR 后最终闸，极短非保护噪声段仍可能上传一次云 ASR 但不成为回合/插话/日记；真机声学效果待用户实测。当前 `orb-voice.json` 实测 `micEnabled:true, vadThreshold:0.6, minSpeechMs:500, minSpeechRms:0.008`，保留 `wakeThreshold:0.35`/`wakeScore:1.2`，全部 `*Key` 字段未变。
  - **④ 悬浮窗输入附件/拖拽/粘贴/本地路径**：新增 `packages/helper/assets/attachments.js`（被 `shell.js` 顶部 ES module 静态 import，`floating.html` 只加载 `type="module"` 的 `shell.js`，CSP 允许 self，`img-src` 增 `blob:` 用于本地缩略图；已确认进安装包 `dist/helper/assets/attachments.js`）。支持：附件预览条（图片缩略图 objectURL 用后 revoke、文件 chip+大小、单删、错误条）、面板与球上文件拖入高亮 drop（不干扰窗口鼠标拖拽）、`paste` 处理剪贴板图片/截图/文件（截图名 `截图-YYYYMMDD-HHmmss.png`）、本地路径/`file://` IPC 检查存在且普通文件后读入（不存在则按普通文本粘贴，`https://` 网页 URL 仍普通文本）、`📎` 调主进程 `dialog.showOpenDialog`（multiSelections）读文件；允许空文字纯附件发送；用户气泡 `.user-attachments` 附件卡。统一三层上限：单文件 24MiB、≤9 个、**总量 32MiB**（`orb.ts`、`main.ts` 的 `checkOutgoingPrompt` 与 renderer 一致）。host 导出 `createHelperLineFramer` O(n) 增量分帧（`parts.join` 只在整行一次），帧上限 64Mi 字符，超帧进入丢弃态到换行只报一次 status **不 destroy socket**（避免 helper 因断连 `app.quit()` 退出丢草稿）。helper `prompt` 带 `clientId`、宿主回 `prompt-ack {clientId, ok, message?}`（无 `clientId` 旧路径兼容不发 ack），失败时 `shell.js` 把原文与新输入合并不丢新字、恢复附件缩略图并聚焦。文件在宿主走 `prepareAttachments`：图片进模型 image parts + 附件库，文件存附件库并落 `workspace/inbox` 给真实路径文本。
  - **⑤ 恢复 `code_agent` 与前台秘书模型**：bundle `cordis.patch.yml` 恢复 `- id: tool-code-agent`（`dsh-orb/computer-use/code-agent`），app 级 `orb-code-agent-registry` 保留；bundle `package.json` `exports` 原本就有 `./computer-use/code-agent` 与 `./computer-use/code-agent-registry`（已从 profile `createRequire.resolve` 成功）。`ORB_INHERITED_TOOL_ALLOWLIST` 加回 `code_agent`/`code_agent_status`/`code_agent_stop` → **26 项**；`CO_WATCH_TOOL_ALLOWLIST` 仍 `['screen_watch']`，`restrictBallAgentTools` 仍只用 `tools.getAll(agent)`。`read_feed`/`long_wait`/`apply_patch` 等未恢复（`long_wait` 等仍受 `legacyTools` 默认 false 控制）。`policy.ts` 与 bundle 人设统一：前台是秘书（computer use/UIA 桌面操作、小事、实时交互、快速问答、查后台进度自己做；禁手写 `cua_run_code`），调研/深入查资料/写项目/跨文件开发/构建测试/安装/报告交付物**主动非阻塞**派 `code_agent`（参数 `task`、`cwd` 显式真实目录如 `D:/dsh-home/dsh_orb`、`session_id` 仅同成果续作）；同一调用方多后台并行、不挤占其它后台任务、派完一句话告知用户**绝不念 session id**、不轮询空等、完成通知回来先核验产物再简短汇报（语音 ≤2 句）。
    代码核查：并发按 `Map<callerId, Map<sessionId, Delegation>>`、每委托独立 watch/AbortController、registry 按 worker sessionId 存槽，补了 3 个并行/续作/停止隔离回归测试；`code_agent` 工具接受后立即返回不等 worker 跑完；`holdsPrompt` 只管 worker inbox 不锁前台用户消息；worker 为 `standard` preset（有 pwsh/fs/web_search/web_fetch，也有 subagent 但 `BACKGROUND_ROLE` 明确禁止再委派）；worker 新建会话模型读 `orbCodeAgentModel.currentSelection()` = `store.models().background`（即 `orb-agent-models.json` 的 `background` 轨，现已改官方 `deepseek-account/deepseek-flash`；`overlay` pin 不直接进 worker）；请求失败时没有自动换 provider 回退。**已知安全边界（诚实列为残余风险）**：`code-agent-unattended.ts` 仍对 worker `approval/request` 自动 `allowed-once` 以保证后台任务不卡审批；本轮在 `BACKGROUND_ROLE` 加入硬规则禁止读取/外传密钥凭据、破坏性批量删除/格式化/改注册表/关机、外传私人文件、未经授权装系统驱动/服务，并配测试断言，但未改成按命令风险白名单拦截审批。
  - **⑥ 上下文放宽到 1M 安全输入上限**：根因是双层阈值都太低——球 preset `thresholdRatio:0.2`（按 1M 窗口在 **209,715** tokens 触发），且 profile 根级 `compaction-basic` `modelPolicies` 对 `deepseek-flash` 设了 `0.5`（**524,288** 触发）作为无 scope 监听同样作用于球会话。现 preset 与 profile 根级都已对齐 `thresholdRatio:0.75, retainRatio:0.12, headroomTokens:0, maxTokens:65536` + `modelPolicies` `deepseek-account/deepseek-flash` 0.75。安装版 `dsh-compaction-basic` 0.3.0-rc.3 源码确认公式 `thresholdTokens = floor(min(W×thresholdRatio, W−O−headroomTokens))`、`retainTokens = floor((W−O)×retainRatio)`、`maxTokens` 独立决定摘要输出上限；W=1,048,576、O=256,000 时触发 **786,432**（比 W−O=792,576 低 6,144），保留 95,109；小窗口算例 W=262,144、O=32,768 触发 **196,608**（安全封顶在 W−O 内）。双监听安全已源码核实：`agent/pre-step` 是 **waterfall 串行**链，两层都 `await compactIfNeeded` 后 `next()`，锁是持久日志 `compaction/start`/`compaction/end`，先压者降到阈值下后后压者重测直接返回，不会并发压两次。pruner `thresholdChars` 从 8192 提到 **65536**（`headChars:49152, tailChars:8192`，单条工具输出码点超 64K 才裁中段，普通 UIA 树/网页/调研文不再被砍成 5KB）。配置用安装版 `BasicCompactionEngine.Config` 实测校验通过。`client-settings/client.js` 模型 pin 核查确认原本只有 select `onChange` 发 POST，无初始化自动写 pin；已加同值 no-op 守卫（`section.test.mjs` 25 过）。
  - **⑦ 记忆与“变傻”治理**：已查根因——`orb-agent-models.json` 于 12-22 14:48 被显式选择路径（右键/设置页下拉/直接调用 `set-overlay`）写入了 `opencode-go/deepseek-v4.1-flash` pin（核查确认代码不存在 fallback/目录刷新自动写 pin 的路径），导致会话在 `deepseek-flash`/`k3.2-flash`/`deepseek-v4.1-flash` 间切并出现 `NGHTTP2_ENHANCE_YOUR_CALM` 与 `ECONNREFUSED 127.0.0.1:7890` 报错；请求失败时当前代码无自动换 provider 回退。现已在 profile 备份后把 `overlay` 和 `background` 两轨显式改为官方 `deepseek-account/deepseek-flash`（W=1M，历史会话实测 0 错误）；profile `agent-default-model` 仍是 `kimi-code/k3.2-flash`（未动）。
    代码修复：`recentDigest()` 标签由用户视角 `我：`/`你：` 改为无歧义 `他：`（用户）/`阿岚：`（助手），`chat-mode.ts` 兼容新旧行首标签；`short.md` 时间戳改本地时间（原 `toISOString()` 慢 8 小时）；`state.md` 注入保留所属小节语境不产孤儿 bullet；过滤无日期开发实现备注行；放宽记忆预算：`MEMORY_INJECT_MAX` 4400→**9000**、`MEMORY_TOPIC_BUDGET` 2600→**3600**（`TOPIC_MAX_LINES` 150→**80**）、`state.md` 1000→**1400**、`short.md` 560→**1800**（未决 ≤900、最近节选 ≤1100 双保底不再挤掉近期对话）、`people.md` 420→**900**，模板与 `memory-lint` 阈值同步；`compaction/end`（已核实安装版事件名就是 `compaction/end`，手动 `/compact` 同事件）清空 `lastMemoryInjected` 使下一轮重投完整记忆块；确认 DSH `dsh-agent-instructions` 会把工作区 `AGENTS.md` 装入持久基线导致与 `memoryPrefix` 重复注入，`syncMemory()`/`syncChatMode()` 改为只摘除 `AGENTS.md` 中的旧记忆标记块、保留 `dsh-orb-chat` 人设块，实时记忆统一走 `memoryPrefix`（首轮/变化/每 8 轮/压缩后给全文，中间轮给指针）。
    磁盘用户数据最小清理（全部先备份到 `D:/dsh/.scratch/polish-backup-20261223-032718`，8 个文件 sha256 与原件一致，未放进 `memory/archive`；备份保留原目录层级：`dsh-home/dsh_orb/AGENTS.md`、`memory/{diary,MEMORY,short,state}.md`、`dsh-home/profiles/desktop/{cordis.patch.yml,orb-agent-models.json,orb-voice.json}`）：`AGENTS.md` 6429→2137 字符（旧记忆块已摘，人设块逐字未变）；`MEMORY.md` 51→50 行（顶部维护上限改 80 行/约 3600 字、11-10“未经明确指令不许派 code_agent”旧规替换为 12-23 前台秘书规则并带来源、删开发备注行、`语音 Bella` 更正为实际 `语音 Cherry`）；`state.md` 顶部改 1400 字上限、`手机通道` 过期“503/语音通知没装到手机”改为当前真实状态（手机 APP 在用、语音与后台通知已装、公网受备案 SNI 限制走可通地址）；`short.md` 仅节选小节 17 行行首标签改 `他：`/`阿岚：`；`diary.md` 仅删 1 行明确噪声 `2026-12-21 他：啊，我牛哥。`。**未删改原始会话 jsonl 与 archive**。`memory-lint` 当前实测 exit 0：`0 ERROR / 1 WARN`（WARN 是既有 `MEMORY.md [source-missing]`：最近 3 条中 1 条旧游戏条目缺来源，没有编造来源补写）；`renderMemoryBlock` 实测输出 5139 字符，含新秘书规则、不含旧禁派与过期 503。残余边界：本轮若 pre-step 压缩发生在当前消息算完 `pendingMemoryPrefix` 之后，当前这一请求可能只带指针、下一轮补全。
  - **⑧ 鸿蒙 APP（`apps/alan-mobile`）1.0.13**：`AppScope/app.json5` 版本 `1.0.12/1000112` → **`1.0.13`/`1000113`**，协议保持 `3`。新增 `ChatCacheStore.ets`：按 sessionId 缓存最近 200 条消息到 `context.filesDir` JSON（循环 `writeSync` 直到写满字节、`finally closeSync`，`tmp`→rename 失败走 `.bak` 备份替换+失败回滚+bak 兜底读），草稿/`lastGoodEndpoint`/outbox 存 preferences（草稿 ≤20,000 字、outbox ≤50 条），不缓存图片/音频字节（图片靠 `Attachments` 本地磁盘缓存离线命中）。`aboutToAppear` 先恢复缓存/草稿/outbox 再 `connect()`（冷启动离线立即显示历史），300ms 防抖落盘、切后台/退出 flush；`hello` 按 key 合并不清空闪屏、session 变化切对应缓存不混会话。`OrbClient` 重构为单实例多候选：顺序 lastGood（仅在主/备配置内）→主→备，首选立即连、700ms 后错峰并发第二候选，单次超时 3500ms（原 10s），落选/迟到回调独立 socket+attemptId 隔离关闭不影响胜者；退避 0.5/1/2/4 最高 5s（原最高 15s）；`reconnectNow(force=false)` 已健康连接时 no-op（设置里立即重连已连接时禁用）；20s `ping` 心跳、50s 无消息判死重连、`sync()` 节流 2s、回前台立即重连；`activeEndpoint()` 同步给 `Uploader`/`Attachments`/`VoicePlayer`（地址未变不重停/清缓存）；`Diagnose` `/health` 超时 3500ms。UI：IP/Token 移入连接设置弹层（Token 遮罩）+顶部状态 pill（未连接点按立即重连）；运行中显示「打断插入」（发 `interject`）与「停止」双按钮；乐观气泡 + `accepted(clientId)`/`error(clientId)`/`block-drop` 幂等（不重复恢复草稿、不清用户等待期新输入；outbox `queued` 绝不参与快照匹配防止历史同文“继续”误吞，`sending` 只匹配发送基线之后新出现的 server user block，重复 `hello` 不重发；普通文本离线入 outbox 连上 FIFO 自动发，离线 `interject` 不排队把文字留输入框）；长按复制、上翻不强拉到底+回到底部、`status` 顶部短暂提示节流、`notice` 不进手机记录、手机播报与后台通知保留。
    签名 HAP：`D:/dsh/dsh-orb-cordis/apps/alan-mobile/entry/build/default/outputs/default/entry-default-signed.hap`（同目录别名 `alan-mobile-1.0.13-signed.hap` 已核对 sha256 与主文件一致），实测主文件大小 **717,530** 字节、SHA-256 **`72f558f1fdb148ca0aa852ce64273bfc83aa55294e34d59926144dfee277390b`**、mtime `2026-12-23 03:00:48` 晚于最新 `.ets` 源文件 `Index.ets` mtime `02:51:32`；hvigor `assembleHap --no-daemon` `BUILD SUCCESSFUL`（ArkTS 0 error、SignHap 通过）。`hdc list targets` 为 `[Empty]` → **未装到手机、未做真机运行验收**；用户需通过 USB/无线 hdc 或 DevEco/文件安装该签名 HAP 后真机验收；仓库根 11-26 的旧 `alan-mobile-api26-signed.hap` 是历史旧包不要用错。
  - **验证基线（2026-12-23）**：`CI=true pnpm typecheck` exit 0、`CI=true pnpm build` exit 0、`node --check`（shell/attachments/preload）exit 0；host 11 个定向文件 **184 pass / 0 fail**，`send-to-phone` **5/5**；voice 25 文件 **125 pass / 0 fail / 6 skip**（6 个为既有条件跳过）；helper **148 pass / 0 fail**；bundle 定向 4 文件 **22 pass / 0 fail**；client-settings **25 pass / 0 fail**；computer-use 全包 vitest **396 pass / 1 fail**（唯一失败 `tests/loader-composition.spec.ts:112` 旧 Loader `ctx.tools` undefined 契约，远低于 dsh.146 基线 71 失败；`code-agent.spec` 37/37、`tool-allowlist` 7/7、`preset.spec` 7/7 全过）。**仍不得声称全仓 `pnpm test` 全绿**（还有这个既有 `loader-composition` 失败）。

- **Windows 全双工（goal `goal-1d68798c-065c-47dc-95b1-f6e578eacc1e`，2026-12-19 建立）**：最终体验是播放中持续听、插话能停语音并取消/改派旧任务、听说看执行并行。不要把已有的 AEC + barge-in 当成已完成。`docs/15-full-duplex.md` 记录真实基线、M0–M4 路线和验收；先做统一时间线与延迟测量，再做部分 ASR、意图仲裁和工具取消。Freefall 只作参照，WGC 本机不可用，继续用 DXGI；Live 云模型不是第一阶段依赖。
- **M0 观测已装 `0.2.0-dsh.146`**：`speechId` 已从 VAD/停播/ASR 贯通到宿主与 Orb 的取消/新轮；显式创建 `%TEMP%/dsh-orb-voice-trace.on` 后写无正文 JSONL，`packages/voice/scripts/trace-report.mjs` 出五段 P50/P95。另修复语音子进程退出时 stdin `EPIPE` 未捕获。类型检查、build、pack 通过；非手机/WebSocket 的 610 项 + 手机 11 项全过（去重后 621 项），computer-use 仍有旧内核测试契约的 71 个既有失败，不能声称全仓库全绿。待 DSH 重启后采真实语音基线。
- **M1 第一块已装 `0.2.0-dsh.147`**：`VoiceController.voiceTurn` 对齐 Orb epoch；只有关键词 `barge-in` 能提前取消，VAD 仍只停播。`cancelTurnForSpeech()` 按 epoch 复用取消，最终识别不重复取消，过期插话直接丢弃；旧轮 `turn/end` 仍隔开新轮。仲裁 10 例、去重后 625 项相关测试全过，build/pack/install 完成，未自动重启。真实语音基线和「停」快速语义、部分 ASR、工具取消仍未做。
- **「停」快速通道已装 `0.2.0-dsh.148`**：KWS 新增 6 个停止词的独立 `stop` 标签（真实词表 6/6），子进程发 `stop-intent`，宿主按 `speechId` 吞掉迟到文本，防止停止句再开新轮。停止按钮/退下也复用 epoch 取消；仲裁 11 例、去重后 628 项相关测试全过。真实声学命中/误触发、部分 ASR 和工具取消仍未做；不能把这条声学通道说成部分 ASR。
- **真正的部分 ASR 已装 `0.2.0-dsh.149`**：新增本地 streaming Zipformer 14M int8（Apache-2.0，模型与 revision 见 `D:\dsh-home\speech-to-text\streaming-zipformer-zh-14M\SOURCE.md`），无需云 Workspace ID。官方 WAV 先出 partial 后出一次 final；`online-child.test.ts` 证明 partial 与原 utterance 共享 VAD speechId。部分文本仅做停止候选，新指令仍由原整段 ASR 决定；`isExplicitStop` 不允许「停车场」误停。部分停止有 250ms 撤回窗（`停 → 停车场` 负例通过），去重后 635 项相关测试全过，build/pack/install 完成，未自动重启。真实语音基线、附和/背景仲裁和工具取消仍未做。
- **附和语义仲裁已装 `0.2.0-dsh.150`**：普通 VAD 停播交给宿主 200ms 语义窗，关键词/停止仍快速。最终短附和不停播、不取消、不发新轮；部分「嗯」只暂缓，后续「嗯打开记事本」仍按 command。旧 epoch 定时器不得打断新轮。去重后 638 项相关测试全过，build/pack/install 完成，未自动重启。真实麦克风误触发、背景谈话高级判定与工具取消仍待做。
- **UIA 取消已装 `0.2.0-dsh.151`**：`ui_tree` / `ui_act` 接收 Agent AbortSignal；排队取消不再启动，执行中取消杀 UIA 助手并阻断后续排队。返回 `aborted` + `completionUnknown`，明确 COM 动作可能已完成，必须重读窗口，不能当成回滚。UIA 16 例与去重后 638 项相关测试全过，build/pack/install 完成，未自动重启。真实取消时延和其他 HID 路径仍待做。
- **HID 预取消守卫已装 `0.2.0-dsh.152`**：点击/文字/滚动/热键/长按/拖拽在入口先查 AbortSignal，已取消时不再移动指针、切前台或按键；中途取消仍 finally 松键。`screen_watch` 轮询也直接响应 exec.signal。UIA/Windows 45 例与去重后 638 项相关测试全过，build/pack/install 完成，未自动重启。真实连续操作与取消时延仍待实测。
- **UIA 原生密码过滤已装 `0.2.0-dsh.153`**：`Describe()` 读值前跳过密码子树，`Act()` 对密码 ref 返回 `secure_field`。真实 Win32 密码窗验证秘密不入树/结果，普通写入和按钮读回正常；UIA/Windows/隐私 46 例与去重后 638 项相关测试全过，build/pack/install 完成，未自动重启。截图遮罩是另一条链，不能宣称截图已脱敏。
- **执行前元素身份复核已装 `0.2.0-dsh.154`**：ref 保存 Pid/Type/Name/Rect，动作前 1px 容差复核，窗口移动后旧 ref 返回 `stale_ref` 且不执行，重新读树的新 ref 正常。UIA/Windows/隐私/身份 47 例、非手机 627 例、手机 11 例全过，build/pack/install 完成，未自动重启。本轮结束后按用户要求暂停，真实语音基线仍待采集。
- **真实语音追踪和宿主停止/附和链路已核验（2026-12-19）**：真实 trace 的停播 P50/P95 为 452/457ms（2 样本），宿主语音 36 例全过；完整 `VoiceController` + 安装版 child 验证 `停。` 只停止一次、`好的。` 只算 backchannel。此前“零 PCM”是测试音也从默认喇叭播放被 AEC 消掉、漏传 kws 路径且漏看宿主最终文本兜底，不能归罪麦克风。详见 `docs/15-full-duplex.md`；真实独立近端声源、20 轮连续插话、取消/新轮样本和截图密码遮罩仍待做。
- **连续监听第 5 段失聪已修（宿主 `0.2.0-dsh.155`，2026-12-19）**：sherpa VAD 未 reset 时只出 4 段，`VadEar.drain/reset` 现在每段后复位 native 状态，ASR worker 不动。新增 5 段回归；语音/宿主 149 过 0 失败 6 跳过；源码与安装版各 20 轮均为 10 停止 + 10 附和 + 0 误插话。已 build/pack/install，未自动重启；真人独立声源、真实取消/新轮、10 分钟播报和截图密码遮罩仍待做。
- **截图密码保护已装 `0.2.0-dsh.156`（2026-12-19）**：`secure_regions` 只取 IsPassword 控件 bounds，不读值；普通截图前后校验并在 BGRA 编码前涂黑，变化/失败即拒绝；持续看屏发现密码则不存附件。真实 150% DPI 密码窗逐像素验证全黑，相关 56 例全过。自定义不暴露 IsPassword 的控件不能宣称识别，真人独立声源、真实取消/新轮和 10 分钟播报仍待做。
- **语音到真实 HID 取消已核验（`0.2.0-dsh.156`，2026-12-19）**：完整宿主停止链触发 AbortSignal 后 2ms 收尾，真实 10 秒长按提前 AbortError、鼠标松开、fixture 未触发；真实桌面密码 fixture 也让 `screen_watch` 在启动 ffmpeg 前拒绝出图、附件保存 0 次，相关 58 例全过。证明 HID 取消边界和持续看屏 fail-closed，不等于 Orb session cancel/新轮已验收；真人独立声源、Orb 取消/新轮和 10 分钟播报仍待做。
- **Orb 取消/新轮与幂等收尾已装 `0.2.0-dsh.157`（2026-12-19）**：三条真实 OrbRuntime 仲裁路径通过，关键词/最终识别复用取消，新 prompt 等旧轮 end；可控 trace 新轮样本 385ms（不是生产 P95）。`finishTurn()` 幂等，去掉 stopTurn + turn/end 的重复关闭；runtime 46/46、host 类型检查通过。真人独立声源与 10 分钟播报仍待做。
- **短命令/长间隔监听稳定性已装 `0.2.0-dsh.158`（2026-12-19）**：修复 VAD Front 在 pop 后使用、reset 后沿用旧采样时间线、开口前低帧改喂静音三处叠加问题；真实 PCM 始终入 VAD，50ms 分块。新增连续 5 次「停」识别回归，语音/宿主 150 过 0 失败 6 跳过；源码 27 秒×20 轮为 10 停止 + 10 附和 + 0 误插话，安装版 12 轮为 6 + 6 + 0。已 build/pack/install，未自动重启；真人独立声源和真实连续播报仍待做。
- **真实本地播放停止/附和已核验（`0.2.0-dsh.158`，2026-12-19）**：本机中文 TTS + Windows 播放中，「停止」停播并 stopTurn 一次，「好的」不取消不插话；两路都可能先被 VAD 停播，不能宣称附和不断播。单字「停」在播放中仍可能误成「行」，未放宽语义；「停止」可靠。10 分钟连续播报和真人独立近端声源仍待做。
- **10 分钟连续播报稳定性已测（`0.2.0-dsh.158`，2026-12-19）**：真实运行 600179ms、69 段 TTS、5 次停止、0 误插话、无采集重启/意外错误、退出码 0。严格附和识别未全过：3 次形成附和文本、2 次无最终文本；停止文本也有 1 次「停停止」。只证明长时间播放/监听/停止稳定，不声称短句识别覆盖率或真人声学验收完成。
- **短附和缺口已定位到 VAD 未开口（2026-12-19）**：两次缺失「好的」没有 `vad-open`，不是 backchannel 词表漏判；不扩词、不盲目降阈值。下一步需要真人独立近端声源确认合成短句边界与实际人声识别率。
- **真人停止/附和验收已通过（`0.2.0-dsh.158`，2026-12-19）**：用户真实播报时说「停止」，343ms 命中 stop-intent、349ms cancel-return、350ms turn-end，迟到文本不另开任务；「好的」最终 backchannel、不取消。附和仍可能先停播，不承诺不断播。更多真人连续改口和 20 轮真实场景回归仍待做。
- **真人连续改口已核验（`0.2.0-dsh.158`，2026-12-19）**：`s18144-19` 开口约 464ms 停播，旧轮结束后新指令约 2.56s 接管并 prompt-return(ok)。旧轮已结束所以没有 cancel-request，不能误写成没有打断；停止词快速通道与普通新指令接管仍分开计。
- **Windows 全双工核心目标已完成（`0.2.0-dsh.158`，2026-12-19）**：真人停止/改口、真实 HID 取消、Orb 新轮、10 分钟播报、UIA/截图隐私均有证据。保留边界：附和不保证不断播，合成短句可能漏检/误识别，自定义密码控件另评；云端 Live 为可选项。
- **历史保留型 fork＋compact 已做成（2026-12-19，待切换验收）**：本地基线 tag `baseline/latency-20261219`（orb `d68efb8`）与 `baseline/fold-json-20261219`（context `3ab5322`），profile 快照在 `D:\dsh\baselines\latency-20261219`。恢复原 `floating-session.json` 后，用一次性 Host 插件调用官方 `sessionController.fork()` 与 `agentPresets.serviceFor(agent,'compaction').compactNow()`，生成 `session-73633d31-48c4-4cf2-9e29-df3eca48111f`；原 `session-3449826a…` 最后仍为 seq 1937 turn/end，未被改动；逐条比较原会话与 fork 的 seq 0–1937 共 1,938 事件，JSON 语义差异 **0**。fork 在 seq 1958–1962 完成 compact，20.2 秒、662 节点、201,501 tokens 收成摘要；插件已卸载。球指针已切到 fork，原指针另存 `floating-session.original-3449826a.json`，旧日志和 `floating-session.json.bak-latency-20261219-195143` 均保留。下次启动用同一 `ui_tree` 只读指令验收模型/UIA/Host，不再创建空白会话。
- **球默认工具收敛为 22 个（`0.2.0-dsh.162`，2026-12-20）**：保留 UIA、原生截图/点击/输入/等待、open_app、screen_watch、web_search/fetch、read/write/edit/glob/grep/read_image、progress_update/send_to_phone；`code_agent` 与 RSS 从 preset 下架（命令行/开发改走主窗口），`long_wait`、open_in_browser、open_in_finder、list_apps 改为 `legacyTools:true` 才注册（默认 false，代码保留），`apply_patch` 从继承 allowlist 隐藏。profile 另将官方 `computer-use` 与 `computer-use-cua-driver-native` 禁用，移除全局 `cua_run_code`；`preset-cua-test` 自有 provider/native 保留，备份 `cordis.patch.yml.bak-tool-slim-20261220`。系统策略同步删除旧工具引导（提交 `8de12bf`、`3a9765b`），相关 69 项测试和类型检查通过；旧 Loader/tools.spec 仍有 `ctx.tools.getAll/schemas` 等内核契约失败，未冒充全量全绿。安装产物已复核无 `code_agent_status` 等旧策略文本，dsh.162 强制补装后 package.json 与 dist 均确认。
- **球旧运行锁卡死已修（`0.2.0-dsh.161`，2026-12-20）**：12:25 重启后确认 Host `running:false`，但 helper 仍显示旧 QQ 回合「深度求索中」并保留停止锁，点击停止只写 Host、Host 已空闲不会回 `turn:false`，因此本地永不复位。先只重启 helper 恢复，未重启 DSH/未改会话；随后把停止按钮改为先 `setRunning(false,true)` 再通知 Host，运行计时和工具锁立即解除，后续 Host 状态仍照常校准。新增停止解锁回归，helper 相关 47 项与类型检查通过。最终只读探针整轮 **6,782ms**（接受 40ms、turnStart 16ms），两段模型 **4,738ms / 457ms**，真实 `ui_tree` **51ms**、无 `cua_run_code`；最终 Host 重启后未再出现 `DataCloneError`，模型选择 **1,026ms**。探针使用用户新建后的 `session-35bf8870…`，不冒充压缩分叉生产样本；压缩分叉及原会话仍保留。
- **响应延迟治理第一轮已装（`0.2.0-dsh.159`，2026-12-19，待重启实测）**：主默认与球 overlay/background 改到当前可用的 `deepseek-account/deepseek-flash`（原 `relayone/gpt-6.3-astra` 不在 key catalog，OpenCode Go 另有 `fetch failed`），`deepseek-account` 自动压缩 `thresholdRatio=0.5` 试验；备份 `cordis.patch.yml.bak-latency-20261219-190821`、`orb-agent-models.json.bak-latency-20261219-190821`。球人设禁止桌面操作手写 `cua_run_code`，Unity/画布走原生截图/坐标工具，普通控件继续 UIA；不绕过官方应用授权。`screen_watch` 新增覆盖排队、安全检查、启动、出图、保存的总硬超时和取消清理，真实密码 fixture 仍 fail-closed；9 项超时/真实 UIA 测试、68 项 CUA 相关测试（分两轮）和 Host 模型目录/类型检查通过。另在 `D:\dsh\dsh-context` 修复 fold worker 的 `DataCloneError`：chunk 改 JSON 传输，真实 runtime-only 函数复现先红后绿，foldPool/fold-surface 67 项通过，已用本地 tgz 装进 profile；合成 52k 事件基准 JSON 往返与 structuredClone 都约 89–90ms；安装版对真实 53,400 事件 / 151.65MB 的 fold 为 1,915ms，`turns=403` 与 403 个 assistant 请求轮一致、`lastPromptAt` 与原始日志一致，旧 structuredClone 注入同形 runtime-only 函数仍按预期 `DataCloneError`。这证明完整 fold 和统计语义，不预称生产提速百分比；重启后仍要看 worker 回退是否消失与 Host 启动耗时。
- **球旧会话图片预算已定位，下次启动换新会话（2026-12-19）**：第一次重启后的只读 `ui_tree` 探测没有走到工具；turn 35 第一次 assistant attempt 约 41 秒后以 `IMAGE_OFFLOAD_REQUIRED` 失败（DeepSeek Messages base64 request images exceed route budget，需卸载最旧 61 张图），随后 seq 1933 `image/offload` 已在 1ms 内标记这 61 张并发起新 request/header，证明官方卸载插件正常接管、无需重写；第二次 attempt 又约 91 秒空流后 user abort，不能记成成功或模型自然耗时。已把 `D:\dsh-home\dsh-orb\floating-session.json` 保留为 `floating-session.json.bak-latency-20261219-195143` 并移开原指针，下次重启创建新球会话，旧日志不删；用同一句话只列窗口测新路由，判断长历史与网络/路由谁占主导。
- **重启验收补齐 fold 全消息 JSON（`dsh-context` 本地提交 `3ab5322`，2026-12-19）**：19:36 重启已加载 `dsh.160`，模型日志未再出现前次 `model selection took 28406ms` 或 overlay 失败；但 Host 仍两次 `DataCloneError`，证明仅 chunk JSON 不够，`begin.config` / `done` 仍能带 runtime-only 函数。现 begin/chunk/done 全部 JSON 化并保留旧消息兼容，compat 同时覆盖 config 与事件的 `current` 函数，畸形/非对象 done 和未 begin 的 end 都有回归；lint、类型、3434 项测试、253 文件 100% 覆盖全绿，已装 profile，待再次重启验证。19:36 这次 Host 仍有 5,818ms stall，不能宣称 Host 已提速。
- **看屏预取消/排队到期不再启动（`0.2.0-dsh.160`，2026-12-19，待重启实测）**：复查发现 `withWatchDeadline` 在 signal 已 aborted 或排队已耗尽 seconds 时仍调用 `run()`，可能返回失败后后台又启动采集。现在预取消/已到期直接失败且不执行 run，同步异常也进入同一收尾；新增 1 个双边界回归，相关 15 项（含真实密码 fixture）通过，CUA 类型检查干净。
- **语音入口/唤醒状态已装（`0.2.0-dsh.163`，2026-12-20 装机；其中 companion 模式已被 dsh.164 撤回，12-22 14:23 重启后加载的是 dsh.165）**：球新增可点击的 `voice-toggle`，点击进入固定/命令输入，再点退回唤醒；helper 在页面 `did-finish-load` 先清 `lastPinned=false` 并报告宿主，避免 collapsed 页面沿用旧 command 态。~~`screen_watch` 的 `mode:"companion"`~~ 只是本版短暂试验，已在 dsh.164 删除，勿再使用。语音插话沿用现有 AbortSignal 取消/新轮接管。helper 126 项、语音/监听 44 项等测试通过，全仓 typecheck、build、pack 通过；bundle install 两条旧清单测试仍期待已下架的 `code_agent` / `read_feed`，作为既有失败单独记录。voice-toggle 固定/唤醒切换的真实点击体验仍待验收。
- **宿主持续陪看已装 `0.2.0-dsh.164`（2026-12-20 装机；2026-12-22 14:23 已随 dsh.165 一起加载）**：dsh.163 的主回合 `companion` 试验已移除，改由 `CoWatchController` 按钟驱动独立 `co-watch` 会话；主球只调 `co_watch(start/stop/status)`，观察会话经宿主 resolveAgent 后 fail-closed 限制为仅 `screen_watch`。观察图片、普通回复和工具卡不进主会话；只有实际调用过看屏且最终严格为 `SAY:` 的短句才经 Orb block + 同一 VoiceController 发布，`SILENT`/无看屏证据/迟到输出均丢弃。预算 2 小时/240 次、8 次换观察会话、30 次旁白、15 秒旁白冷却；超时取消并换会话，不往运行中的会话排队。用户插话/提问暂停并取消在途观察，主回合结束恢复；停止按钮、停止词、新建/切换会话和 halt 即使主会话空闲也能终止。纯状态机/工具/真实 Orb 桥接 11 项、语音及该批共 46 项、Orb runtime 46/46、白名单/看屏取消 12 项、bundle 组合 2 项通过；typecheck 通过。版本已加载，但真实长时间陪看与真人语音验收仍未做，不称真正视频流全双工。

- **长回合压缩阈值与直接语音插话已装 `0.2.0-dsh.165`（2026-12-20 装机；2026-12-22 14:23 已随重启加载）**：此前游戏会话 `session-f04f9d96…` 第 4 回合共 588 步、约 115 分钟，`compaction/*` 为 0；第 588 步 usage 约 250,397 tokens，而 profile 原目标阈值 524,288，证明不是单步未结束或压缩器完全不工作，而是阈值未命中。球的 preset 现显式设 `thresholdRatio=0.2`、`retainRatio=0.12`、`headroomTokens=0`、`maxTokens=65536`，当前 1,048,576 窗口应在 209,715 触发官方 `agent/pre-step` 压缩。语音在 agent 思考/工具执行且无播报时，最终 ASR 的实质新指令不再要求停止词或名字；`speechBodyBusy` 记录开口时是否在播报，当前/开口时有播报仍走关键词和 VAD 防回声，短附和不插话。语音 37 项、压缩/陪看组合 3 项、全仓 typecheck、build、pack 通过；12-22 重启后版本已加载，但**尚未采集到新的真实 `compaction/start` 事件或真人插话验收记录**。

### 已完成

- **手机中继又停了，已重启并给计划任务加每 5 分钟自愈（2026-12-18）**：
  - 现象：`AlanMobileLocal` state=Ready、`tunnelProcessCount=0`、公网 `https://alan.evanyuepersonalagent.site/health` 502；`local-service.log` 最后停在 12-17 08:39:35（机器 08:32:55 开机，登录触发后跑了 6 分钟，没有写 finally 就没了；LastTaskResult 0xC000013A）。上次 12-16 手动启动后能连；12-17 登录后它自己起来又死掉，重启 DSH 的次数与日志里的 `DSH is not running; starting it.` 对得上。
  - 处理：`Start-ScheduledTask -TaskName AlanMobileLocal` 后 tunnelProcessCount=1、公网 `/health` **200 `{"ok":true,"protocol":3}`**。用 `Export-ScheduledTask` → 给 LogonTrigger 加 `<Repetition><Interval>PT5M</Interval><Duration>P3650D</Duration><StopAtDurationEnd>false</StopAtDurationEnd></Repetition>` → `Register-ScheduledTask -Force`，复查 interval=PT5M、duration=P3650D、state=Running。原有的 `RestartOnFailure`（999 次/1 分钟）在 0xC000013A 这次没把它拉起来，所以另加了每 5 分钟重复触发；MultipleInstances=IgnoreNew，不会重入。任务仍是登录触发（xiangyu）。

- **修回 dsh.144 白名单误剪 + 模型目录不再拖住设置页/球启动（2026-12-16，宿主 `0.2.0-dsh.145`）**：
  - 用户重启后反馈四件事：内核适配没做好（设置页加载比旧内核慢几十倍）、上下文机制坏掉、computer use 依旧差、服务器没接上。
  - **dsh.144 白名单回归（实锤）**：重启后球会话（`session-4318f05e…`）首个 `request/header` 只剩 3 个工具（`cua_run_code`、`progress_update`、`send_to_phone`），192 个被 `developer/message` 的 `tool-removal` 摘掉——`click/hotkey/screenshot/ui_tree/ui_act/read/write/web_search…` 31 个预设工具全没了。球只好手写 `cua_run_code` JS 调官方 CUA，每步仍 40+ 秒在试 API（STALE_SNAPSHOT / APP_NOT_FOUND / FOREGROUND_DENIED / `cua.activate is not a function`）。
    - 根因：0.3.0 的工具列表是 `tools.getAll(agent)`（agent 对象本身是 scope key，见 `dsh-tools/src/step.ts` 与 `dsh-agent-loop/src/agent.ts`）；dsh.144 调了无参 `getAll()`（unscoped 视图），在重启刚创建 agent 时只列出全局/PTC 的 3 个工具。用这 3 个 ∩ 白名单（只有 2 个）做 `restrict({allow})`，把当时尚未出现在 unscoped 视图里的预设工具全部剪掉。
    - 修法：`restrictBallAgentTools` 改用 `tools.getAll(agent as object)`，并记一行 `ball tool allowlist sees N tools, keeping M`。测试替身改成「unscoped 只有 3 个、agent 作用域才有完整列表」，旧写法必挂。预期重启后请求头 31 个工具（~23 KB → 原 219 KB 的 11%）。
  - **模型目录（DSH 0.3.0 `modelController.catalog()`）每次冷读都实时遍历所有 provider 的 `listModels`/`resolveModelInfo`**，第三方 `@eddyskywalker/dsh-chatgpt-subscription` 的若干 provider（command-code、opencode-go、codex…）会发网络请求预热目录；实测迹象：重启到 `helper started` 固定 71–76 秒（dsh.143 时已如此，不是 dsh.144 引入），设置页 `load()` 用 `Promise.all([settings, models])` 一直显示「正在加载悬浮球设置…」。同一原因同时拖住启动路径 `adopt() → refreshModelDefaults() → readModelCatalog()` 与设置页 `/models`。
    - `catalog.ts`：按 ctx 做 WeakMap 单飞缓存（`MODEL_CATALOG_FRESH_MS=60s`，陈旧值先回、后台刷新一次）；冷读超时默认 `MODEL_CATALOG_WAIT_MS=1500ms` 抛 `ModelCatalogTimeoutError`，原请求继续跑并在成功后填缓存。`/models` 路由单独给 120s（页面已不依赖它，拿到后会更新下拉）。
    - `model-defaults.ts`：只有超时才降级——直接采用 `agentDefaultModel.currentSelection()` 作为 fallback（不覆盖成空目录/DEFAULT），真实读取错误仍抛出、保留旧 fallback。
    - `orb.ts`：`adopt()` 不再 await `applyOverlayQuiet`；把这次模型应用存进 `modelApply`，`submitPrompt()` 在 `ensureSession()` 后 `await this.modelApply` 再发消息（保证不会用旧模型起回合）。`refreshModelDefaults()` 首次降级记一行 `model catalog is slow; following the product default…`；`applyOverlayQuiet` 超过 1s 记 `model selection took Nms` 供下次重启核对慢在目录还是选择校验。
    - `client-settings/client.js`：`load()` 先发 `/settings`，同时独立触发 `refreshCatalog()`；设置快照一到就渲染（catalog 用 prev 保留或空），`/models` 回来且非空才合并到 pickers。保存/轮询的 ticket 竞态逻辑不变。
    - 验证：`tsc` host + computer-use 干净；新增 `catalog.test.ts` 4 例 + `model-defaults` 6 例 + `routes` 9 例全过；`tool-allowlist.spec.ts` 6 例全过；`client-settings/tests/section.test.mjs` 24 例全过（原 baseline 里 `routes`/`model-defaults` 因 dsh.140 只改了实现没改测试的失败一并修掉）。已装 `dsh-orb 0.2.0-dsh.145`（`package.json.bak-dsh145-20261216-154024`），待用户重启后核对：日志应有 `ball tool allowlist sees 195 tools, keeping 31`、`helper started` 明显提前；新 `request/header` 应回到 31 个工具。
  - **上下文面板**：profile 里 `dsh-context` 0.94.1 → **0.95.3**（备份 `package.json.bak-dsh-context-0953-20261216-154507`）。0.95.0 的 release note 明确修了「context panels stop crashing with Minified React error #185 on dsh 0.3.0-rc.1」，0.95.1 写明在 `0.3.0-rc.2` 验证过；0.94.1 在 0.3.0 的上下文页会崩。旧的 `worker fold … DataCloneError`（>3 万事件的老会话退回 host 线程）和 2 个旧会话 `seq gap` backfill 警告仍可能在日志里出现（数据损坏，不是新内核引入），升级后再看。
  - **手机中继「服务器没接上」已恢复**：`AlanMobileLocal` 计划任务之前不是 Running（日志停在 12-13，`tunnelProcessCount=0`，公网 `https://alan.evanyuepersonalagent.site/health` 超时）；`Start-ScheduledTask -TaskName AlanMobileLocal` 后 taskState=Running、tunnelProcessCount=1、`ssh.err.log` 空、公网 `/health` 立即 200（24 字节）。任务只有一个登录触发器（用户 xiangyu），重启机器登录会自启；本轮手动启动它。
  - **16:05 重启实测**：`orb: ball tool allowlist sees 196 tools, keeping 31`，球新请求头 32 个工具（31 个白名单 + PTC 强制带的 `cua_run_code`），`click` 已可用；`helper started` 在 host 启动约 5 秒后（不再是 70+ 秒），设置接口不再被目录阻塞；日志出现 `model catalog is slow; following the product default until it answers`（1.5s 超时降级生效）。
  - **16:12 / 16:22 球两轮（turn 35 / 37）在 step 0 失败**：`fetchOpenCodeGoModels` → `TypeError: fetch failed`，cause `NGHTTP2_ENHANCE_YOUR_CALM`；`step compaction failed: fetch failed` 同时出现。启动日志 `model selection took 65376ms`。根因：球自 2026-11-07 起把 overlay/background 显式钉在 `opencode-go/deepseek-v4.1-flash`（`orb-agent-models.json`）；用户 16:38 把主默认改到 `deepseek-account/deepseek-flash`（`cordis.patch.yml` 的 `agent-default-model`），但球的 pin 不跟随产品默认。已备份并清空 `orb-agent-models.json`（`orb-agent-models.json.bak-20261216-164544`），让两条轨道回到 fallback/产品默认（超时降级也会用产品默认），需再重启一次；opencode-go 的 models URL 现在未鉴权探测返回 200，错误更像该 provider 的瞬时 HTTP/2 限流，球切走后不再受它影响。

- **球只看见自己的工具 + 按坐标时合并一轮（2026-12-16，宿主 `0.2.0-dsh.144`）**：
  - 现场：重启后两轮阿岚都在打 LimbusCompany（`UnityWndClass`，UIA 树只有系统菜单 + 最小化/还原/关闭 4 个控件），`ui_tree`/`ui_act` 零调用——不是工具坏了，是游戏窗口没有可访问树。第 26 轮 27.8 分钟（模型 26.2 / 工具 1.6），第 27 轮 66.5 分钟 95 步（模型 66.4 / 工具 6.3，均约 42 秒/步），两轮都被用户中止。右下「进入」按钮右边被浮窗遮住，点露出的左边缘 `[833, 752]` 能进。
  - 实测球的请求头带 195 个工具：133 个 `mcp__rea__*`、minimax 10、chatgpt dots 4、`cua_run_code`、grok/relayone、connector 等；`contextBreakdown.toolsTokens = 54,852`（tools 串 ~219 KB）。球真正用到的只有 preset 自带的 ~25 个 + `progress_update`、`send_to_phone`、`read_image`。
  - 新增 `packages/computer-use/src/tool-allowlist.ts::installToolAllowlist(ctx)`（在 `applyComputerUse` 末尾调用）：监听 `agent/created` / `agent/disposed`（`{global:true}`）并扫描已有 agent，对 `presetOf(agent) === 'computer-use'` 的 agent 调 `agent.ctx.tools.restrict({ allow: 可见 ∩ 白名单 })`，allow 因非继承工具报错就退回 `deny: 可见 \ 白名单`，dispose 时解除。白名单 = preset 工具 + `progress_update`、`send_to_phone`、`read/write/edit/apply_patch/glob/grep/read_image`。预计工具 token 从 ~55k 降到 ~7k；其他 preset 不动。
  - 人设（`packages/bundle/cordis.patch.yml`）补两句：按坐标操作时连续动作不需要中间画面就同轮发完（例如 `hotkey(p)`、`hotkey(enter)`、`long_wait(10)` 一起调）；按钮被浮窗挡住时点露出的边缘或先 `open_app` 拉回前台。
  - 验证：`tests/tool-allowlist.spec.ts` 6 例 + `uia.spec.ts` 12 例全过，tsc 干净；构建并装进 profile（`dsh-orb 0.2.0-dsh.144`，备份 `package.json.bak-dsh144-*`）。**待用户重启**后看球请求头是否只剩 ~32 个工具、每步延迟是否下降。

- **球改用 UIA 无障碍树操作（2026-12-16，宿主 `0.2.0-dsh.143`）**：
  - 起因：用户指出球靠「全屏截图 + 比例坐标」猜着点，DeepSeek 视觉弱，又慢又容易点不中；要求借鉴官方 CUA 的 UIA 树思路，且球用免应用许可。官方 `dsh-cua-windows.exe` / `@trycua` 原生模块不可复用（宿主堆崩溃教训），所以自建。
  - 新增 `packages/computer-use/src/uia-script.ts`：PowerShell 5.1 子进程里内存编译 C#（UIAutomationClient）的 UIA 助手；`uia.ts` 懒启动 + 串行请求 + 超时杀进程；`uia-tools.ts` 注册两个工具，由 `plugin.ts::applyComputerUse` 末尾 `registerUiaTools(ctx)` 挂进 computer-use preset。零新依赖、不向宿主加载原生模块、无需任何授权弹窗。
  - `ui_tree`：不带 window 列可见顶层窗口（hwnd/标题/进程/尺寸/★前台）；带 window（标题片段或 hwnd）返回语义控件树（`e12 Button "保存" [invoke]`、`Edit value="…"`、`toggle:on`、`expand:collapsed`…）。同类兄弟连（数字归一）超 6 个自动折叠并注明可用 filter 查找；深度 18 / 220 行 / 12000 字截断。
  - `ui_act`：`click / invoke / set_value / focus / select / toggle / expand / collapse / scroll_into_view / range`；`refresh` 默认 true，动作后等 settle 再返回最新树，出现新顶层窗口就切到新窗口的树；`stale_ref` / `no_pattern` 明确报错。
  - 人设（`packages/bundle/cordis.patch.yml`）改为「先读文字不靠看图」：优先 ui_tree + ui_act；只有画布/游戏/视频/远程桌面/图片按钮或拖拽、组合键才退回截图坐标工具。
  - 验证：`tests/uia.spec.ts` 12 例全过；`tsc -p packages/computer-use` 干净；真机（临时起 Notepad 新开测试文件）：列窗口、读树（48 控件 / 约 0.3 s）、`set_value` 写入中文并刷新读回、`click` 打开「文件」菜单并返回含菜单项的树均通过；清掉了测试记事本与临时文件。已装进 profile 为 `dsh-orb 0.2.0-dsh.143`；用户说自己稍后重启，待重启后由球会话端到端验证。

- **她能自己读外面的东西了：官方 web 工具 + RSS 摘要（2026-12-06，宿主 `0.2.0-dsh.134`）**：
  - 病根：她只有 `code_agent`，想查一句话也得派一个后台会话；`tavily-search.ts` 在仓库里但没挂进预设，而且要 API key。
  - 联网：`packages/bundle/cordis.patch.yml` 的 `preset-computer-use` 挂上官方 `@deepseek-ai/dsh-tool-web`（`web_search` / `web_fetch`）。persona 里那句「没有命令行，也没有联网搜索，要查东西都走 code_agent」会让她自我否定，改成「没有命令行；查资料用 web_search / web_fetch，要跑命令、装东西、抓很多页才走 code_agent」。
  - RSS：新增 `packages/computer-use/src/read-feed.ts` + `web-net.ts`。`read_feed` 只回「标题 — 摘要（≤120 字）— 链接」的短清单（≤2000 字），解析只认 RSS 的 `<item>` 与 Atom 的 `<entry>`；网页正文交给官方 `web_fetch`，不重复抽取。
  - 安全：SSRF（localhost、127/8、::1、10/8、172.16–31、192.168、169.254、`.local`、`.internal`）**在发请求之前**拒绝，跳转逐跳重判；15 秒超时、最多 3 次跳转、2 MB 上限、同 URL 60 秒内存缓存；抓取函数可注入，测试不联网。日志只记 URL 与状态。
  - 记忆：`chat-mode.ts::ensureMemory()` 新增 `memory/sources.md`（订阅源清单，一行一个「名称 / URL / 为什么看」）和 `memory/reading.md`（读书笔记，看到什么 / 我想什么），`renderChatModeBlock()` 的记忆表多两行；`proactive.ts` 的自处时间加一段「想读就读，只记真有反应的那一条，别抄新闻，不用汇报」。
  - 验证：`tsc`（computer-use + host）干净；`read-feed` 19 例、`chat-mode` + `proactive` 24 例全过；**没有构建/打包/装机**。
  - 已知边界：SSRF 只按主机名字面判定，不做 DNS 解析（域名解析到内网的 rebinding 挡不住）；feed 解析是正则，畸形 XML 只保证不抛异常，不保证条目完整。

- **记忆带来源（2026-12-08，宿主 `0.2.0-dsh.135`）**：
  - 规则写进 AGENTS.md（`renderChatModeBlock` 的「怎么写」）：`MEMORY.md` 每条行尾带 `· 来源: 12-07 他说的` / `· 来源: 12-07 读到 kottke.org/xxx` / `· 来源: dsh.134 装机日志`。
  - 体检加两条（`memory-lint.ts`）：`source-missing`（最近三天的新条目没写来源）、`source-untraceable`（来源给了域名但 `diary.md` / `reading.md` / `archive` 里查不到）。**只查最近三天**——老条目出处追不回来，逼着补只会让她现编。
  - 顺手修了 CLI 守卫的潜伏 bug：`startsWith('memory-lint')` 会把 `memory-lint.test.ts` 也当成 CLI，单独跑测试时先打印用法再 `exit(2)`（跑全量时 argv[1] 是别的文件才没暴露）。改成精确文件名。
  - 验证：`tsc` 干净；`memory-lint` 11 例全过；装机后用真工作区跑体检得 `0 ERROR / 0 WARN / 0 INFO`（她最新的记忆条还是 12-01，落在三天窗口外，符合预期）；`syncChatMode` 已把新规则写进 `D:\dsh-home\dsh_orb\AGENTS.md`。
  - **没动的**：04:19「记忆整理（每天）」那个定时任务是人家的任务，提示词里没加 `source-missing` 的处理条款——体检输出里每条 WARN 自带处置说明，整理时照着做即可；要写进任务提示词得他点头。

- **口头禅守卫：指出重复而不是禁词（2026-12-06，宿主 `0.2.0-dsh.133`）**：
  - 起因：他列了一串她的口头禅（「这句话稳」「比之前的都重」「我不拦」「你自己掂量」「很平」「认得实」…），原话是「听一两次还好，多了一股 AI 味」。这批词的共同点不是词，而是**她老在用同一套动作给他说的话称重、评级、签收**。
  - 为什么不改禁词表：禁了「稳」她会换「扎实」接着用，模板换皮还是模板；而且十五个词写进提示词，等于先把它们又强调一遍。
  - 做法：新增 `packages/host/src/tics.ts`——从最近 6 条回复里找**出现在 ≥3 条中的 3–6 字片段**（去标点空白后比对），长的优先、不重复报子串，命中就在下一轮快照里加一句事实。`orb.ts::finishTurn()` 记 `recentReplies`，`memoryPrefix()` 每轮拼进去（整块和指针两个分支都拼，跟时间感同一处）。
  - 判定不看具体词，所以她换一批新口头禅也照样抓得到；窗口只留最近 6 条，戒掉之后最多再提醒三轮。
  - 验证：`tsc` 干净；`tics` 6 例（不足三条 / 长串优先 / 标点无关 / 各说各的 / 窗口淘汰 / 提醒措辞）全过。
  - **还需要他做一件事**：宿主只能提醒，真正改掉要靠她把它写进 `MEMORY.md` 的「怎么跟他说话」——那是她自己的文件，我不替她写。跟她说一句「别老用稳、沉、认这套词」即可。

- **拟人化工程开工：她开始有时间感（2026-12-06，宿主 `0.2.0-dsh.132`）**：
  - 工程本身（四批、判据、明确不做什么）写在 `docs/14-humanize.md`，这一条只记第一批。
  - 病根：她本来知道当下时刻，但**不知道两次对话隔了多久**——凌晨两点和中午十二点在上下文里长得一样，「这么晚还不睡」「两天没找我了」这类话永远说不出口。
  - 改法：`chat-mode.ts::renderClockLine()` 生成一行「现在是 12月6日 周日 00:33；你们上一次说话是 3 小时前。」，`orb.ts::memoryPrefix()` 把它拼进每轮快照（整块或指针两个分支都拼）。`submitPrompt()` 在**算完这一行之后**才更新 `lastUserTurnAt`，且自己醒的那一轮不更新——否则她的自言自语会把时间感冲掉。
  - 只给事实不给用法：写成「凌晨了要关心用户」就又变成提示词表演。
  - 验证：`tsc` 干净；`chat-mode` 11 例全过（新增 1 例覆盖未知/刚刚/分钟/小时/天五档）；装机后 `renderClockLine` 命中 2、文案命中 1。
  - 卡住的地方也记在 §4：`session.v4.jsonl.zstd` 是分帧压缩，Node 只解得出第一帧，**拿不到她真实原话**，所以第 2 批（对话质感）在拿到语料前不动手。

- **附件按 id 读回：两个桶都要找（2026-12-06，宿主 `0.2.0-dsh.131`）**：
  - 现象：她在手机上收到文件卡，点开弹「HTTP 404」；图片一直正常。
  - 真因：附件库分两个桶——`saveImage` → `attachments\v1\objects\<2>\<sha256>`，`saveFile` → `attachments\v1\file-objects\<2>\<sha256>`（另在 `files\…\<原名>` 留一份）。`Orb.readAttachment()` 只查 `objects/`，于是凡经 `saveFile` 存的（也就是**她发出去的所有文件**）全部 404，而图片一条都不受影响。
  - 为什么测试没拦住：`send-to-phone.test.ts` 的替身把 `saveFile` 也写进了 `objects/`——替身比真库宽松，回归永远绿。替身改成照真库分桶，文档用例补一条 `GET /attachment/<id>` 断言字节一致；找不到时 `mobile.ts` 现在打一行 `mobile attachment … is missing from the store`。
  - 验证：`tsc` 干净；`send-to-phone` 5 例（含文件取回）、`mobile` 6 例全过。

- **她主动往手机发文件/图片（2026-12-05，宿主 `0.2.0-dsh.130`）**：
  - **动机**：附件一直是单向的——他能发给她，她只能把东西写进工作区等他去翻。要递一张截图、一份报表，手机那头没有入口。
  - **宿主**：`orb.ts` 新增 `sendToPhone({path, caption?})`——读文件（不存在/目录/超 24 MiB 一律 `{ok:false,error}`，不抛）→ 字节交给官方 `attachments` 服务的 `saveImage`/`saveFile`（和收手机文件同一个库、同一套 `sha256:` id，`GET /attachment/<id>` 不用改）→ `blockAttachments` 先登记再发一条 `kind:'assistant'` 的块。`broadcast()` 和 `mobileSnapshot()` 原来只给 `user` 块补附件，现在两个方向都带，否则手机只看到一行文字、重连也补不回来。
  - **工具**：新文件 `packages/host/src/tool-send-to-phone.ts`（`defineTool`，照 `tavily-search.ts`），`index.ts` 的 `inject` 加了 `'tools'` 并在 `ctx.effect` 里注册/摘除。注意：任务书说 `inject` 里本来就有 `'tools'`，**实际没有**，也没有任何工具注册——这一条是这次补上的。`packages/host` 因此多了 `@deepseek-ai/dsh-tools` 的 peer/dev 依赖（`pnpm-lock.yaml` 跟着变），`tsdown.config.ts` 把它列进 `neverBundle`，免得宿主里多出一份互不相认的注册表。
  - **空说明的坑**：`block()` 会丢空文本块，所以没有 `caption` 时用 `[图片] 名字` 标签行占位；这种块**不进语音**（`block()` 新增 `silent` 参数），否则她念得出「[图片] a.png」。手机端本来就隐藏这类标签行。
  - **手机端**：`Index.ets` 的 assistant 分支补上和 user 分支一样的 `ForEach(item.attachments, …)` → `PhotoCard`/`FileCard`，排在文字上方、不套气泡不右对齐。目录里只有 `Index.ets`（没有同名 `.ts` 副本，只有 `entry/build/` 缓存），所以只改了一份。
  - 验证：`tsc -p packages/host` 干净；新增 `send-to-phone` 5 例全过（不存在/目录、超限、真网关 live 帧 + `GET /attachment/<id>` 字节逐字节相同、手机没连时从 `hello` 快照补看、相对工作区路径的文件卡）；`chat-mode` 10、`proactive` 13、`mobile` 6 仍全过（`--test-isolation=none`）。**没有构建/打包/装机**：手机端要用户自己重编 HAP，宿主侧 `0.2.0-dsh.130` 等下次出包。

- **分享欲阈值校准 + 自处时间不再进日记（2026-12-13，宿主 `0.2.0-dsh.138`）**：
  - `share.ts`：读书笔记窗口 24 小时 → 3 天（0.35 → 0.3）；`interests.md` 去掉 mtime 判据，
    有真条目就算（0.2 → 0.35）；一天没说话仍是 0.2。理由：原口径算的是「新鲜度」，
    她 12-12 重写清单反而把燃料刷没了。
  - `orb.ts::submitPrompt`：`diaryPending` 只在非自处回合赋值。之前把注入的自处提示词
    记成「他：…」，12-02～12-13 共 18 行（`MEMORY.md` 里 0 条，被 04:19 的整理筛掉了）。
  - `orb.ts::tickProactive` 补两行日志：`dsh-orb: proactive plan window=… at=…`、
    `dsh-orb: proactive skip window=…`。
  - 验证：`tsc`(host)=0；`share` 12 例、`proactive` 20 例、`diary-append` 7 例全过；
    真机推演 12-13 14:04 那一趟 0.55/0.5 → 邀请。

- **分享欲阈值（2026-12-08，宿主 `0.2.0-dsh.137`）**：
  - 新文件 `packages/host/src/share.ts`：`collectFacts()` 读 `memory/reading.md` 与
    `memory/interests.md`（正文 + mtime），`shareUrge()` 是纯函数，吐 `{urge, bar, invite, fuel}`——
    燃料相加、刹车相乘、门槛浮动，`rand` 从参数进。
  - `orb.ts` 的 `tickProactive` 只在叫醒那一支里算一次（`shareReading()`），`invite` / `fuel`
    进 `renderProactivePrompt`，另打一行 `dsh-orb: proactive urge=… bar=… invite|quiet fuel=N`
    给调参用。**分数不进提示词**。
  - 提示词两种形状：攒够了才有「攒着还没跟他说：…」；不够换成「这一趟没什么非说不可的」——
    不禁止开口，只是不再问她这一遍。
  - **不重复罚**：`ShareContext.scheduleQuiet`（= `cadence.mode !== 'normal'`）时不再扣「他没回」
    那 0.5。降频已经把今天收成一趟，同一个信号罚两遍会让她连着几天说不出话。
  - 验证：`share` 10 例、`proactive` 20 例全过；拿真实工作区跑分：0.35/0.5 安静（昨天那条笔记 +
    他还没回），晚上 0.2/0.5 安静。

- **自处时间改成随机作息（2026-12-08，宿主 `0.2.0-dsh.136`）**：
  - **窗口变成时段**：`orb-proactive.json` 的 `windows` 从 `["09:30","15:00","21:30"]` 换成
    `["08:30-11:00","14:00-16:30","20:30-23:00"]`；`clockRange()` 同时认 `HH:mm` 和 `HH:mm-HH:mm`，
    跨零点（`22:00-01:00`）不收——那一趟算今天还是明天说不清，会把按天的 `fired` / 额度搅乱。
  - **`dueWindow()` → `wakeTick()`**：原来只认「现在这一分等于配置里的那一分」，现在每天给每个窗口
    掷一个点子；`plan` / `wake` / `skip` / 空四种结果互斥，`tickProactive` 只负责落盘和叫醒。
    纯函数，`rand` 从参数进，测试能把随机数钉死。
  - **跳过权**：`skipChance`（默认 0.3）——宿主掷到就这一趟不叫她，窗口作废、不占额度。
  - **迟到宽限**（`WAKE_GRACE_MS` = 30 分钟）：宿主被关掉正好压在计划点上，半小时内回来当刚醒；
    再晚，窗口还开着就重新挑点，窗口关了才认下。「不补发」的原则没变，只是边界从一分钟放宽到半小时。
  - **计划落盘**：`orb-proactive-state.json` 多一个 `plan: {window, at, skip}`，重启接着等同一趟。
  - 验证：`proactive` 18 例全过；`tsc`（host）干净；装机后核实 `dist/host` 里有 `wakeTick`、真实
    profile 的 `orb-proactive.json` 已是时段。

- **自处时间调优 + 网关可观测 + 诊断收尾（2026-12-05，宿主 `0.2.0-dsh.129`）**：
  - **沉默不再预支额度**：`proactive.ts` 的注释一直写着「到点但不想说，不占这个额度」，代码却在**叫醒时**就 `proactiveSpoken += 1`——等于逼她要么说话要么浪费一次机会。现在只在出现非沉默的 assistant 块时置 `proactiveSpoke`，到 `finishTurn()` 才落账。
  - **被冷落降频**：她说了话、他一直没回（`lastSpokenAt` 晚于 `lastUserAt`）→ 窗口收成当天最后一个、额度收到 1 次；他连续 ≥3 天不出声 → 再降到隔天、隔两天（按 `localDayIndex % every`），他一句话回来立刻恢复。降的是**叫醒频率**，不是她的发言权：`mode` 只作为事实写进提示词，说不说仍归她定。
  - **状态落盘** `D:\dsh-home\dsh-orb\orb-proactive-state.json`（原子写，坏文件当没有）：当天的 `fired`/`spoken` 和两人上次说话时间跨重启保留。以前只放内存，重启后同一个「21:30」会被重放一遍，而那正好是她刚说过的那句话。
  - **兴趣清单** `memory/interests.md`：`readInterests()` 在叫醒时读一遍塞进提示词（≤700 字，滤掉标题/引用/占位行），`chat-mode.ts` 的记忆表与 `ensureMemory` 都加了这一项；现有工作区 `D:\dsh-home\dsh_orb\memory\interests.md` 已按种子建好。
  - **网关终于会说话**：`mobile.ts` 每条连接、断开、拒绝各留一行 `dsh-orb: mobile …`，带 `X-Forwarded-For`，令牌只记「带了 / 没带 / 不对」。认路方法写进 `docs/12-mobile.md` §11——这次手机上不去，我们架探针猜了半天，日志里一个字都没有。
  - **诊断收尾**：删掉 dsh.126/127 的临时日志（`mobile frame …`、`voice silent=`、`speak sent silent`、`setRunning=`）。
  - 验证：`tsc`（host）干净；`proactive` 13 例、`chat-mode` 10 例、`mobile` 6 例全过；装机后 `node_modules/dsh-orb` 版本 `0.2.0-dsh.129`，产物里 `dsh-orb: mobile ` 命中 3、`interests.md` 命中 2，四处诊断串 0 命中。

- **手机回合与桌面解耦（2026-11-29，宿主 `0.2.0-dsh.124`）**：
  - **后台回执不上手机**：`code_agent` 干完会往她的会话里塞一条「Background Code agent session … finished this task」，主机把它渲染成 `notice` 卡片；手机协议原本接受 `notice`，于是他手机上全是派活回执。现在 `broadcast()` 和手机快照都跳过 `notice`——桌面照旧看得到，手机上只剩他跟她的对话。
  - **回合带来源**：`onPrompt(text, attachments, source)` 多一个 `'ball' | 'mobile'`；手机网关传 `'mobile'`。`broadcast()` 对手机发起的回合不推悬浮球 socket，只回手机，所以用 APP 时面板不再弹（唯一的例外是 `turn` 状态帧，几百字节，用来把球从「忙」里放出来，否则被插话时会卡在忙）。
  - **电脑静音、手机出声**：语音「只合成不响」——`speak` 命令带 `silent`，子进程把音量置 0 但**照样 `mirrorAudio`**。跳过播放会让手机一起哑掉，那不是解耦；音量置 0 才是。
  - 验证：`host` / `voice` tsc 干净；`voice` 102 通过 / 6 跳过 / 0 失败；装机后 `turnSource`(4)、`setSilent`(2)、`speakSilent`(5) 命中。

- **记忆写入不断档 + 记忆体检（2026-11-28，宿主 `0.2.0-dsh.123`；思路取自 `FuRongJun-1999/dsh-memory` 的回合提醒与「编译者不得自证」，**没有**引入它的 MCP / Python 依赖）**：
  - **病根**：`diary.md` 只在**换会话**时被 `archiveShortMemory()` 追一行。11-26～11-28 那段会话连开三天没换过（`floating-session.json` 一直是同一条），日记一行没长，04:19 的夜间整理只能如实回一句「11-27 没有任何新记录」——注入端、整理端都是好的，**断的是写入端**，长期记忆因此冻在 11-26。
  - **写入**：`chat-mode.ts` 新增 `appendDiaryEntry()` / `diaryLineFor()` / `localDate()`；`orb.ts` 在 `submitPrompt()` 记下这一轮的原话，`finishTurn()` → `flushDiary()` 补一行 `YYYY-MM-DD 他：…`。只做确定性变换（压空白、剥掉我们自己的注入、截断到 32 字），**不总结、不改写**——总结是夜间整理的事，这里一旦开始「理解」就会把不是他说的话写进日记。同日同句去重，每天上限 12 行；不 await，写不进去只留一行日志。
  - 顺手修的 bug：轮换时那行日记原来用 `toISOString().slice(0, 10)`（UTC），东八区凌晨写进去会挂到前一天，改成 `localDate()`。
  - **体检**：新增 `memory-lint.ts`（tsdown 第二个入口 → `dist/host/memory-lint.js`，9.5 KB、零依赖，可脱离插件直接 `node` 跑）。七类确定性判据：缺文件 / 超预算（`MEMORY.md` 2600 字、50 行；`state.md` 900 字）/ 注入标记混入正文 / 手机号·身份证·密钥·银行卡 / 两条几乎同义（2-gram Jaccard ≥ 0.75）/ 新条目里的版本号与提交号在 `diary`+`archive` 里查不到（「名实门」的轻量版）/ 写着「未发·已备好」且已过 7 天。有 ERROR 时退出码 1。
  - 夜间任务提示词同步改：先跑体检；带 🔒 的条目只准合并改写、不准删；删任何条目之前先整份归档；新条目带版本号/提交号的必须在日记里有出处；回复里要原样贴出体检结论行。
  - 验证：`tsc`（host）干净；新增 16 例全过（`diary-append` 7 + `memory-lint` 9），`chat-mode` 原有 10 例仍全过。`runtime.test.ts` 在本机本来就跑不完（把改动 stash 掉再跑同样卡住，与本次无关）。装机后 `dist/host/` 多了 `memory-lint.js`；用**装好的** CLI 跑真实工作区，得到 `0 ERROR / 2 WARN`——`MEMORY.md` 51 行超 50、11-10 那条「0.6.3 已备好未发」已过期 19 天（两条都是真问题）。

- **视口守卫 + 球占桌面按成员判定（2026-11-28，宿主 `0.2.0-dsh.122`，移植上游 `3a89f1f` 守卫半 + `716edd1`）**：
  - **视口守卫**：`coordinate-mode.ts` 的观察缓存多记一列 `bounds`（拍照时的逻辑屏幕矩形），新增 `lastObservedBounds()` 与容差 4pt 的 `boundsStillMatch()`；`plugin.ts` 在 `click` / `input_text` / `scroll` / `long_press` / `drag` 五个动作**真正发出去之前**比对，窗口挪了/缩了就直接返回 `VIEWPORT_CHANGED` + 重拍一张，而不是拿旧坐标点空。`observe.ts` 的 `ObservedScreen` 带 `bounds`，回给模型的字段里用 `stripScreenBounds()` 去掉它（别让模型看见内部矩形）。
  - **球占桌面**：判定"这是不是球在用的会话"从**看 preset** 改成**看成员集合**——`ScreenOwnerState` 加 `ballSessions`，宿主 `publishScreenOwner()` 每次认领就登记一个；读不到集合（旧宿主）才退回原来的 preset 规则。原来的毛病是：主窗开一个同样跑 `computer-use` preset 的 chat，球一占桌面，那个 chat 会**同时丢掉 `pwsh` 和 GUI 工具**，而且看起来像"某个模型不行"。
  - 顺手补了上游同提交里的 `system-prompt/assemble` 防崩（`!Array.isArray(nextAssembly.tools)` 直接返回）——我们现在的 `plugin.ts` 只靠"Windows 永远是 millifraction"才没炸。
  - **没有**动的：`defaultMillifraction()` 仍是 `platform === 'win32'`（不切 pixel 模式），`registerModeTool()` 在 millifraction 下是空操作。
  - 冲突只有一处：上游把「圈选首帧」塞进了 `agent/pre-step`，我们没这条功能，取我方。
  - 验证：`computer-use` 331 通过 / 1 失败（既有 `preset.spec.ts`），比 dsh.121 多 5 例；`host` typecheck 干净、`screen-owner` 用例 2/2；装机后 `dist` 里 `VIEWPORT_CHANGED` / `boundsStillMatch` / `ballSessions` 共 11 处命中。

- **Computer Use 观察图压到 1280（2026-11-28，宿主 `0.2.0-dsh.121`，移植上游 `3a89f1f` 的一半）**：
  - 动机：屏幕物理 2560×1600，`capturePng` 原来全尺寸 BitBlt + 全尺寸 PNG 编码，而视觉编码器会把长边悄悄缩到约 1666——多出来的像素既费编码、费 IPC、费字节，模型也没真看到。
  - 改法：`raster.ts::clampedLongEdgeSize()`（等比、只缩不放、最小 1px）→ `backend.ts` 的 `CaptureOptions.maxLongEdge` → `windows.ts::capturePng(bounds, options)` → `windows-native.ts` 用 `SetStretchBltMode(HALFTONE)` + `StretchBlt` **在 blit 期间**缩放（不是编码后缩），光标按 `target/源` 比例重定位；`observe.ts::OBSERVATION_MAX_LONG_EDGE = 1280`，传 `maxLongEdge: null` 可回全尺寸。
  - **坐标不受影响**：Windows 上 `defaultMillifraction()` 为真，点击坐标是按逻辑屏幕的比例，与栅格像素无关。**没有**跟着上游把默认改成 pixel 模式（那必须先有视口守卫，见待办）。
  - 差点漏掉的坑：`index.ts` 与 `overlay-guard.ts` 两层后端包装原来只转发 `(screen, signal)`，第三参会被吃掉——而悬浮球正常路径正好经过 overlay guard，不补的话压缩静默失效。
  - 验证：`tsc`（computer-use + host）干净；`raster/observe/tools/windows` 四个 spec 71 通过；新增 `clampedLongEdgeSize` 4 组用例。装机后 grep 产物确认 `clampedLongEdgeSize`、`SetStretchBltMode`、`?? 1280` 都在。
  - 真机实测（复位后 23:19 起 `dsh-orb: version 0.2.0-dsh.121`；直接调产物里的 `createProductionWindowsOps().capturePng` 抓整屏 2560×1600）：

    | 参数 | 栅格 | PNG | 耗时 |
    | --- | --- | --- | --- |
    | 不传（原生） | 2560×1600 | 272 KB | 174 ms |
    | `maxLongEdge: 1280`（默认） | 1280×800 | 101 KB | 73 ms |
    | `maxLongEdge: 640` | 640×400 | 32 KB | 51 ms |

    即默认档位像素降到 1/4、字节降到 37%、编码时间降到 42%。
  - **已知既有失败**：`preset.spec.ts` 断言 `packages/bundle/cordis.patch.yml` 含 `one short sentence of normal reply text`，我们分支早就换掉了那句提示词（该文件受跟踪、本次未改、`Reply first` 命中 0 次）→ 与本改动无关，要修得连测试一起改。

- **文件真的能读（2026-11-28 实测，宿主 `0.2.0-dsh.120` 起）**：`prepareAttachments` 不再往 prompt 里塞 `file` 块（那句"本环境读不到"会把她引偏），改成另存一份到 `D:\dsh-home\dsh_orb\inbox\` 再在文字里给真实路径。真机验证：用户手机发 `.xlsx`（19 KB）→ 落进 `inbox` → 她**自己**用 Python 3 + `openpyxl`（`data_only=False`、逐格读 `A1:AG68`）读完整张表，写出 299 行结构化摘要。
  - 抽查过不是编的：源表 1 张 `Pinout`、`A1:AG68`、915 个非空单元格（834 文本 + 81 数字）、10 处合并单元格，与她摘要里的数字**逐个吻合**。
  - 同一批还验了 `.pdf`（5.5 MB）→ 她自己转出 `.txt` / `.md`。**结论：不需要在宿主加 office 文本抽取**，她有 python 就够了。
  - 教训：判定"她能不能看文件"只认一条——**她能不能说出文件里的内容**；气泡里出现卡片只说明元数据通了。

- **手机端界面重做 + 发图发文件（2026-11-26，宿主 `0.2.0-dsh.119` / 应用 1.0.10，协议 1 → 3）**：
  - 界面按 Kimi 那套重排：白底、黑色主按钮、灰底圆角输入卡，卡里左边圆形「+」右边圆形「↑」；助手消息不套气泡、只有 26px 渐变头像；空状态是「你好，我是阿岚」加两个建议胶囊；附件以缩略图横排在输入框上方。图标由用户给的原图派生（`tools/make-icon.py`：把自带圆角用背景渐变拟合填平，再缩到 512），真机上主屏已确认。
  - 发图：`PhotoViewPicker` 相册最多 9 张、`cameraPicker` 拍照（`saveUri` 指沙箱，不进系统相册）。图片统一 ImageKit 解码 → 长边 1600 → JPEG q88，顺带把 HEIC 转掉；气泡里按真实宽高比画缩略图。
  - 发文件：`DocumentViewPicker` 不限后缀（zip/docx/xlsx/pptx/pdf/m4a 都行），一次 5 个；气泡里是带后缀和大小的小卡片。
  - 宿主新增 `POST /upload`、`GET /attachment/<id>`（同一个 Bearer 令牌）；用户 block 带 `attachments`，快照与重放都保留，所以重连、重启后历史里的图还是图。
  - 五个坑都记在 `docs/12-mobile.md` §10：元数据要抢在 block 之前登记、`attachments` 必须进 `inject`、`Image()` 要 `file://`、文件名百分号编码可能叠两层、存储层截断 120 字符会切在 `%XX` 中间。
  - 真机验证：图片气泡（微信截图、长截图）、文件卡片（docx 484 KB / m4a 194 KB）、桌面图标都确认过；模型能准确描述收到的图。

- **显示框自动跟随最新内容（2026-11-24，`0.2.0-dsh.114`，移植上游 `60c499a`）**：把原来"每帧算 `nearBottom < 120` 再贴底"的粗糙逻辑换成 `followBottom` 状态机——程序化滚动有时间窗不误判、`ResizeObserver` 观察 transcript 和每个块处理帧后布局（代码高亮/KaTeX/图片/输入框变高）、发送与新用户消息强制贴底、切会话回底、上滚时出现「回到底部」胶囊。用 `git apply -3` 三方合并，4 处冲突逐个收（不引入划词/圈选的 `lassoId`）。helper 测试 124/124、`tsc` 干净，详见 `docs/04-addenda.md` §37。
- **TTS 模型钉到 Hub commit（2026-11-24，`0.2.0-dsh.113`，借鉴上游 0.3.x）**：下载 URL 从 `resolve/main` 改成 `resolve/<commit>`，三个修订号写在 `packages/voice/src/manifest.ts`（`TTS_ZH_REVISION` / `TTS_EN_REVISION` / `TTS_VOCODER_REVISION`），`voice-download.ts` 新增 `hubResolveUrl()` 并把 `revision` 串到 `downloadHubFile()`。动机：`main` 是可变引用，上游重传同名文件会让摘要校验失败。落地前逐个 `curl -I -L` 验证三个文件都是 200 且字节数与下载器一致；计划书与实施记录见 `docs/13-tts-revision-pin-plan.md`，上游其它能力的取舍见 `docs/11-upstream-triage.md` §四。
- **手机端语音播报 + 后台通知（2026-11-24，宿主 0.2.0-dsh.112 / 应用 1.0.1）**：宿主新增 `mobile-audio.ts`（`MobileAudioOutbox`，宿主单调序号、PCM16 单声道 WAV，最近 24 段 / 12 MiB），`voice.ts` 的 `mirrorAudio()` 把**正在播放的同一份 PCM** 镜像给手机（通义只在 `onDone` 后镜像，停止/出错的句子不发），`mobile.ts` 增加 `voice-audio` / `voice-audio-stop` 事件与 `GET /audio/<seq>.wav`（Bearer 或 query token，401/404 分明）。手机端 `VoicePlayer.ets` 下载到沙箱后 `AVPlayer.fdSrc` 顺序播放，`ReplyNotifier.ets` 在后台发本地通知（ID 1001、只显示「她回复了」），`module.json5` 加 `dataTransfer`/`audioPlayback` 后台模式与 `KEEP_BACKGROUND_RUNNING`。真机验证：能出声、后台收到通知、回应用后通知清除；**没有 Push Kit，杀进程后收不到**。细节和三个坑（`ForEach` 键导致流式截断、键盘 `OFFSET` 顶飞、`personaName` 与人设正文不一致）见 `docs/12-mobile.md`。
- **Windows 本地常驻 + 公网中继（2026-11-22，2026-11-24 复验）**：`D:\dsh-home\dsh-orb\mobile-deploy` 下有计划任务 `AlanMobileLocal`、受限反向隧道（只允许 `127.0.0.1:17381`）、单实例 Mutex、指数退避重连和状态查询；说明见 `deploy/alan-relay/LOCAL-WINDOWS.md`。2026-11-24 复验：任务重新拉起后服务器侧 `127.0.0.1:17381` 有监听。公网 `alan.evanyuepersonalagent.site` 仍不可用，但服务器侧是好的：80/443 由 `alan-caddy`（caddy v2.11.9 改名，跑在 `alan-relay` 的 systemd --user 下，配置 `/var/www/alan/config/Caddyfile`）占用，系统级没有 caddy 属正常；真正原因是 ClientHello 之后约 16 ms 收到 TCP RST，`example.com`、`google.com` 和境外节点同样被 reset，指向未备案域名的 SNI 入站过滤（腾讯云上海，`*.site` 未备案），另有 ufw 未放行 `80/tcp` 的配置缺口。详细取证与可选出路（备案 / 海外机器 / Cloudflare Tunnel / 非标准端口）见 `deploy/alan-relay/LOCAL-WINDOWS.md`。
- **手机端第一版（2026-11-21）**：`packages/host/src/mobile.ts` 是独立 WebSocket 网关，令牌鉴权，复用 `OrbRuntime` 的会话/记忆/流式块；`apps/alan-mobile` 是 HarmonyOS NEXT / API 26 原生工程，当前只做同一 Wi-Fi 下的文字聊天、历史快照、停止和重连。启用文件是 profile 的 `orb-mobile.json`；部署和边界见 `docs/12-mobile.md`。2026-11-22 已用本机 DevEco 26.0.1 / SDK 26.0.1 / hvigor 6.26.20 跑通签名 `assembleHap`，并在 Mate 60（API 26）安装、连接和完成一次真实问答；兼容下限 26.0.0、目标 26.0.1，签名配置 `.sign/` 不进 Git/源码包。
- 上游 4 个 PR 全部 rebase 到 0.2.0：#29、#30 判定「上游已自行修复」并关闭；#35（halt 复位）、#36（.gitattributes）保持可合并。
- `#89`：补 2026-10-29 重导出的中文 Matcha 摘要 `78a9fd17…`。
- **对话风格**：`chat-style.json` + 设置页卡片 + `orb:chat-style` 段落（order 1760，排在 Computer Use 政策之后），只作用于悬浮球会话，改完下一句生效。
- **语音总开关**：球右键菜单「语音（唤醒 / 输入 / 播报）」，与设置页同一份 `voiceEnabled`。
- **彩带**：从「跟随被操作窗口」改成「挂屏幕边缘」（helper `showFrame` 按 `display.bounds` 内缩 16px）。
- **第三个播报后端**：`custom-tts.ts`（肥鱼 `/v1/speech` → 轮询 job → WAV 解码 → 播放），设置页第三段「自建（肥鱼）」。
- **更新渠道**：`update.ts` 的 `fetch()` 默认返回 undefined，不联网；`DSH_ORB_ALLOW_UPDATE=1` 是逃生口。
- **常驻 TTS 引擎**（2026-10-31 深夜）：`feiyu_runtime/tts.py` 拆出 `Session`（加载一次、按 style 换 llm 权重）+ `serve()` 常驻循环，`feiyu_runtime/worker.py` 加 `--serve`；服务端新增 `feiyu_voice_service/resident.py` 按「包 + 运行时 profile」缓存常驻进程（协议行走独立 fd，fd 1 重定向到 `jobs/resident.log`），`jobs.py` 的 `speech + managed` 任务直接走常驻，只有启动失败才回落单发。
  实测：首句 67.3 s（其中启动 42.9 s = 校验 6.9 GB 哈希 + 模型加载 17.3 s，首个请求另有 24 s 的 XPU 首次调用预热），随后 **9.7–13.1 s/句**；同一文本两次输出字节级一致（CPU 采样器 + 每请求重置种子）。对比单发路径 42–49 s/句。
  可靠性：手动 `Stop-Process` 杀掉常驻进程后，下一个任务自动重启（61.8 s 冷启动）并成功，再下一个回到 12.5 s；`max_jobs=200` 到期自动回收，避免 XPU 显存长期碎片化。
- **XPU 性能剖析（2026-10-31 深夜，`probe/profile_xpu.py`）**：稳态 12 s/句的锅不在 GPU，而在 **`prepare()` 硬编码的 4 线程**——解码每 token 有真实 CPU 侧工作（采样、cache 记账），4 线程把 47 ms/token 拖到 72–93 ms/token。`feiyu_runtime/tts.py` 改成 `OMP_NUM_THREADS=8` + `torch.set_num_threads(8)` 后，**2.5 s 音频稳态 6.3–6.7 s（rtf 1.7–2.5）**。
  拆解（温暖进程，单句 2.7 s 音频）：LLM 解码 75 token × 47 ms ≈ 3.3 s、flow ≈ 1.0–1.1 s、hift ≈ 1.2–1.3 s、采样 0.5 s、前端/misc ≈ 0.5 s。首次调用另有 flow 2.4 / hift 2.3 s 的 lazy 开销，之后 hift 只要 0.13 s。
  半精度全是负收益（同样文本、同样 token 数）：bf16 权重 494 ms/token、fp16 权重 360 ms/token、fp16 autocast 总计 15.2 s（flow 4.65 / hift 3.55）。这台机器 fp32 matmul 6.5 TFLOPS、fp16 37 TFLOPS，**硬件有余量，是 torch 2.11 XPU 的 kernel 路径吃不到**；IPEX / torchao 均未安装。
  显存与内存：设备侧只占 **3.2 GB**（llm 2.02 + flow 1.33 + hift 0.08，fp32），峰值 3.4 GB；进程 RSS 12.4 GB 的大头是**先在 CPU 上把 7 GB 权重全加载一遍**（AutoModel 后即 7.6 GB）+ iGPU 共享显存 3.2 GB + speech_tokenizer ONNX 0.97 GB。
  提示缓存：`Session.speaker()` 在首次请求时把参考音前端（0.97 GB ONNX 分词器 + campplus）缓存成 `feiyu-<style>-<ref 前 12 位>`，之后每句只做文本分词。A/B 验证：`FEIYU_TTS_SPK_CACHE=0` 关掉与默认打开，同一文本输出 sha256 完全一致（`ac1afc3f…`），数值透明；每句再省约 0.8 s。
  当前稳态：**2.5–2.8 s 音频 → 3.9–5.2 s（rtf 1.4–2.1）**，冷启动约 35 s（校验 + 加载 + 首次调用预热）。对比最初的单发 42–49 s/句，约 9–10 倍。
- **rtf > 1 是天花板（2026-10-31 深夜，定论）**：合成比播放慢，句间静默不是 bug 是算术；「说一段卡一段」= 队列每句都要等合成完。两轮尝试：
  - `torch.compile`（`probe/compile_llm.py`，dynamic=True 编译 Qwen2 解码环）：45.8 → **41.9 ms/token，仅 1.09×**，rtf 仍 1.5。解码是带宽墙（fp32 权重 2.02 GB/token ÷ 42 ms ≈ 48 GB/s），不是发射开销，编译救不了。
  - 流式（`POST /v1/speech/stream`，CosyVoice 原生 `stream=True`，25 token 一块）：首块 3.2 s，但**每 2–3 s 才产出 1 s 音频（0.4× 实时）**，播放器必然欠载。端点保留但不接线。
  - 结论：这台机器 + torch 2.11 XPU 上，CosyVoice3 只能做「朗读」不能做「对话」。
- **双引擎投放（离线兜底）**：对话可走自带本地 Matcha（`D:\dsh-home\dsh-orb\voice\tts\matcha-icefall-zh-baker`，ONNX 3 步，rtf ≪ 1，无缝），`orb-voice.json` 的 `ttsBackend` 已切 `local`（备份 `orb-voice.json.bak-dual`，肥鱼字段全部保留）；朗读/要音色时在设置页切回「自建（肥鱼）」。若日后要「音色好又实时」，走 orb 自带的通义后端（`qwenApiKey` 已填入并验证，见下条）。

- **语音引擎最终状态（2026-10-31 收盘）**：
  - 对话 → **通义（百炼）实时 TTS**：`ttsBackend=qwen`、`qwenVoice=Bella`、`qwenSpeed=1.4`；端点 `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-tts-flash-realtime`（写死北京地域，国际站 key 不通用）。
  - Key 验证（本机 curl，2026-10-31）：`qwen3-tts-flash` HTTP 200 出音频；`qwen-tts` / `qwen-tts-latest` 404 `Model not exist`；`qwen3-tts-flash-realtime` 在 HTTP 上回 `current user api does not support http call`——**只走 WebSocket**，正是球用的那条。
  - 音色是**预置固定**的 48 个，改不了也不能克隆（这个模型）。同一句话实测 F0 / 频谱重心：肥鱼 309 Hz / 3522 Hz；Bella 萌宝 320 / 2698（最接近）、Momo 283 / 2331、Chelsie 234 / 3057、Cherry 236 / 2314。候选音频在 `D:\feiyu_voice\probe\voices\`，参考音 `models/FeiyuVoice-CosyVoice3/references/cute_N01.wav`。
  - 肥鱼（`custom` 后端）配置全部保留，随时切回做朗读；本地 Matcha 仍是兜底（`ttsBackend=local` 时）。
  - 要「肥鱼音色 + 云端速度」只有**声音复刻**一条路：素材 ≥10 s（可用本地肥鱼现生成）→ 百炼建克隆音色 → qwen 后端从 `qwen3-tts-flash-realtime` 换成 `cosyvoice-v2` 的 `/api-ws/v1/inference` 协议（一处代码改动）。用户 2026-10-31 决定「先这样」，未开工。

- **并入 dsh-orb-chat（2026-11-01，0.2.0-dsh.5）**：用户自己写的独立插件 `D:\dsh\dsh-orb-chat`（按工作区生效的闲聊模式）合并进悬浮球：
  - 宿主新增 `packages/host/src/chat-mode.ts`（`parseChatMode` / `renderChatModeBlock` / `syncChatMode` / 旧配置迁移），`preferences.ts` 加 `chatMode` 存取，`routes.ts` 快照加 `chatMode`、新增 `POST /.dsh-orb/chat-mode`（回包带 `chatModeSync` 供设置页显示写入结果）。
  - 设置页新增「闲聊模式（按工作区）」卡片，挨着「对话风格」：开关、工作区路径、名字、人设文本、记忆开关；文本输入 blur 提交，一次编辑一次 POST。
  - 配置搬到 profile 的 `orb-chat-mode.json`；**首次读取自动迁移** `%DSH_HOME%/dsh-orb-chat.json`（只读不改）。
  - 标记块 `<!-- dsh-orb-chat:begin/end -->` 与 `memory/{state,people,diary}.md` 布局保持兼容，现有工作区 `D:\dsh-home\dsh_orb` 原样继续用。
  - profile 里已移除独立插件依赖与 bundles 项（否则会出现两个「闲聊模式」、两边都写同一个标记块）。
  - 测试：`packages/host/tests/chat-mode.test.ts` 5 个用例（解析默认值、名字替换、标记块幂等、工作区不存在报错、关闭时不写文件）全过；client-settings 24 pass。

- **悬停闪烁（2026-11-03，0.2.0-dsh.22，根治）**：上游 issue #74 同款，零回复。
  - 现象：指针移到球上，球先「闪到聊天面板左上角」再弹回右下角，然后展开；收起方向不闪。
  - 真因（**结构性，不是时序**）：`#ball` 收起态是 `top/left: var(--chrome)`（贴窗口左上角），展开态靠 `expand-left/up` 类改贴右下角；而窗口是「以球为锚点朝展开方向长」的。`setExpanded(true)` 先 `setBounds` 把窗口长成面板大小（原点落到面板左上角），后由 `applyDirection()` 打类——**中间那一帧**球仍贴左上角，正好画在面板左上角。等两帧（dsh.20）无效，因为错位发生在尺寸改变的那一帧本身。
  - 修法：新增 `orb:expand-preview`（`geometry.ts::previewExpand()` 只算方向、不动窗口）。渲染端**先**打 `expand-*` 类再 resize：收起窗口 96×96，球从左上角换到右下角位移 0 px，窗口随后朝反方向长，球原地不动。
  - 顺带修：dsh.13 的「已展开就跳过」守卫太粗——它吞掉了 `clamp()` 在松手时的重新贴边（面板开着拖动、松手换方向），导致窗口不移动且方向返回旧值（`geometry.test.ts::release layout` 抓到）。改成**目标矩形与现有窗口完全一致才跳过**。
  - 顺带修：渲染端诊断不再读窗口屏幕原点（`drag-input.test.ts` 的不变量），`getContentBounds`/`getPosition` 的类型缺口用窄化断言补上，`tsc` 全绿。
  - 新增用例 `expand preview`（四个象限：预告方向 == 实际展开方向，且预告不触发 `setBounds`）。helper 全量 123 pass。

### 已完成（早期记忆与稳定性批次归档，dsh.89–dsh.103）

- **记忆改成主题式（2026-11-14，0.2.0-dsh.89，已验证生效）**：参照 openclaw 的 `MEMORY.md` + `memory/YYYY-MM-DD.md` 两层结构重做。
  - 新增 `memory/MEMORY.md`：按主题分节（关于他 / 工作与设备 / 约定与偏好 / 🚨 踩过的坑），一条一行带日期；上限 150 行 / 约 3500 字。第一版已从 state/people/diary 蒸出来，50 条。
  - `diary.md` 降级为**原始流水，退出注入集**（仍在写、仍能 grep）。之前每轮往里塞 800 字流水，其中还有 `2026-11-14 上一段聊到：- **offer 这条最要紧**…` 这种把 Markdown 当句子的垃圾——是 `archiveShortMemory()` 取摘要第一行造成的，已改成先剥列表符号和粗体。
  - 注入上限 6000 → **3800**（实测整块 3574）。主题节 **1800**、处境 1000、短期记忆 560、人物印象 420。
  - 取舍规则：**按文件顺序取**，不按分数抢。按分数抢过一版，把「agent preset 写错会让宿主 fatal load failure」「肥鱼 XPU 出静音」这类最贵的教训挤掉了——因为技术教训天然比日常碎事旧，而「越新分越高」只认日期。文件是人整理过的，顺序本身就是权重。
  - **不赌「让她自己 grep」**：代码里早有实测结论——只靠人设里一句「会话开始先读 memory/」，四十多个回合一次没读过。所以主题记忆照样整份注入，只是内容换成蒸过的条目。
  - `orb.ts::memoryPrefix()`：整块**只投一次**，换会话或记忆内容变了（sha1 比对）才重发，其余轮次给一句指针，另加每 8 轮续投。快照是拼在每条用户消息前面的，不这么做就是同一份记忆按轮次重复计费（40 轮 ≈ 6 万 token）。
  - 夜间任务 `记忆整理（每天）` 04:19 的提示词已同步改成「把 diary 蒸进 MEMORY.md 主题节、同主题合并改写、越重要越往前」。
  - 验证：`packages/host/tests/chat-mode.test.ts` 10 pass；离线 `renderMemoryBlock('D:/dsh-home/dsh_orb')` = 3574 字，四节全在，只有 1 条（`tar: D:` 那条）被挤掉。重启后实测 `AGENTS.md` 记忆块 3677 字、`## 日记` 节已消失。
  - **踩到的坑（dsh.90 修）**：`MEMORY.md` 里写了一条讲「摘要前要剥掉标记」的笔记，那条笔记本身带着标记原文，于是 `recentDigest()` 的 `raw.indexOf('[用户刚刚说]')` 切在了记忆正文中间——用真实会话记录比对，旧写法取到的是 `` ` 之前那段），否则 short.md 会滚成 55 处标记。 ``，新写法取到 `他在吗？`。修法：新增 `Orb.afterSnapshot()`，标记**从 `<!-- dsh-orb-memory:end -->` 往后**找；`stripMemoryPrefix` 也改用它。教训：记忆正文是用户/她自己写的，不能假设里面没有插件自己的分隔标记。
  - **dsh.90 实测（2026-11-14 21:38）**：一次会话三条用户消息，会话记录里第 1 条前缀 = 整块（转义后 3828 字），第 2、3 条 = 指针（71 字）。`AGENTS.md` 记忆块 3659 字，节顺序 此刻的处境 / 长期记忆（四节）/ 最近聊过 / 人物印象。
  - 遗留观察项（2026-11 记录）：`state.md` 与 `MEMORY.md` 个别条目曾重复，交给 04:19 夜间整理合并（主题注入与指针续投本身已验证）。
  - **夜间整理第一晚（2026-11-15 04:20，任务照新提示词跑）**：`MEMORY.md` 28 → 30 条 / 2547 字，四节结构保住，合并到位（「三关 + topology」并一条、「0.6.2 + 0.6.1 + 发版闸」并一条，新增「我判错过的」自省条）；`state.md` 4025 → 1622 字节；`diary.md` 打了 `→MEMORY` 标记；`short.md` 删掉已死条目；`people.md` 13 条长堆 → 90 字（技术结论搬走，雷点留）。四份原文都进了 `archive/2026-11-15-*`。
  - **暴露的尺寸错配（dsh.91 修）**：给的写作上限「3500 字」和真正的注入预算 `MEMORY_TOPIC_BUDGET` 1800 对不上，30 条里有 7 条被截在提示词外。改成 2600（`MEMORY_INJECT_MAX` 3800 → 4400），实测整块 4250 字、30 条全进。夜间提示词的上限同步改成 **45 行 / 2400 字**，并加了一句「已经定案、只作备查的结论搬进 MEMORY.md，state.md 里删掉，别两边都写」。
  - 教训：**预算常量和写作上限必须是同一个数**。两处各写一个（1800 / 3500），第一次跑就露出来。

  - **第二晚（2026-11-16 04:20）跑顺了**：`MEMORY.md` 45 行 / 2314 字 / 28 条，正好压在新上限（45 行 / 2400 字）里；`state.md` 降到 1218 字节。离线 `renderMemoryBlock` = **3850 字，三节全进、没有一条被挤**（前一晚是 4250 字且挤掉 7 条）。说明「写作上限 = 注入预算」这条对齐之后，夜间任务能自己维持住尺寸。
  - **宿主堆损坏（2026-11-15 23:45，dsh.103 修）**：宿主以 `0xC0000374 STATUS_HEAP_CORRUPTION` 崩过一次，崩前最后一条日志是 `spill-policy: the current model has no image token calculator`（刚处理完一张图）。这种崩溃只能来自原生模块。**根因定位到官方 CUA 驱动**（`cua-provider` + `cua-driver`）：它们不注册任何工具（2026-11-13 实测 0 个），唯一作用是往宿主进程里加载一个原生截屏/注入模块。**已从 preset 删掉**，用户确认不再崩。教训：宿主要背的原生代码越少越好，**零功能的原生插件一律删**。
- **语音「叫名字没反应」（2026-11-04，0.2.0-dsh.26，已解决）**：
  - 现场证据：抓音助手单独跑 `rate≈15.7k/s peak=0.707`（有声音），而子进程里 `mic alive ... kind=cpal peak=0.001`——**采样在涨、内容是零**。唤醒词配置无误（`%TEMP%\dsh-orb-kws-<pid>.txt` = `j iā l ín @家琳`，`tokens.txt` 里 `j`/`iā`/`l`/`ín` 都在）。
  - 两个结构性原因：`node-cpal` 在这台机器上给零值流，而它自带的静音探测要求**严格全零且只看开头一秒**，一串 0.001 底噪就能骗过；`NativeCapture` 只在 `ready` **之前**上报退出，`ready` 之后再崩就永远静默——一次崩溃 = 永久失聪。
  - 修法：起播 2 秒按峰值判零值流立刻切抓音助手，并把结论写进 `D:\dsh-home\dsh-orb\voice\capture.json`（下次启动零等待）；抓音看门狗（4 秒无 PCM 重启，一分钟三次失败如实报「没在听」）；`ready` 之后退出也上报；每 10 秒心跳 `mic alive samples=… peak=…`。
  - 实测：`15:31:59 peak=0.530` → `15:32:11 kws hit label=家琳 mode=wake` → 「我在呢」`first-audio=7680` → `15:32:22 asr text=终于能听到我说的话了。` → 起回合。
  - 注意：回合进行中 kill 子进程会打断这一轮，宿主不会补 `endTurn`，面板会一直显示「在忙」——验证时别在回合中途重启。

- **悬停时球「闪到面板左上角又跳回来」（2026-11-15，dsh.102 兜底消除跳变 + 后续 expand-preview 修正锚点，已解决）**
  - 现象（用户原话）：「鼠标一移到悬浮球上，它闪一下跳到悬浮窗的左上角，然后又闪回原位」。球外是**灰环**（`body.expanded #ball` 的 1px 描边），**不是橙环**，所以不是 `pinned` 态。
  - 已排除：不是 GIF 重播（删动画无效）、不是面板透明度（改过渡曲线/删过渡无效）、不是「球贴哪个角」（把 `#ball` 默认改成 `right/bottom` 无效）、不是布局滞后一帧（`dsh.100` 在 resize 前等两个 rAF，无效）、子智能体列表每秒重建 DOM 已节流（无效）。
  - 硬数据：悬浮窗收起 `144×144 @ (2435,816)`，展开 `516×666 @ (2063,294)`（物理像素，屏 2560×1600 @150%）。**窗口原点往左上挪了 (372,522)**——球在窗口内的正确偏移从 `(12,12)` 变成 `(372,522)`。
  - 下一轮从这里开始，**别再动 CSS**：
    1. **宿主分两步改窗口**：先 `setBounds` 到新原点（尺寸还是 96×96，或反之），再改尺寸——那一帧球就在新原点附近 = 面板左上角。查 `geometry.ts::expandedOverlayBounds` + `main.ts::setExpanded` 是不是只调了一次 `setBounds`。
    2. **根治**：新增一条 `geometry` 消息，把 bounds 和球的**窗口内绝对偏移**一起给渲染端，`#ball` 用 `left/top` 像素定位，不再靠 `expand-*` 类推断自己是哪个角。
  - **结局（2026-11-15 晚，dsh.102）**：`setExpanded` 已确认是**一次原子 `setBounds`**（`geometry.ts:391`），所以不是宿主分两步。剩下的一帧是 OS 把「旧布局的内容」呈现在新原点上，渲染端拦不住。**采用兜底：搬家期间给 `body` 挂 `repositioning`，`#ball { opacity: 0 }`，落地后一帧移除、70ms 淡回。**用户实测确认：跳变消失，变成「球短暂消失再出现在右下角」。总不可见约 100ms（1 帧等待 + IPC + 1 帧 + 70ms 淡入）。
    ⚠️ **别删 `setExpanded` 里那行 `classList.add('repositioning')`**，删了那个「飞到面板左上角」的跳变立刻回来。要改成根治，只有两条路：窗口别动原点（面板会往右下长出屏幕），或接管绘制自己合成。
  - 诊断卡点（仍未解决，别再走弯路）：`geometryLog`/`diagLog` 写不进文件——标记在、版本对、`fromBall` 也对，连宿主侧 `expand in/out` 都没写出来；`%TEMP%`、`C:\Windows\Temp`、`D:\dsh`、`D:\dsh-home\dsh-orb` 都放过标记。怀疑 helper 的 `os.tmpdir()` 与预期不同。要用就得把路径改成 `app.getPath('userData')`（已知 `D:\dsh-home\dsh-orb\helper-data\de9c066024c13cbf`）或加环境变量开关。
  - 观测手段的教训：`gdigrab`（GDI）和 `ddagrab`（Desktop Duplication）都**拍不到面板**（球能拍到），录出来面板区域纯白；`PostMessage` 投点击能把窗口撑大但**面板是空壳**；真实光标 `SetCursorPos` 悬停**根本触不发**展开（面板区域 360 帧亮度恒为 243.6）。本机的一切「复现」都不能当证据，只能靠用户录屏。

- **语音打断 + 停顿余量（2026-11-01，0.2.0-dsh.2；后续已被 dsh.146+ 全双工体系取代）**：
  - 打断：播报期间照样把音频喂给 VAD（`child.ts::onAudio` 新增 `watching` 分支），VAD 开口后若**持续说话 250 ms** 就 `stopSpeak()` 并 `emit({type:'barge-in'})`；宿主 `voice.ts::onChild` 收到后 `apply({type:'stop'})` 清空播报队列，避免它接着念下一句。250 ms 去抖是为了挡住回声消除的残留。
  - 句末静音阈值从硬编码 0.5 s 改成可配置 `asrSilenceMs`，出厂 **1000 ms**（`VadEar` 与 silero `minSilenceDuration` 用同一个值）。
  - 新设置项：`bargeIn`（bool，出厂 true）、`asrSilenceMs`（300–3000，出厂 1000），写在 `orb-voice.json`，设置页暂无控件。
  - 测试：voice 包 102 pass / 6 skip；host 包 27 pass / 1 fail，`follows the listen mode…` 是**改动前就有**的 EPIPE 偶发（`git stash` 在干净树上可复现）。
  - 装包经验（2026-12-22 统一口径，与 `AGENTS.md` 对齐）：每次递增版本号产出**新文件名** tgz，并把 profile `package.json` 的 `dsh-orb` 指向新文件；需要删 `node_modules/dsh-orb` 强制解包时，必须在重启 DSH 前**删目录 + install 连着做完**，不要只删不装让运行中的 DSH 去读空目录（当年麦克风不可用就是只删后目录缺失导致的）。

- **肥鱼 TTS 服务**：已装完（模型 6.94 GiB、XPU 推理环境诊断 success、服务端 `.venv` 就绪、服务跑在 127.0.0.1:9880，`/health` 返回 ok）。
  早期 XPU 故障经过已压缩备查：最初 `flow.inference` 报 `level_zero` OOM（error 39）与 `DEVICE_LOST`（error 20），驱动升级后 OOM 消失但输出静音（`Invalid TTS output`）；`PYTORCH_ENABLE_XPU_FALLBACK=0` 与强制 math SDPA 均无效。CPU 路径虽可用但慢（0.84 s 音频约 19.5 s，~23× 实时）。
  **XPU 已修好（2026-10-31 深夜）**：根因是 **采样器跑在设备上、XPU 的 RNG 从未被 `set_all_random_seed` 播种**（它只种 CPU 和 CUDA）。短句时抽到 `speech_token_size+1/+2`（`ignore_eos` 只屏蔽 `+0`），解码循环两种子就 break → 静音 → `Invalid TTS output`。
  证据：同一文本 CPU 21 token / 0.84 s / absmax 0.328，XPU 2 token / 0.08 s / absmax 7e-4。
  修复：新增 `feiyu_runtime/xpu_sampling.py`（把 top-p 采样搬到 CPU，跨后端一致），`feiyu_runtime/tts.py` 在 xpu 分支安装它。修复后 XPU 21 token / absmax 0.325，服务连续三次 success。
  性能：单发路径每句 42–49 s（每个任务重载 6.9 GB 权重）；常驻引擎已落地，稳态 9.7–12.3 s/句，见「已完成 / 常驻 TTS 引擎」。
  诊断脚本在 `D:\feiyu_voice\probe\`：`probe_tts.py`（分阶段统计 + `--cpu-sampling`）、`cmp_llm.py`（逐层对比 CPU/XPU）、`warm_test.py`（连续三句冷/热耗时）、`determinism_test.py`（同文本两次比对字节）、`resident_probe.py`（服务同款 venv 复现常驻启动）。

### 待办

> 2026-11-28 逐条对代码核过一遍，原来的 1/3/4 条其实早就做完了，撤下来记在下面「已清掉的」。

**要人定的一条**

1. **语音输入换成 DSH 同款 ASR**：`asrBackend` 现在默认 `cloud`（写 `local` 才回 sherpa 本地模型），所以「换不换」只在离线那一路有意义。待用户选：只换模型文件，还是改调 `ctx.speechToText`。唤醒词必须留在子进程。

**按触发条件排队（有东西了再做）**

2. **pixel 坐标模式**：守卫已经落地（`dsh.122`），理论上可以试着把 `defaultMillifraction()` 从 `platform === 'win32'` 改成 `false`。但**没有证据说明像素模式对我们更好**——我们现在是 millifraction，坐标按比例，和截图尺寸无关。真要切，先拿一天的实际操作比对命中率，别凭上游"全平台改 false"就跟着改。
3. **DSH 升到路由默认 `auth: 'required'` 时放行 helper 令牌**（上游 `54b3beb`）：`/.dsh-orb` 前缀下的头像、附件、快照、手机端 `/upload`、`/audio/<seq>.wav` 全在一条 prefix 上，升级当天不放行就是白屏 + 401。判据和改法见 `docs/11-upstream-triage.md` §4.2。
4. （可选）**声音复刻**：把肥鱼音色搬到百炼 CosyVoice，需要生成 ≥10 s 素材 + 改 qwen 后端协议。仅当肥鱼重新上场才提。
5. （可选）**句间预取**：若日后用肥鱼做对话，把「播完再合成下一句」改成「边播边合成下一句」，句间静默 ~5 s → ~2 s；受 rtf≈1.5 限制，仍无法完全无缝。
6. （可选）流式端点 `/v1/speech/stream` 已实现未接线，等引擎 rtf < 1 再接。
7. **后续再议：把阿岚本体从 Windows 迁到服务器**（用户 2026-11-22 明确暂缓）。届时要整体迁移人设、记忆、会话、模型/语音密钥和工具运行环境，不是只搬插件；服务器只调云端模型/TTS，仍不做本地模型推理，也不碰现有 `new-api` 容器。当前公网中继仍以电脑为本体，不为此预留额外服务。

**已清掉的（核实过，不用再做）**

| 原条目 | 核实结果 |
| --- | --- |
| 端到端试听通义 | `orb-voice.json` 就是 `ttsBackend=qwen`，dsh.112 起手机播报镜像的就是它的 PCM，真机出过声 |
| 设置页「插件更新」卡片移除 | `packages/client-settings/src` 里 grep「更新」零命中，界面上早就没有；剩下的是被 `update.ts` 关掉的宿主机制 |
| 版本号改 `0.2.0-dsh.N` | 已递增到 `0.2.0-dsh.166`；注意 `pack.mjs` **不自动加版本**，每次出包需手动改 `packages/bundle/package.json` |
| 迁私有仓库 | 2026-11-28 建 `private`（`github.com/XiangyuYue/dsh-orb`）；2026-12-22 起主远端为 `fork`（`XiangyuYue/dsh-orb-cordis`），`private` 仅留档 3 条分支 |
| 手机发来的 office 文件由宿主抽正文 | **不需要**：2026-11-28 实测她拿 `inbox` 里的 `.xlsx` 自己跑 openpyxl 读完整表，`.pdf` 也能自己转 txt/md，见上方「文件真的能读」 |

## 5. 环境坑（都踩过）

| 现象 | 真因 | 解法 |
| --- | --- | --- |
| `git ... cannot create standard input pipe` | 沙箱禁止 git-remote-https 建管道 | 用 danger-full-access |
| `pnpm install` 卡在链接阶段、CPU 打满无产出 | 沙箱文件拦截 | danger-full-access，13 秒完成 |
| `ERR_PNPM_OUTDATED_LOCKFILE` / 校验不一致 | 本地 tarball 内容变了 | `pnpm install --no-frozen-lockfile --update-checksums` |
| `tar: Cannot connect to D:` | GNU tar 把 `D:` 当主机名 | `cd` 到目录用相对路径解压 |
| `git clone` 报 proxy 127.0.0.1 拒绝 | 本地代理偶发掉线 | 先 `net.connect(7890)` 测端口再重试 |
| `uv` 报 `Failed to initialize cache` | 默认缓存在 AppData，沙箱不可写 | danger-full-access |
| 测试 `spawn EPERM` | vitest / client-settings 用例 fork 子进程 | 单跑用 `--test-isolation=none`；fork 类用 danger-full-access |
| 常驻 worker 每次都被判「启动失败」、任务回落单发 | 握手只读了**第一条**事件；worker 先发 `{"event":"starting"}` 再发 `ready` | 循环读到 `ready` 或 `error`；回退原因要 `append` 到 `inference.log`（`run_logged` 用 `w` 打开会覆盖） |
| 改了代码、打了包，装完 `grep` 还是旧的 | tarball **文件名没变**时 pnpm 直接说 `Already up to date`，根本不重新解包 | 每次出包都改版本号（`0.2.0-dsh.N`），路径变了才会真装；装完必须 `grep` 产物里那句改动确认 |
| 删掉 `fork` 某分支后，上游 PR 突然被关闭 | 该分支是上游 PR 的 head；GitHub 在 head 分支被删时自动 close（未合并）对应 PR | 删前查上游 open PR 的 `headRepository`；误删后把原 SHA 推回同名分支再 `gh pr reopen` |

## 6. 常用命令

以下命令在 **PowerShell**（本机默认 pwsh）执行；每次出包版本号递增，不要用旧的固定 `dsh-orb-0.2.0.tgz` 路径：

```powershell
# 0. 先手动递增 packages/bundle/package.json 的 "version"（例如 0.2.0-dsh.168 -> 0.2.0-dsh.169）
#    pack 脚本默认读取该字段，产出仓库根目录 dsh-orb-<version>.tgz，不会自动改版本号。

# 1. 构建 + 打包（在 D:\dsh\dsh-orb-cordis）
$env:CI = 'true'
pnpm build; if ($LASTEXITCODE -ne 0) { exit 1 }
pnpm --filter dsh-orb run pack; if ($LASTEXITCODE -ne 0) { exit 1 }

# 2. 把新 tgz 文件名写进 profile 的 package.json（替换 <version>），再重装
#    例：D:\dsh-home\profiles\desktop\package.json -> "dsh-orb": "file:D:/dsh/dsh-orb-cordis/dsh-orb-0.2.0-dsh.168.tgz"
Set-Location D:\dsh-home\profiles\desktop
Remove-Item -Recurse -Force node_modules\dsh-orb -ErrorAction SilentlyContinue
$env:CI = 'true'
pnpm install --no-frozen-lockfile --update-checksums
# 装完核对 node_modules\dsh-orb\package.json 的 version；不自动重启 DSH（由用户决定何时重启）

# 单元测试（无子进程）
node --experimental-transform-types --disable-warning=ExperimentalWarning `
  --test --test-isolation=none --test-force-exit packages/host/tests/runtime.test.ts

# 类型检查
npx tsc --noEmit -p packages/host/tsconfig.json

# 推送自维护分支（只推 fork，绝不推 origin）
git push fork feat/kernel-0.3-migration
```

## 7. 设计约束

- 提示词只能「追加段落」，**盖不掉** harness identity（`You are an AI agent powered by DeepSeek Harness.`）；要换身份只能让预设 `complete: true` 独占提示词，那会连工具指引一起丢掉，不可取。
- 语音开关是**同一份 `voiceEnabled`**：球菜单、设置页、路由三处必须写同一个文件。
- 自建 TTS 的字段（baseUrl/apiKey/voice/style）与肥鱼协议绑定；换服务只改解析不改播放。
- 彩带窗口是 click-through（`setIgnoreMouseEvents(true)`），所以可以铺满整屏而不会挡点击。

## 8. 待办：Super-agent 第 6 节 Watchdog（**别忘了**）

> 记录于 2026-11-07，当时版本 dsh.41。用户明确要求「先跑一段时间再决定」，别在 Worker 分派还没稳定时就上监控。

> **2026-12-23 前提修正**：dsh.166 已把 `code_agent` / `code_agent_status` / `code_agent_stop` 恢复到球 preset 与白名单（26 项），下面「已有积木」里的 worker 重新可用；但**本节的自动 Watchdog 仍未建设**（目前只有 `armStall`/`checkStall` 的无事件看门狗与 `code_agent` 生命周期）。若要做本节 Watchdog，仍先按下面的证据门槛与用户指示来定：放主窗口/独立 worker preset，还是基于恢复后的球内 `code_agent` 扩展。

**背景**：照 `https://www.bilibili.com/opus/1265361021143351318`（《Super-agent 设计探索》）逐节落地。五节里已完成 2（双层架构）、3.1（Fast/Slow Path）、3.3（Inline & Spill）、4.1（全双工），剩第 6 节 Watchdog。

**现状**：`orb.ts` 里的回合看门狗只看「90 秒没有任何事件」，不看「事件是不是在原地打转」。文章的做法是让一个**独立的、有工具能力的会话**定期审视 Worker 的实质进展，偏航时直接介入。

**动手前先找证据**：等出现下列任一情况再做，否则判据是凭空写的：

- 派出去的 `code_agent` 半天没动静（面板卡片一直转）
- 她在同一个问题上绕圈（连续多轮读同一个文件、反复改同一处）
- 后台任务成功但结果没回流到会话

**已有积木**（别重造）：

- `code_agent` / `code_agent_status` / `code_agent_stop`：Worker 层已通
- `job_output` / `job_list` / `job_kill`：异步执行已通（实测 18 次调用）
- `orb.ts::armStall` / `checkStall`：现成的回合看门狗骨架，可扩展成「进展判断」
- `packages/computer-use/src/code-agent-registry.ts`：Worker 生命周期已在这层

**注意**：`chat` 不是合法 agent preset。合法值：`standard` / `ptc` / `minimal` / `cordis` / `computer-use` / `dispatch`。写错会让宿主以 `fatal load failure` 退出（2026-11-05 踩过）。
