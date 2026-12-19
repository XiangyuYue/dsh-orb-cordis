# Windows 全双工工程

> 目标建立于 2026-12-19（goal `goal-1d68798c-065c-47dc-95b1-f6e578eacc1e`）。
> 本文定义最终体验、验收口径和实现顺序；上游 Freefall 只作参照，不作为必须接入的运行时。

## 0. 最终要得到什么

阿岚在 Windows 上能听、说、看、执行并行：

1. 她出声时仍能听见用户，不因为喇叭在工作就关掉麦克风。
2. 用户插话时，她能及时停掉当前语音；明确的「停」或新指令能取消/改派旧任务，而不是只静音。
3. 她能区分新指令、停止、短暂附和与背景谈话，不把房间里的任何声音都当成取消命令。
4. 新指令开始后，旧轮的语音和动作不能继续往外跑；新轮可以接上看屏和执行能力。
5. 保留悬浮球、人设、现有模型选择、危险操作确认和随时可停止的能力。

「全双工」不是买一个实时模型名称，也不等于「TTS 播放时 ASR 进程还活着」。最终验收必须同时覆盖声音、意图、任务取消和真实 Windows 场景。

## 1. 已确认的起点

| 已有能力 | 证据 | 与最终体验的差距 |
| --- | --- | --- |
| 播放参考 + 回声消除 | `packages/voice/native/windows-voice-capture.cpp` 使用 WASAPI loopback 和 WebRTC AEC3；`src/capture.ts` 把 `aec` 能力报给宿主 | 还缺连续播放下的回声、断流和延迟实测，不能由「有 AEC」推出「回声已解决」 |
| 播报中继续听 | `packages/voice/src/listen.ts::listenMode()` 在 `bodyBusy && echoCancel` 时进入 `interject`；无 AEC 时关闭播报中听写 | 采集降级或 AEC 失效时体验退回半双工，需要明确状态与恢复 |
| 任意人声停播 | `packages/voice/src/child.ts::watchBargeIn()` 在持续开口约 250ms 后 `stopSpeak()`，切为 `command` | 目前主要停声音；背景谈话/附和也会触发，缺少语义仲裁 |
| 插话词立即停播 | `child.ts::feedKeywords()` 在播报中命中插话词后立即 `stopSpeak()` | 仍不等于旧 Agent 轮次和正在执行的动作已停止 |
| 最终句取消旧轮 | `packages/host/src/voice.ts` 的 `barge-in` 只清播报队列；`onUtterance()` 等完整识别文本；`packages/host/src/orb.ts::preempt()` 再取消旧轮并等待结束 | 从开口到取消之间存在 VAD 收尾、整段 ASR 和旧轮收尾三段延迟 |
| 看屏和真实 UIA | 现有球使用 DXGI/ffmpeg 看屏；Freefall 的独立 Windows UIA fixture 已验证读写、结果读回和密码字段不进入模型树 | Freefall 的 WGC 在本机被 `0x80070005` 拒绝，不能整套照搬；UIA 增量仍需移植和真实应用验证 |

因此第一阶段**不是**再写一套 AEC 或再造一个 barge-in 开关，而是把现有音频事件、意图判断和 Agent 取消串成可测量、可仲裁的一条时间线。

## 2. 总体结构

```text
麦克风 + 扬声器回采
        │
        ▼
WebRTC AEC3 ──► VAD / 关键词 ──► 流式 ASR（部分结果 + 最终结果）
        │                                  │
        │                                  ▼
        │                         意图仲裁（本句、轮次、序号）
        │                         ├─ 背景：继续当前工作
        │                         ├─ 附和：不取消；必要时只停/压低播报
        │                         ├─ 停止：停播报 + 取消当前轮 + 停动作
        │                         └─ 新指令：停播报 + 取消/改派 + 提交新轮
        ▼
播放队列（按轮次丢弃）       Agent / 工具（按轮次取消）
                                   │
                                   └─ DXGI 看屏 + UIA / HID（每次输入前再查停止）
```

Freefall 的 Gemini Live 全双工可以作为后续**可选实验后端**，但不是这个目标的前提：它的 Windows/Live 都是 preview，免费层还有会话额度限制。先用现有本地链路把控制面做实，再决定是否值得接云端实时模型。

## 3. 验收口径

### 3.1 先测基线，再锁定性能门槛

以下是工程目标，不是当前已经测得的数据。第一轮只加观测，不凭常量推断延迟。

| 指标 | 计时起止 | 第一版目标 |
| --- | --- | --- |
| 人声到停播 | 确认的 VAD 开口事件 → 扬声器停止事件 | P95 ≤ 500ms；分别记录关键词和普通人声路径 |
| 停止意图到取消请求 | 已确认「停/别做了」意图 → `sessionController.cancel` 被调用 | P95 ≤ 800ms；不等待整句后的第二段话 |
| 停止后的动作边界 | 取消被确认后 | 不再发出新的 OS 输入；不可中断的底层调用必须显式报告，不伪装成已停 |
| 新指令接管 | 新指令被确认 → 新轮开始 | 旧轮只能取消一次；旧轮后续语音/动作不得越过 epoch 边界 |
| 听清用户 | 阿岚播报与用户同时说话 | 插话内容正确进入新轮；播报本身不生成用户指令；场景样本和识别结果留档 |
| 附和与背景 | 「嗯、对、好」、旁人短句、键盘声 | 附和不取消任务；背景不误发新轮；本地是否短暂停播单独记录，不与语义取消混算 |
| 稳定性 | 至少 20 轮连续听说/插话，另做 10 分钟连续播报 | 无监听死锁、无队列无限增长、无重复取消、无孤儿音频进程 |

真实测试必须区分：**音频停止、Agent 取消、工具停止、完整任务成功**。任何单项退出码或进程存活都不能代替其余结论。

### 3.2 安全和隐私底线

- 密码字段在原生读取前排除；不把「模型没输出密码」当作隐私证明。
- 默认不把原始麦克风、扬声器回采或屏幕保存到磁盘；现有调试采样保持显式开关。
- 接入云端 Live 时单独说明音频、屏幕和文本的去向，不沿用本地模式的隐私表述。
- 危险操作仍走确认。停止必须能越过普通流程，但不得借全双工绕过确认。
- 提问卡当前会关闭麦克风；是否允许语音取消/回答提问要单独评审，不在第一阶段擅自改变。

## 4. 分阶段实施

### M0：统一时间线和真实基线

- 给采集、VAD、停播、ASR、意图、取消、旧轮结束、新轮开始加同一轮次/语句标识和单调时钟。
- 调试日志默认不记录语音正文；性能计数可单独导出。
- 测现有两条停播路径、AEC 降级恢复、取消旧轮的等待，以及哪些工具真正响应 `AbortSignal`。
- 产出基线数据后再调整第 3 节的性能门槛。

**已落地的观测入口（2026-12-19，尚未代表真机指标已测完）**：

- `packages/voice/src/trace.ts` 提供 `VoiceTrace` 与 `measureDuplexTrace()`；语句使用 `speechId`，回合继续使用 `turnEpoch`。跨进程排序用 wall time，进程内计时长用 monotonic time。
- 子进程记录 `vad-open`、`vad-close`、`barge-in`、`playback-stop`、`asr-final`；宿主记录 `barge-in`、`utterance`、`intent-interject`；Orb 记录 `cancel-request`、`cancel-return`、`turn-begin`、`turn-end`、`prompt-return`。
- 在 `%TEMP%` 建立空文件 `dsh-orb-voice-trace.on` 才启用，输出到同目录 `dsh-orb-voice-trace.jsonl`；删除 marker 即关闭。事件结构不接受识别文本、回复正文或错误原文。
- 从仓库根目录运行报表：

  ```powershell
  node --experimental-transform-types --disable-warning=ExperimentalWarning packages/voice/scripts/trace-report.mjs
  ```

  也可把另一个 JSONL 文件作为第一个参数。报表分别给出停播、开口到 ASR、开口到取消、ASR 到取消、取消到新轮的样本数、P50、P95 和最大值；缺阶段不补零，时序异常保留负值。

- **安装状态**：观测能力已构建并安装为 `0.2.0-dsh.146`，待下次 DSH 重启后生效；没有自动重启，也没有默认创建 marker。全量类型检查、build、pack 均通过。非手机/WebSocket 的 610 项与手机/WebSocket 的 11 项测试全部通过（去重后 621 项）；computer-use 套件当前为 297 过 / 71 失败，失败集中在旧 `dsh-tools.execute` 测试契约和旧提示词期望，UIA、工具白名单、read-feed 等相关用例通过。该既有红灯不写成「全仓库全绿」。
- **尚未完成**：真实麦克风和扬声器的同时工作、五段延迟基线、附和/背景仲裁、部分 ASR、工具取消语义都还没验收。下一轮先在重启后的真实语音链路上采集追踪，不先改打断策略。

### M1：让打断不只停声音

- 在宿主建立唯一的打断仲裁器：一次用户意图对应一个 epoch，一次旧轮取消；最新指令赢。
- 明确「立即停播」和「取消任务」是两个事件，避免 `barge-in` 被误当成已取消。
- 为明确的停止意图提供快速通道；取消等待不阻塞继续采集。
- 对旧轮迟到的语音、转写、工具结果做 epoch 丢弃；不能取消的调用如实显示边界。

**已落地的第一步（`0.2.0-dsh.147`，2026-12-19）**：

- `barge-in` 区分 `keyword` 与 `vad`。只有声学关键词可以在最终 ASR 前请求取消；普通人声仍只停播报，不因房间声音直接取消任务。
- `VoiceController.voiceTurn` 与 `Orb.turnEpoch` 同步递增。提前事件和最终识别都携带开口时的 epoch；迟到事件若落在更新回合则丢弃，不会误杀新任务，也不会在新回合已结束后趁空闲重新提交。
- `Orb.cancelTurnForSpeech()` 按 epoch 复用取消 Promise。最终识别与提前关键词只取消一次，失败也不重复请求；旧轮 `turn/end` 仍是提交新轮的边界。
- 仲裁定向测试 10/10 通过，含提前复用、VAD 不取消、过期插话（新回合运行中/已结束）、取消失败、最新指令；去重后 625 项相关测试通过，已 build/pack/install，未自动重启。
- 这只是 M1 的第一块：明确的「停」快速语义、部分 ASR、工具层取消边界和真实延迟仍未完成。

**停止快速通道（`0.2.0-dsh.148`，2026-12-19）**：

- `packages/voice/src/keywords.ts` 新增独立 `stop` 声学标签（停、停止、停下、停下来、别说了、别做了），本机真实 KWS 词表 6/6 可生成。它不依赖整段 ASR，也不把 VAD 截短冒充部分识别。
- 子进程发 `stop-intent`；宿主按 `speechId` 消费一次并吞掉该句的迟到文本，避免「阿岚，别做了」又被当成新任务。
- 停止按钮、退下与关键词提前取消统一走 `cancelTurnForSpeech()`，同 epoch 只取消一次；取消 pending 时的新指令仍等旧轮结束。
- 仲裁 11 例与去重后 628 项相关测试通过，已 build/pack/install，未自动重启。声学命中率和误触发仍需真实麦克风验证；真正的部分 ASR 留到 M2。

### M2：部分识别和语义仲裁

- 在现有本地 ASR 前增加部分结果通道，保留最终结果作为提交新指令的权威文本。
- 部分结果只用于低延迟的停止/插话候选，不把不稳定的半句话直接发给 Agent。
- 区分新指令、停止、附和、背景；没有语义证据时宁可只停播，不取消任务。
- 对回声残留、短附和、连续改口和同音名字做回放与真人测试。

当前本地 SenseVoice 是整段离线识别，现有云端请求也是整段 JSON，**没有部分文本流可包装**。`dsh.148` 完成的是独立的声学停止通道，不是 M2 的部分 ASR。下一步需要单独选择真正的增量识别路径，不能用提前结束 VAD 冒充。

**真正的部分 ASR 已接通（`0.2.0-dsh.149`，2026-12-19）**：

- 新增本地 `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23`（Apache-2.0，来源与 revision 记录在 `D:\dsh-home\speech-to-text\streaming-zipformer-zh-14M\SOURCE.md`）。无需新增云端 Workspace ID，也不把持续麦克风控交给新的云服务。
- `online-decode-worker.mjs` 使用 sherpa `OnlineRecognizer`：官方 WAV 在结束前产生 partial，结束只有一次 final。`online-child.test.ts` 进一步证明同一 VAD 句子的 partial 与原 `utterance` 共享 `speechId`，原整段识别链不受替代。
- 部分文本只做停止/插话候选；提交新指令仍由原来的整段 ASR 决定。`isExplicitStop()` 只接受完整停止短语和允许的名字前缀，`停车场`、背景附和和长新指令不能误停。部分停止另有 250ms 撤回窗，`停 → 停车场` 已做负例；最终停止文本立即执行，声学 `stop-intent` 不增加这段等待。
- 去重后 635 项相关测试通过，类型检查/build/pack/install 全过，未自动重启。部分 ASR 已落地，但**附和/背景语义仲裁、真实声学命中/误触发、五段延迟基线和工具取消仍未完成**，M2 不能整体标记完成。

**附和不再等同插话（`0.2.0-dsh.150`，2026-12-19）**：

- 普通 VAD 不再由子进程在 250ms 时直接 `stopSpeak()`；宿主给普通停播增加 200ms 语义窗，关键词和明确停止仍走快速路径。
- `isBackchannel()` 只认完整短附和（嗯、对、好、明白、知道了等）。最终附和不取消任务、不停播、不产生新轮。
- 部分「嗯」只暂缓停播，不永久吞掉句子；后续「嗯打开记事本」仍接受为命令，最终 utterance 按 command 处理。旧 epoch 的定时器不得打断新轮。
- 新增加附和真实指令、关键词不等待、部分停止撤回等回归，去重后 638 项相关测试通过，已 build/pack/install，未自动重启。背景谈话是否需要更高级 decision model、真实麦克风误触发率和工具取消仍待验收。

**真实运行核验与测试口径纠正（2026-12-19）**：

- 重启后的真实 `%TEMP%/dsh-orb-voice-trace.jsonl` 已出现 VAD、partial/final、`stop-request`、backchannel 等事件；宿主 `voice.test.ts` 36/36 通过。当前停播指标只有 2 个样本，P50 **452ms**、P95 **457ms**，开口到 ASR 6 个样本 P50 **1475ms**、P95 **2932ms**；取消/新轮阶段还没有足够样本，不能填零或当成已达标。
- 先前独立声学脚本的失败是**测试方法错误**，不是阿岚不能识别：把“用户语音”也从默认喇叭播放会被 AEC 当回声消掉；脚本还漏传 `kws` 路径，并只看子进程 `stop-intent`，漏掉宿主 `voice.ts` 对最终 `停。` 的兜底。不得再据此声称麦克风硬件故障。
- 修正后用真实 `VoiceController` + 安装版 `dist/voice/child.js` + AEC 后近端音频注入验证：`停。` 触发一次 `stopTurn`（本次从 mic ready 到停止 **1943ms**，含 VAD/ASR，不是快速通道延迟），不触发 interject；`好的。` 进入一次 backchannel，不停止、不插话；两个语音子进程均正常退出。该结果证明最终文本兜底和附和仲裁链路，不替代真人/独立声源的声学验收。
- 真正的外放全双工测试必须使用真人或手机等**独立近端声源**，并同时观察子进程、宿主和 Orb；不能再用同一默认喇叭合成“用户”来判定 AEC 或识别失败。

**连续监听第 5 段失聪已修复（`0.2.0-dsh.155`，2026-12-19）**：

- 20 轮压力测试暴露出 sherpa VAD 在 4 个已 drain 的分段后不再打开新语音，即使后续 PCM 峰值和 `interject` 都正常。独立 VAD 探针排除宿主与 ASR worker：未 reset 只能得到 4/8 段，每段后 `reset()` 则 8/8 段全部出现。
- `VadEar.drain()` 现在先把已复制的分段交给 ASR，再调用 native `detector.reset()`；模式重置也同时复位，不重建 ASR worker、不改停止/附和仲裁。新增 `vad-child.test.ts`，连续 5 段必须产生 5 个不同 `speechId`，防止回归。
- 完整语音与宿主套件 **149 通过 / 0 失败 / 6 跳过**；源码与安装版各跑一次同一宿主 20 轮，均为 **10 停止 + 10 附和 + 0 误插话 + 正常退出**。安装版停止 P50/P95 为 **2210/2595ms**，附和处理 P50/P95 为 **2303/3302ms**；这些包含 VAD、整段 ASR 与测试时序，不是快速通道成绩，也不是真人外放指标。
- 已 build/pack/install，profile 备份为 `package.json.bak-dsh155-20261219-113850`，未自动重启 DSH。独立近端声源、真实取消/新轮和 10 分钟连续播报仍待验收。

### M3：听、说、看、执行并行

- 继续复用 DXGI/ffmpeg，不依赖本机已被拒绝的 WGC。
- 给 UIA/HID 的执行前检查、取消和结果回读补齐统一语义；移植 Freefall 的密码过滤和元素身份复核。
- 允许安全的只读观察与语音并行；危险动作仍需确认，取消后不得继续坐标输入。
- 做真实 Windows 应用中的连续指令、改口、打断和恢复测试。

**工具取消的第一块（`0.2.0-dsh.151`，2026-12-19）**：

- `ui_tree` / `ui_act` 现在把 Agent 的 `AbortSignal` 传入 `UiaClient.request()`；排队时已取消不再启动请求，执行中取消会终止 UIA 助手并阻止后续排队动作。
- 取消返回 `code:'aborted'`、`cancelled:true`、`completionUnknown:true`。COM 动作可能已经发生，杀死助手不是回滚，模型必须重新读取目标窗口状态。
- 新增预取消、执行中取消、排队取消、signal 转发等 16 项 UIA 测试；其余去重后 638 项相关测试通过，build/pack/install 完成，未自动重启。真实工具取消时延和其他 HID 路径仍需后续验收。

**HID 入口也堵住取消前输入（`0.2.0-dsh.152`，2026-12-19）**：

- 点击、文字输入、滚动、热键、长按、拖拽在入口处先 `throwIfAborted()`：调用前已取消时不再移动指针、切前台或按键。
- 中途取消仍走原有 finally 松键保护；预取消的 6 条 HID 路径都验证 `host.calls=[]`。UIA/Windows 共 45 项测试通过，其余去重后 638 项相关测试通过。
- `screen_watch` 已确认在 `waitForSheet()` 轮询里直接检查 `exec.signal`，最长 60 秒的等待也能被中止。已 build/pack/install，未自动重启；真实 Windows 连续操作与取消时延仍待实测。

**原生密码过滤已做（`0.2.0-dsh.153`，2026-12-19）**：

- `uia-script.ts` 在 `Describe()` 读取 `ValuePattern.Value` 之前检查 `IsPassword`，跳过密码字段的整个子树；`Act()` 再查一次，旧 ref 在控件变成密码框后也返回 `secure_field`，不可读、写或点击。
- 真实纯 Win32 fixture（普通输入、密码输入、按钮）验证秘密不进入树或动作结果，普通字段写入与按钮读回正常。UIA/Windows/真实隐私共 46 项测试通过，其余去重后 638 项相关测试通过。
- 已 build/pack/install，未自动重启。密码字段截图遮罩是另一条链，不能由控件树不泄露推出截图已脱敏。

**执行前元素身份复核（`0.2.0-dsh.154`，2026-12-19）**：

- 每个 ref 保存 `Pid / Type / Name / BoundingRectangle`；`Act()` 在任何 focus、invoke 或写值之前复核进程、类型、名称和位置（1px 容差），不匹配返回 `stale_ref`。
- 真实移动窗口验证旧 ref 不触发按钮，重新读树后的新 ref 正常执行。UIA/Windows/隐私/身份共 47 项测试通过，非手机 627 项、手机 11 项全部通过。
- 已 build/pack/install，未自动重启。本轮结束后按用户要求暂停后续阶段，真实语音基线仍待采集。

**截图密码保护已落地（`0.2.0-dsh.156`，2026-12-19）**：

- UIA 新增 `secure_regions`，只按 `IsPassword=true` 返回控件 `BoundingRectangle`，不读取 `ValuePattern.Value`。普通 Windows 截图在采集前后各查一次目标窗口及 family windows；区域变化、UIA 失败或取消都 fail closed，不返回原图。
- `windows-native.capturePng` 在 BGRA 编码 PNG 前把密码区域涂黑，支持物理屏幕坐标、窗口裁剪和缩放，向外扩 2 个输出像素避免边缘重采样泄露。真实 150% DPI Win32 fixture 逐像素验证密码区域全黑、其他区域保留。
- 持续 `screen_watch` 的全桌面拼图不做不可靠的逐窗口推断：开始和结束都检测密码字段，发现密码或检查失败时不生成/保存附件。查询与 BitBlt 非原子，极端瞬时变化仍需真实应用回归；自定义控件若不暴露 `IsPassword`，也不能假装已识别。
- 相关 4 个套件 **56/56** 通过，computer-use 类型检查通过；旧内核契约测试的既有失败不写成全仓库全绿。已 build/pack/install，profile 备份为 `package.json.bak-dsh156-20261219-115140`，未自动重启 DSH。

**语音到真实 HID 取消已核验（`0.2.0-dsh.156`，2026-12-19）**：

- 用真实 `VoiceController`、安装版语音 child、AEC 后近端“停”音频和真实 Windows `longPress` 组成闭环，在专用 fixture 空白区开始 10 秒长按。最终停止文本经宿主触发 `AbortSignal`，长按提前返回 `AbortError`；没有点击 fixture 按钮，语音 child 正常退出。
- 本次从 mic ready 到取消 **1952ms**（包含 VAD 与整段 ASR，不是快速通道指标）；取消后 **2ms** 动作收尾，`GetAsyncKeyState(VK_LBUTTON)` 确认鼠标已松开。取消后的松键是必要的 OS 输入，不把“取消”误写成底层事件全部未发生。
- `uia-real.spec.ts` 新增真实长按取消回归；真实桌面密码 fixture 也验证 `screen_watch` 在启动 ffmpeg 前拒绝出图、附件保存为 0 次。相关 4 个套件现在 **58/58** 通过。该结果证明 `VoiceController → AbortSignal → HID finally release` 与持续看屏的 fail-closed，**不代表 Orb 的 session cancel、旧轮 turn/end 和新指令接管已验收**，这些仍需单独采样。

**Orb 取消/新轮与幂等收尾（`0.2.0-dsh.157`，2026-12-19）**：

- 真实 `OrbRuntime` + 可控 `sessionController` 的三条仲裁路径通过：插话先取消、关键词提前取消与最终 ASR 复用同一 Promise、cancel pending 时新 prompt 必须等旧轮 `turn/end`。独立 trace 的 `cancel-reuse` 与顺序一致；当前可控测试的新轮样本为 **385ms**，只验证测量链，不当作生产 P95。
- 修复 `stopTurn()` 与真实 `turn/end` 都能调用 `finishTurn()` 造成的重复关闭：`finishTurn()` 现在在 `turnRunning=false` 时直接返回，避免重复 `turn-end`、重复广播和重复语音/日记收尾；`turn/end` 后 `startPendingPrompt()` 不变，新指令接管不受影响。
- 完整 Orb runtime **46/46** 通过，host 类型检查通过。测试运行器有既有未释放句柄，定向 trace 在断言完成后人工停止；完整套件用 `--test-force-exit` 收尾，不能把测试进程句柄问题写成已修复。已 build/pack/install，profile 备份为 `package.json.bak-dsh157-20261219-120631`，未自动重启 DSH。

**短命令与长间隔监听稳定性（`0.2.0-dsh.158`，2026-12-19）**：

- 长间隔压力测试抓到了三个叠加问题：`Front()` 引用在 `pop/reset` 后才交给 ASR；native reset 后 `segment.start` 倒退而 `absFed/history/lastEnd` 仍沿用旧时间线；开口前低帧被替换为静音，导致短「停」丢失或变成「行」。不是麦克风故障，也不是单纯 ASR 随机误判。
- `VadEar.drain()` 现在先让 `enqueue()` 复制分段再 `pop/reset`，同时重置 native 时间线对应的绝对偏移；`onAudio()` 始终向 VAD 送真实 PCM，`voiceRun` 只保留语音头/在线识别门控，键盘声由 `minSpeechDuration` 拒绝。喂入块使用 50ms（800 采样）。
- 新增 `vad-audio-integrity.test.ts` 与 `fixtures/stop.wav`：连续 5 次「停」必须全部识别为停，不能只检查分段数。完整语音/宿主 **150 过 / 0 失败 / 6 跳过**，voice 类型检查通过。
- 源码 27 秒间隔连续 20 轮：**10 停止 + 10 附和 + 0 误插话 + 正常退出**；停止 P50/P95 **2078/2757ms**，附和处理 **2117/2169ms**。安装版 12 轮：**6 + 6 + 0**，停止 **2071/2604ms**，附和 **2134/2156ms**。均含 VAD、整段 ASR 和测试时序，不是快速通道成绩或真人外放指标。
- 已 build/pack/install，profile 备份为 `package.json.bak-dsh158-20261219-152420`，未自动重启 DSH。首次 pnpm install 返回一次无最终错误的失败，原命令重试成功并核对安装版本；真人独立声源与真实连续播报仍待验收。

**真实本地播放中的停止与附和（`0.2.0-dsh.158`，2026-12-19）**：

- 使用本机中文 TTS 模型完成真实合成和 Windows 播放，独立近端音频注入代替用户声音。先等 `mic.open + aec=true` 再开始播报，避免 `bodyBusy && !echoCancel` 阻止新开麦；这不是声学外放验收，但覆盖了实际 TTS、播放队列、VAD/ASR 和宿主仲裁的并发链路。
- 「停止」产生 `playback.end(stopped=true)` 并触发一次 `stopTurn`，没有误插话，子进程正常退出；「好的」最终不取消、不插话。两路都可能先被 VAD 停播，因此**只能声称附和不取消任务，不能声称附和现在一定不会停播**。
- 单字「停」在播放中仍出现一次「停 → 行」，没有把「行」放宽成停止词，避免正常对话误停；「停止」在同一真实播放链路中可靠完成停止。后续要保留这个识别边界，并做 10 分钟连续播报和真人独立近端声源测试。

### M4：可选实时模型后端

- 只有 M1–M3 的控制面可验证后，才评估 Gemini Live 等后端是否带来额外收益。
- 适配的是现有轮次、工具和取消协议，不另建一套绕过阿岚状态机的 Agent。
- 云端可用性、费用、额度和隐私单独验收；不可用时回退到已经验证的本地链路。

## 5. 不做什么

- 不用整套 Freefall 替换悬浮球，不依赖它的 WGC 或 macOS 伴侣 UI。
- 不把「任意声音停播」直接升级成「任意声音取消任务」。
- 不把完整 VAD 段结束后的识别包装成流式识别。
- 不为了降低延迟而取消旧轮后立即并发提交两个同会话回合；仍遵守 DSH 的会话约束。
- 不在验证完成前宣称已经全双工，也不把一次 fixture 通过当作真人体验验收。
