# 上游 PR / Issue 分诊（2026-10-31 首轮）

> 结论基于「标题 + 源码 grep 核对」，不是逐份 diff 审阅。标 ⚠️ 的需要再看 diff 才能定论。
> 上游 0.2.0 = `0655743`。我们只往自己的 `local/orb-build` 移植，不回推上游。

## 一、PR（15 个候选 + 我们自己的 3 个）

| PR | 内容 | 0.2.0 里有没有 | 建议 |
| --- | --- | --- | --- |
| #58 | chord 取消时释放修饰键 | ✅ 已有（`windows.ts` 三处 try/finally + 回归用例） | 跳过 |
| #3 | SHASUMS 走 npmmirror | ✅ 已有（`grep SHASUMS` 命中 host 源码） | 跳过 |
| #56 | 语音输入 + 固定原点窗口 | ⚠️ 0.2.0 的 voice 是另一套设计，已被取代 | 放弃（只挑「固定原点」思路） |
| #60 | Linux KDE Plasma 6 | ❌ 未合（4393 行） | 放弃（我们用 Windows） |
| #65 | Grokbot 吉祥物 | ❌ 未合（42 文件） | 放弃（纯外观） |
| #61 | 独立页眉 / 保持最小化 | ❌ 未合 | 低优先（外观） |
| **#34** | **系统托盘图标** | ❌ `grep Tray` 无命中 | **值得移植**（关主窗口后球的唯一入口） |
| **#26** | **全局快捷键呼出/隐藏** | ❌ `grep globalShortcut` 无命中 | **值得移植**（有设置页开关） |
| **#25** | **配置类报错附排查提示** | ❌ `orb.ts` 无 404/密钥/限流提示 | **值得移植**（低风险） |
| **#1** | **历史对话重命名 / 删除** | ❌ `history.ts` 只有保留策略，无重命名 | **值得移植**（中等） |
| #54 | 双屏拖拽瞬移（displayAt） | ⚠️ 0.2.0 已重构为回调式 `displayAt`，补丁对不上 | 需要重写，非直接 cherry-pick |
| #55 | 显示器拓扑变化后恢复球位置 | ⚠️ 同上，需重写 | 同上 |
| #64 | 松手吸附失效 + pointerenter 竞态 | ⚠️ `snap()` 仍在，DOM 侧未核 | 先复现再决定 |
| #53 | 主窗口按需调用球的 Computer Use | ❌ 功能请求 | 设计级，暂缓 |
| #35 #36 #89 | 我们自己的 | ✅ 可合 | 已进 `local/orb-build` |

## 二、Issue 主题（84 个 open）

按标题聚成 8 类，**未逐条验活**，验活方法见下：

| 主题 | 代表 issue | 备注 |
| --- | --- | --- |
| 运行时下载/安装 | #83 #81 #79 #59 | **0.2.0 发布说明明确写了「Windows 首次安装修复」，大概率已修**，但要验 #83 的 `.partial` 解压 |
| 悬浮球几何 / 多屏 | #74 #62 #49 #54 | 与 PR #54/#55/#64 同源 |
| 窗口外观 / 透明 | #84 #78 #73 #67 #71 | Windows 黑框、Mica 冲突、Mac 遮挡 |
| 语音 | #88 #87 #86 | 启动重念、提问卡期间语音回答被丢、选项不朗读 |
| computer-use 输入 | #77 #76 #72 #68 #57 #45 #39 #44 #43 | 剪贴板堆损坏、坐标偏 1px、修饰键、open_in_finder 黑名单 |
| 转录 / 渲染 | #46 #48 #47 #42 | 死块、LCS、正则回溯、user-data-dir 冲突 |
| 打包 / 发布 | #41 #40 #52 | prepack 缺失、macos 二进制非可执行 |
| 功能请求 | #80 #70 #66 #53 | 截图目录、球上选项、主窗口调用 CU |

## 三、下一步（建议顺序）

1. `pnpm` 侧无风险项先落：#25（错误提示）→ #34（托盘）→ #26（全局快捷键）。
2. #1（历史重命名/删除）单独一轮，涉及路由 + 客户端 + 数据迁移。
3. 几何类（#62/#54/#55/#74/#49）需要先复现，不适合盲合。
4. 语音类（#87/#86/#88）与我们的「对话风格」「自建 TTS」同区，改动要小心。

## 四、0.3.x 上游能力借鉴清单（2026-11-24）

> 基线：我们基于 `0655743`（0.2.0），上游当时是 `390363b`（0.3.1），**领先 91 个提交**。
> 只做"读 diff 后决定抄不抄"，不合分支、不回推。结论分两类：**要落地**（单独写计划书）与**记录在案、暂不落地**。

### 4.1 已落地

| 项 | 上游位置 | 计划书 / 记录 | 版本 |
| --- | --- | --- | --- |
| TTS 模型钉到 Hub commit（`resolve/main` → `resolve/<commit>`） | `packages/voice/src/manifest.ts`（`TTS_*_REVISION`）、`packages/host/src/voice-download.ts`（`hubResolveUrl`） | `docs/13-tts-revision-pin-plan.md` | `0.2.0-dsh.113` |
| **显示框自动跟随最新内容**（`followBottom` 状态机、ResizeObserver 重贴底、回到底部胶囊、切会话回底） | `packages/helper/assets/shell.js`、`floating.html`、`floating.css`、`tests/shell-render.test.ts`；提交 `60c499a` | `docs/04-addenda.md` §37 | `0.2.0-dsh.114` |

### 4.2 记录在案、暂不落地

| 项 | 上游位置 | 为什么不落地 | 将来什么条件下再看 |
| --- | --- | --- | --- |
| **旁路任务不进会话**（翻译/改写直连 `llm.stream`，不碰 `sessionController`） | `packages/host/src/translate.ts`；提交 `00b387c`、`1c795ab` | 我们还没有"翻译/改写"这类快动作入口，抄来是死代码 | 手机或悬浮球要加"选中即翻译/改写"时，直接照这个模式做：不进历史、不背 Computer Use 策略、不传截图 |
| **非对话任务的麦克风状态机**（`translationBusy` → `translationQuiet` → `beginInteraction()`） | `packages/host/src/voice.ts`、`packages/voice/src/listen.ts`、`packages/voice/src/idle.ts` | 与上一条配套；没有快动作就没有需要保护的状态 | 同上。要点：非对话任务期间 `listenMode = off`；任务结束后停在"只听唤醒词"，用户主动开口（唤醒词、重新固定球、发新话）才解除 |
| **Harness 0.2.3+ 路由 auth**（`WebRoute` 默认 `auth: 'required'`，helper token 需按路径放行） | `packages/host/src/routes.ts`；提交 `54b3beb` | 我们 peer 仍 pin `@deepseek-ai/dsh-agent 0.1.7-rc.2`，当前 DSH 2.0.23-next 下没触发 | **升级 DSH / `dsh-web-server` 到默认 `required` 的版本时必做**。判据：`webServer.register` 的 `auth` 会不会拦掉 helper 的 `x-dsh-orb-helper` 请求；改法是给 `register` 传 `auth: (req) => helper 白名单 ? 'anonymous' : 'required'`，并把 `peer` 透传给 `rejectionStatus` |
| **Markdown 渲染**（Mesh 会话里的 Markdown） | `packages/helper/assets/mesh.js`；提交 `efed0cb` | 她的人设明确「不写小标题、不用 Markdown 强调」，手机气泡纯文本够用；引入渲染器反而要处理字号、代码块、复制 | 模型开始输出代码块/清单，或我们要在手机上看长文时 |
| **圈选卫星球 + 余额**（`lasso.ts`、`balance.ts`，参数 `skin` 4 种 / `position` 8 个方位 / `length` 26–56 / `balance`） | `packages/host/src/lasso.ts`、`balance.ts`、`preferences.ts`；`docs/12-lasso.md` | 桌面端交互项，依赖官方账号服务的余额接口；我们没有卫星球形态的需求 | 想在桌面上做"圈选一块屏幕发给阿岚"时，卫星球的参数设计（贴主球边缘 + 长度可调 + 4 套皮）可以直接借 |
| **Orb Mesh 多设备互联**（`mesh.ts` 1128 行、托管服务默认 `https://dshorb.top`、手机 mesh join） | `packages/host/src/mesh.ts`；`docs/14-interconnect-prd.md`、`16-v0-plan.md`、`19-v0-decisions.md` | 它是把本体交给第三方托管中转；我们的路是「电脑本体 + SSH 反向隧道 + 局域网直连」，两套拓扑不能混 | 只有在我们放弃自建隧道、愿意用别人的中继服务时才考虑；否则只借它的"设备/会话树" UI 结构 |
| **后台桌面 Computer Use**（AX-first、每步回新树、1280px 长边 clamp、pixel 模式默认） | `packages/computer-use/src/*`；`docs/13-background-desktop.md`、`20-desktop-cu-handover.md`；提交 `3a89f1f` | 规模大（几十个提交），我们目前只用到前台 Computer Use | 真要让她"自己看屏幕干活"时，先借 1280px clamp + pixel 模式这两个参数，成本最低 |
| **中文 README 设为默认** | 提交 `2f2aa14`、`eff9591` | 对外文档策略不同；我们已同时维护 `README.md` 与 `README.zh-CN.md` | 不需要 |
| **Android 客户端方案** | `docs/10-android.md`（上游标注"讨论稿，未实施"） | 它的思路是"Agent 跑在手机上读屏 + a11y 点按"，与我们的"手机是远程客户端、本体在电脑"是两条路 | 只借其中的参数结论：截图长边压到 1280px 控制 token 成本 |

### 4.3 一句话总结

0.3.x 真正的两条新主线（Mesh 托管互联、后台桌面 CU）都不适合我们；对我们有价值的是**工程习惯**而不是功能——把可变引用钉死（TTS commit）、把"非对话任务"和"对话任务"在状态机里分开、以及升 DSH 时先检查路由 auth 默认值。

