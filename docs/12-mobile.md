# 阿岚手机端（HarmonyOS NEXT）

> 第一版目标：同一 Wi-Fi 下，手机与电脑里的同一个阿岚聊天。电脑仍是本体，手机不创建另一个 Agent，也不复制记忆文件。

## 1. 结构

```text
HarmonyOS 手机                         Windows
┌────────────────┐  WebSocket + token  ┌─────────────────────────┐
│ apps/alan-mobile │ ────────────────→ │ dsh-orb MobileGateway   │
│ 设置 / 聊天 UI   │ ←──────────────── │ 127.0.0.1 或 LAN :17381 │
└────────────────┘   整消息流式更新     └──────────┬──────────────┘
                                                  │
                                           OrbRuntime（唯一本体）
                                                  │
                              会话 / 人设 / 记忆 / 模型 / 工具 / 归档
```

- 网关代码：`packages/host/src/mobile.ts`。
- `OrbRuntime.broadcast()` 把同一份运行事件同时发给桌面悬浮球和手机。
- 手机只收到 `user / assistant / notice` 三种消息块；推理、工具参数和桌面状态不会进入手机协议。语音不进消息块，另走 `voice-audio` 元数据事件，见第 6 节。
- 每条更新携带消息块当前的**完整文本**，不是需要客户端拼接的 token。新连接及手动 `sync` 都收到完整快照。
- 手机只持久化电脑地址与令牌，不持久化聊天正文。历史由电脑下发。

手机端源码（`entry/src/main/ets`）：

| 文件 | 职责 |
| --- | --- |
| `pages/Index.ets` | 全部界面：设置页、聊天页、输入卡、附件托盘、附件菜单 |
| `mobile/OrbClient.ets` | 重连 WebSocket，协议版本常量 |
| `mobile/VoicePlayer.ets` | 鉴权下载 WAV → 沙箱 → `AVPlayer` 顺序播放 |
| `mobile/ConnectionStore.ets` | 常用地址 / 备用地址 / 令牌 |
| `mobile/Diagnose.ets` | 连不上时用 `/health` 探一次，把原因翻成人话 |
| `mobile/Uploader.ets` | 原始字节 `POST /upload`，拿回附件 id |
| `mobile/Media.ets` | 相册 / 相机 / 文件选择，读字节，图片统一压成 JPEG |
| `mobile/ReplyNotifier.ets` | 后台回复的本地通知 |

图标不是手摆的位图：`tools/make-icon.py` 用 numpy 距离场渲染（靛蓝→紫渐变 + 白色球体 + 一道绕球轨道），2 倍超采样后缩到 512×512，两个 `app_icon.png` 都由它生成。

## 2. 启用电脑网关

profile 文件：`D:\dsh-home\profiles\desktop\orb-mobile.json`。

```json
{
  "enabled": true,
  "host": "0.0.0.0",
  "port": 17381,
  "token": "替换为至少 32 字节的随机令牌"
}
```

- 文件不存在或 `enabled` 不是 `true`：不监听。
- 启用但令牌为空：插件生成 32 字节随机令牌并写回文件。
- JSON 损坏：按关闭处理，不会退化成无鉴权端口。
- `0.0.0.0` 用于当前的家庭局域网。不要把 `17381` 直接映射到公网；公网阶段应改回本机监听，再走 SSH/WSS。
- 改文件后重启 DSH。插件日志只打印监听地址，不打印令牌或聊天内容。
- Windows 首次监听可能弹出防火墙提示，只允许**专用网络**。手机仍连不上时，检查路由器是否开启了 AP/客户端隔离。

健康检查（只返回协议版本，不含名字或会话）：

```powershell
curl.exe http://127.0.0.1:17381/health
```

## 3. 构建 HarmonyOS 应用

工程：`apps/alan-mobile`。无三方依赖，Stage 模型，API 26 / HarmonyOS NEXT。

**2026-11-22 已完成真机验收**：DevEco Studio 26.0.1、HarmonyOS SDK 26.0.1、hvigor 6.26.20，签名 `assembleHap` 为 BUILD SUCCESSFUL；通过 `hdc` 安装到 Mate 60（BRA-AL00，API 26），随后完成真实问答：手机发送「手机通道测试，只回复收到。」，电脑里的同一会话回复「收到。」并推回手机。

1. 使用支持 API 26 的 DevEco Studio，并安装 API 26 SDK。本机最终采用 `compatibleSdkVersion: 26.0.0`、`targetSdkVersion: 26.0.1`。只写 26.0.1 的兼容下限会被这台手机以 `9568297 older sdk version` 拒绝。
2. 用 DevEco Studio **打开 `apps/alan-mobile` 目录本身**，不要打开整个 dsh-orb 仓库。
3. 等 ohpm / hvigor 同步完成。`hvigor/hvigor-config.json5` 的 `modelVersion: 5.0.0` 是本机当前模板仍在使用的**配置模型版本**，不是 SDK 或 hvigor 程序版本，不要删除。DevEco 26 把自动签名写入 `.sign/sign-config.json5`；其中含密钥口令，已加入 `.gitignore`，源码压缩包也必须排除 `.sign/`。
4. 手机开启开发者模式和 USB 调试并连接电脑。
5. 在 `File → Project Structure → Project → Signing Configs` 使用自动签名；按 IDE 提示登录华为账号并绑定这台调试设备。
6. 选择 `entry` 与真机，点击 Run。调试 HAP 由 DevEco 安装；发布证书与 AGC 上架不属于第一版。

本机命令行复现（路径按实际安装位置调整）：

```powershell
$env:DEVECO_SDK_HOME = 'D:\DevEco Studio\sdk'
$env:JAVA_HOME = 'D:\DevEco Studio\jbr'
$env:PATH = 'D:\DevEco Studio\jbr\bin;' + $env:PATH
& 'D:\DevEco Studio\tools\ohpm\bin\ohpm.bat' install
& 'D:\DevEco Studio\tools\hvigor\bin\hvigorw.bat' assembleHap --no-daemon
```

未配置签名时仍能完成编译和打包，但产物带 `unsigned` 后缀，不能直接当作已签名安装包交付。

官方参考：

- [Stage 模型应用程序包结构](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/application-package-structure-stage)
- [WebSocket API](https://developer.huawei.com/consumer/cn/doc/harmonyos-references/js-apis-websocket)
- [应用签名](https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/ide-signing)

## 4. 手机首次连接

1. 电脑运行 DSH 和已启用手机网关的 dsh-orb。
2. 手机与电脑连接同一个 Wi-Fi，或者公网中继已经可用（见 `deploy/alan-relay/`）。
3. 手机打开「阿岚」，填写：
   - 常用地址：家里写 `192.168.x.x:17381`，在外面写 `https://你的域名`（也可完整写 `ws://…/ws`、`wss://…/ws`）
   - 备用地址（可留空）：另一个上网路径，例如人在外面时把常用地址填域名、备用填家里的局域网地址
   - 配对令牌：上述 `orb-mobile.json` 里的 `token`
4. 点「连接」。应用用 `Authorization: Bearer …` 请求头鉴权，地址栏和聊天里不显示令牌。
5. 顶部显示「已连接 · 当前主机」后即可发送。电脑上原有的对话会出现在手机里；在手机发送也会回到同一个悬浮球会话。

**双地址自动切换（1.0.2 起）**：应用按「常用 → 备用」的顺序尝试，第一行连不上（DNS、TLS、连接超时）时约 1.2 秒后自动换第二行，表头显示当前实际生效的主机名；已经连上后掉线仍只重试同一个地址，不会静默跳走。这一条是给"家里走局域网、出门走公网"准备的——不用每次手动改地址。

## 5. 协议（version 3）

WebSocket 路径：`/ws`。鉴权优先 `Authorization: Bearer <token>`；也支持 `?token=` 供其他客户端调试。

客户端 → 电脑：

| 消息 | 用途 |
| --- | --- |
| `{type:"prompt", text, clientId?, attachments?}` | 发送一句话；`attachments` 是先经 `/upload` 拿到的 id 数组。空文本 + 无附件、超过 8000 字、id 超过 9 个都会被拒绝 |
| `{type:"stop"}` | 停止当前回合 |
| `{type:"sync"}` | 重新请求完整快照 |
| `{type:"ping"}` | 应用层探活，返回 `pong` |

电脑 → 客户端：`hello`（名字、会话、回合状态、完整消息数组）、`block`、`block-drop`、`turn`、`session`、`reset`、`status`、`accepted`、`error`、`pong`，以及语音用的 `voice-audio`、`voice-audio-stop`。

音频字节和附件字节都不走 WebSocket：`voice-audio` 只带 `{seq,id,url,mime,sampleRate,durationMs,bytes,createdAt}`，手机凭同一枚 Bearer 令牌去 `GET /audio/<seq>.wav` 取 WAV；附件先 `POST /upload` 拿 id，prompt 里只出现 id。

带附件的用户消息多一个字段，手机就是靠它把「一行文字」画成真图：

```json
{ "type": "block", "kind": "user", "text": "[图片] IMG_8408.jpg",
  "attachments": [{ "kind": "image", "attachmentId": "sha256:…", "mediaType": "image/jpeg",
                    "width": 1200, "height": 1600, "name": "IMG_8408.jpg", "bytes": 273118 }] }
```

- `GET /attachment/<attachmentId>`（同一个 Bearer 令牌）取回那张图的字节；手机落盘缓存，重连和重启都不再请求第二遍。
- 快照里的消息同样带 `attachments`，所以断开再连回来，历史里的图片照旧是图片。
- 宿主重启后从会话日志重放时，会从每条用户消息的 `image` / `file` 内容块里把这些元数据重建出来，不依赖内存。

限制：最多 4 台设备、单条客户端帧 16 KiB、慢消费者缓冲超过 1 MiB 会断开、30 秒心跳。重连只重新拉快照，不自动重发提示词，避免一句话执行两遍。

**协议版本是硬门槛**：`hello.protocol` 与 `OrbClient.protocol` 不一致时手机直接停下并提示「手机和电脑的版本对不上（电脑 N / 手机 M）」，不做降级兼容——1 → 2 的差别是整条附件通道，猜着兼容只会让人以为发出去了。

## 6. 语音播报与后台通知

宿主把**正在播放的同一份 PCM**镜像给手机，不重复调用 TTS：本地/自建后端整段镜像，通义按句累积、`onDone` 后才镜像，被停止或出错的句子不发。手机端 `VoicePlayer` 依次下载 → 写沙箱 → `AVPlayer.fdSrc` 顺序播放，播完删文件；`voice-audio-stop` 或新一轮开始时代次加一，旧下载和旧播放一起取消。

- 出箱目录：`D:\dsh-home\dsh-orb\mobile-audio`，最多 24 段 / 12 MiB，单段上限 6 MiB、120 秒，宿主重启序号归零；手机重连时用快照里的 `audio` 把 `knownSeq` 对齐，避免重播历史。
- 开关沿用同一个 `voiceEnabled`，不在手机上另开合成路径，API Key 不上手机。
- 后台通知是**本地通知**：应用退到后台后，助手块结束会发一条 ID 1001 的通知，标题是她的名字，正文只有「点回来看看看。」，不带聊天内容；回到应用 `onPageShow` 立即清除。
- 后台保活用 `DATA_TRANSFER` 短时连续任务 + `audioPlayback` 后台模式 + `ohos.permission.KEEP_BACKGROUND_RUNNING`。这只是"进程还活着"级别的保活，系统对短时任务有时限。

**没有实现 AGC Push Kit**，所以不能声称杀进程后仍能可靠推送；真要长期后台收消息得接 Push Kit 或常驻服务，属于下一阶段。

## 7. 图片与文件（1.0.3 起）

**上传通道**：`POST /upload?name=<文件名>`，同一个 Bearer 令牌，body 就是原始字节（不 base64、不 multipart）。

| 项 | 值 |
| --- | --- |
| 单件上限 | 24 MiB（超了 413；`content-length` 已经超限时连字节都不收） |
| 一轮最多 | 9 件 |
| 待发总量 | 96 MiB，超过 429 |
| 过期 | 15 分钟内没有被 prompt 引用就丢弃 |
| 图片类型 | png / jpeg / webp / gif；HEIC 之类直接 415 |
| 返回 | `{id, name, bytes, kind, mediaType}` |

**宿主怎么把它变成消息**（`orb.ts::attachmentParts`）：

- 图片 → `{type:'image', mediaType, data:<base64>, name}`，交给 `sessionController.prompt` 的附件闸门解码、校验、降采样后落进 `D:\dsh-home\attachments\v1\objects`。
- 其它文件 → 先 `ctx.attachments.saveFile({ data, name })` 拿 `FileAttachmentRef`，再作为 `{type:'file', attachment}` 入队。文件**逐字节原样存**、不做归一化，`attachmentId` 就是内容的 sha256。
- 文本块永远在第一位，记忆前缀照旧拼在这条文本上。
- 气泡文本里带 `[图片] 文件名` / `[文件] 文件名`，重连回放也看得见发过什么。

**手机上做了什么**：

- 相册：`PhotoViewPicker` 最多 9 张；返回的 uri 只在本次会话内可读，所以发送时才去读字节。
- 拍照：`cameraPicker` 把 `saveUri` 指到应用 cache，照片落进沙箱、**不进系统相册**，也不需要相机权限。
- 文件：`DocumentViewPicker` 不设后缀白名单（zip / docx / xlsx / pptx / pdf / md / csv 都行），一次最多 5 个。
- 图片在发送前统一过一遍 ImageKit：解码 → 长边压到 1600 → 重编 JPEG q88。HEIC 也在这一步转掉，宿主只看得到 JPEG。
- **发出去之后是图，不是字**（1.0.4 起）：气泡里按真实宽高比画 200 宽的缩略图（高度限制 110–300），文件显示成带后缀和大小的小卡片，只有用户真打了字才显示文字气泡。`[图片] 文件名` 那一行仍然留在消息里（桌面悬浮球照旧读它），手机端渲染时把这类行隐藏掉。
- 缩略图不随消息传字节：手机按 `attachmentId` 去 `GET /attachment/<id>` 取一次，落在 `filesDir/attachments/<sha256>.<ext>`，之后复用。取不到时气泡上写「预览没取回来」并保留文件名，不会留下一个不说话的空框。

**失败时说什么**：`/upload` 的拒绝原样带回（超限、空文件、格式不支持）；prompt 被拒时映射成三句话之一——「当前模型看不了图片，先在电脑上换一个支持看图的模型」/「附件没被接受：…」/「发送失败：…」。**附件 id 只有在宿主接受这一轮之后才作废**，所以重试同一批不必重新选图。

已知边界：图片要模型本身支持看图（`inputModalities` 里得有 `image`），纯文本模型会被拒；文件目前只是「存进去并引用」，没有做解析或摘要。

**附件卡点开之后（1.0.11 起）**：以前 `PhotoCard` / `FileCard` 都没有 `onClick`，卡片只是画出来的，点了没有任何反应。现在点任意一张卡都会下载字节（同一个 `GET /attachment/<id>`，同一枚令牌）再开一层应用内浮层：

| 附件 | 点开后 |
| --- | --- |
| 图片 | 黑底整块，`ImageFit.Contain` 按原比例铺满，不裁切 |
| 文本类后缀 | 直接显示正文，可滚动；`log txt md json csv tsv xml yml yaml ini conf ts js py sh ps1 html css` |
| 其它（pdf / docx / xlsx / zip / m4a …） | 一句说明「这种格式手机里没有内置预览，文件已经下载到本机缓存」+ 文件大小 |

- 下载落盘仍走 `ThumbCache`，但新增了 `ensureFile(attachmentId, mediaType, name)`：磁盘后缀取**文件名**的（`jpeg` 归一成 `jpg`，与缩略图共用同一个文件），取不到按 `mediaType` 兜底（pdf/txt/zip/docx…），再取不到用 `bin`；返回**裸路径**（`fileIo` 用），不是 `file://` URI。原来的 `ensure()` 行为没变，图片仍返回 URI 给 `Image`。
- 文本只读**前 60000 字节**并以 UTF-8 解码，末尾注明「文件较大，这里只显示前 60000 字节」。日志动辄几 MB，手机屏幕也放不下。
- 浮层先画一帧「正在取回文件…」并带上文件名，避免点了两秒没反应像卡死；失败时**关掉浮层**并在页面提示行说中文原因，不静默失败。
- 退出方式：点卡片外的暗色边缘，或点「关闭」。卡片内部刻意不响应点击，读长文本时不会误关。
- **任何附件都能保存到手机（1.0.12 起）**：浮层顶部有「保存」，走系统保存框（`picker.DocumentViewPicker.save`），选定位置后按 64 KiB 分块把沙箱里的字节拷过去——不用 `copyFile`，因为目标是选择器 URI，路径型复制 API 认不认它不确定。用户取消保存框（返回空数组）静默退出，不报错。
- **其它格式可以尝试交给别的应用**：只有自己画不了的那类（pdf / docx / xlsx / zip / m4a …）多一个「其他应用」按钮，`startAbility(viewData)` + `FLAG_AUTH_READ_URI_PERMISSION` + 按后缀猜的 mime（猜不到用 `*/*`），把沙箱文件授权给系统里能打开它的应用。没有接收方时只说一句「手机上没有能打开这种文件的应用，可以先保存」，不影响保存这条路。
- **非图片为什么不就地渲染**：ArkUI 没有能直接塞进布局的 pdf / office / zip 查看器组件，要「就地看」就得自带 PDF 和 OOXML 渲染器，那是另一个量级的工程。系统预览（`@ohos.file.preview`）那条路本次没有验证，也不能保证停在本应用内，所以这次只保证「字节确实到手 + 如实说明」，不假装能看。

**文件为什么不能走 `file` 块（2026-11-28 定案）**：DSH 永远不会把文件内容喂给模型。`dsh-llm` 里 `fileHandleText()` 把 `file` 块换成一句文字：

- 路径能解析：`[File "x.docx" (N bytes, sha256:…): verbatim read-only copy saved at "PATH". Read that path with your file tools …]`
- 路径解析不了：`[… was uploaded, but the current execution environment cannot access a readable path. Report that limitation …]`

而那个 PATH 是 `attachments.fileHostPath()` 再经 `ctx.get('fs')?.processPathFromHostPath()` 映射出来的「执行世界路径」。附件库不在会话的 fs 世界里，所以映射不到，模型拿到的就是第二句——表现就是「她收不到文件」。

所以手机发来的文件改走这条：宿主另写一份到 `join(store.workspaceDirectory(), 'inbox')`（同名自动 `-2`，不覆盖），这一轮的文字里加一行 `[文件] 名字（N 字节）已存到 <真实路径>，需要时直接用文件工具读它。`。**不再把 `file` 块放进 prompt**——它只会让她回一句「我这个环境读不到」。

## 8. 边界

- DSH 必须运行；电脑关机或睡眠后，手机不能继续聊。
- 只保证当前前台使用。退后台后靠短时 `DATA_TRANSFER` 任务续命，系统可能随时挂起连接；回到前台自动重连并拉快照。后台回复只发本地通知，**没有 Push Kit**，杀进程后收不到。
- 文字 + 图片 + 文件 + 语音播报 + 后台回复通知。仍然没有工具卡片、提问卡片和会话管理页面。
- 手机和桌面共用当前会话。这是有意设计，不是多账号/多会话服务。
- 当前只验证家庭局域网。出门使用需要第二阶段：电脑仅监听本机，SSH 反向隧道到用户服务器，手机经可信 HTTPS/WSS 域名连接。

## 9. 验证

```powershell
# 宿主类型检查
npx tsc --noEmit -p packages/host/tsconfig.json

# 真实 WebSocket 客户端：错误令牌、快照、流式块、发送、停止、长度限制、上传与附件消费
node --experimental-transform-types --disable-warning=ExperimentalWarning `
  --test --test-isolation=none packages/host/tests/mobile.test.ts
```

API 26 的 `CompileArkTS`、`PackageHap`、`SignHap` 与完整签名 `assembleHap` 均已通过；剩余编译警告只有 preferences 同步 API 的异常处理提示。2026-11-22 已在 Mate 60 真机验证首屏、连接设置、`阿岚 · 已连接`、用户/助手气泡，以及一次完整的手机提问和电脑回复。前台/后台切换、弱网、停止按钮和长期运行仍需要继续观察，不能用一次成功问答替代这些长期验收。

2026-11-24 补验（1.0.1 / versionCode 1000101）：同一 Wi-Fi 下改成 `http://192.168.1.2:17381` 后连上；发一句话后宿主写出 `mobile-audio\<seq>.wav`，手机标题栏出现「播报中」并真的出声；退到桌面后由电脑触发一轮，通知栏出现「阿岚回复了」且不含正文，回到应用后通知消失。

2026-11-25 公网链路复验（应用 1.0.2 / 宿主 0.2.0-dsh.114）：手机把常用地址改成 `https://alan.evanyuepersonalagent.site` 后连上，宿主侧看到的连接来自 `127.0.0.1`（SSH 隧道那头），确认流量走的是公网 + Caddy + 隧道；发一句话后 `mobile-audio` 写出 203 KB 的 WAV，标题栏出现「播报中」，音频确实穿过公网下载并播放。故障切换用「不存在的 `192.168.1.99:17381`」当常用地址、公网域名当备用地址验证：主地址先失败，1.5–3 秒内自动切到备用并连上，表头显示 `已连接 · alan.evanyuepersonalagent.site`；切换后 `VoicePlayer` 被重新 `configure`，再发一句仍能播报（`2.wav` 203,564 B，轮询到「播报中」）。
宿主升到 `0.2.0-dsh.112` 后复验：网关 `hello.name` 返回「阿岚」，手机标题变成「阿岚 · 已连接」；再发两句，`mobile-audio` 写出 `1.wav`（153 KB）和 `2.wav`（134 KB），轮询到「播报中」；后台触发一轮的通知标题也是「阿岚回复了」，回应用后清除。语音和通知都在宿主重启后的新出箱上重新走通了。

2026-11-25 界面重做与附件（应用 1.0.3 / 宿主 0.2.0-dsh.115）：

- 已完成并验证：`assembleHap` 通过（只剩 `packing` 之类的弃用与异常处理警告）；Mate 60 装 1.0.3 后逐屏看过聊天页、附件菜单、相册选择器（底部「已选 0/9」正好等于 `maxSelectNumber`，勾一张后变「已选 1/9」）；选完回到应用，缩略图贴在输入框左上、带 × 撤销角标，输入卡里显示「1 个附件」、发送键由灰变黑；协议门槛生效——宿主还是 1 时界面直接显示「手机和电脑的版本对不上（电脑 1 / 手机 2）」并停止连接；`packages/host/tests/mobile.test.ts` 5 个用例全过，其中新增的用例覆盖 401、文件按字节存进待发区、HEIC 415、prompt 接受后才作废 id、重复 id 报错。
- **端到端发图已通（2026-11-25 01:15，应用 1.0.3 / 宿主 dsh.115）**：手机上从相册选一张发出去，宿主把它存进附件库，模型**真的看见了**并在下一句里准确描述画面内容（连图里的字都读出来了）。所以「手机拍照/选图 → 上传 → 附件闸门 → 多模态模型」这条链是通的。
- **观感问题与修正（1.0.4 起 / dsh.116+）**：1.0.3 只把 `[图片] 文件名` 当文字发出去，用户原话是「不知道的以为发送的文字」。1.0.4 让宿主在消息上带 `attachments` 元数据、新增 `GET /attachment/<id>`，手机在气泡里画缩略图。`mobile.test.ts` 补到 6 个用例（新加「元数据透传 + 按 id 取图 200/401/404」）全过。
- **真机端到端（2026-11-26 22:0x–22:3x，应用 1.0.10 / 宿主 dsh.119）**：
  - 图片：手机相册选图发出后，气泡里按原比例画出缩略图（微信截图、新闻长截图都对）；模型在下一轮里准确描述画面内容，说明图真的进了模型。
  - 文件：选中一个 `.docx`（484 KB）和一个 `.m4a`（194 KB）后，气泡显示 `功成MOS CST038N15S2 功率回… · 484 KB`、`11月26日 快递送餐.m4a · 194 KB`；宿主 `attachments\v1\file-objects` 里出现对应的 495,192 字节对象。
  - 桌面图标：换图后在主屏可见（紫色圆角块 + 猫头 + 三道竖条），不再是单字。
  - 这一轮踩的坑按顺序是：消息先发、元数据后登记（用户消息只发一帧，永远补不上）→ `attachments` 服务没写进 `inject`（`ctx.get` 拿不到）→ `Image()` 喂裸沙箱路径（要 `file://`）→ 文件名百分号编码叠了两层 → 存储层把名字截到 120 字符正好切在 `%XX` 中间导致整串解码失败。五个都修了，细节见 §10。
- **尚未真机验证**：宿主升级后手机重启应用 → 选一张图发送 → 宿主 `saveImage` → 模型看到图；以及选一个 xlsx 发送后 `attachments\v1\objects` 里出现对应 sha256 对象。这两条要等 DSH 重启后补，不能用「编译通过」代替。

## 10. 踩过的坑

- **流式回复只显示第一帧（截断）**：`ForEach` 用 `item.key` 作键，键不变时 ArkUI 复用旧组件、不再执行 item builder，所以后到的完整文本永远上不了屏。修法是把文本长度和 running 拼进键：`${item.key}:${item.text.length}:${item.running ? 1 : 0}`。要更省可以改 `@Observed` + `@ObjectLink`，但键方案改动最小。
- **打开键盘把整页顶飞**：HarmonyOS 默认键盘避让是 `KeyboardAvoidMode.OFFSET`（整页上移），`height('100%')` 的页面会连标题一起被顶出屏幕，看起来像"聊天窗口消失"。修法是在 `aboutToAppear` 里 `getUIContext().setKeyboardAvoidMode(UiKeyboardAvoidMode.RESIZE)`，并让输入框 `onFocus` 后延时再滚一次底。
- **名字显示成「大肥鱼」**：手机标题、头像首字和通知都读宿主的 `personaName`，它和人设正文里"你叫「阿岚」"是两个独立字段。改人设文案不会改这个名字；两边必须一起改成「阿岚」，否则通知会写成「大肥鱼回复了」。出厂默认已在 `chat-mode.ts` 改为「阿岚」。
- **相册 uri 不是永久授权**：`PhotoViewPicker` 返回的 uri 只在本次会话可读，别存下来等下一轮再用；发送时才读字节，读失败就提示重选。
- **`PhotoViewPicker` 没有带 context 的构造**：API 26 上写 `new photoAccessHelper.PhotoViewPicker(context)` 会报 `Expected 0 arguments, but got 1`（带 context 的是 `@ohos.file.picker` 里那个旧类）。用无参构造即可。
- **ArkTS 不许裸对象字面量**：`{ width, height }` 传给 `createPixelMap`、`{ format, quality }` 传给 `packing` 都会报 `arkts-no-untyped-obj-literals`，必须写成 `image.Size` / `image.PackingOption` 声明过的类型。
- **相机 `saveUri` 要先建文件**：不给 `saveUri` 时照片进系统相册且回的是公共媒体路径；给了沙箱路径也要先 `openSync(CREATE)` 建出空文件，否则拍照失败。这样拍完不污染相册。
- **华为相机默认可能出 HEIC**：DSH 附件只认 png/jpeg/webp/gif，所以图片一律在手机上解码重编 JPEG，别指望宿主兜底。
- **元数据要抢在 block 之前登记**：用户消息的 block 只发布一帧，之后不会重发。先把 `attachments` 放进表里再 `block()`，否则手机永远收不到——症状就是「图发成功了，但气泡里什么都没有」。
- **附件服务必须写在 `inject` 里**：cordis 只把声明过的服务挂在 `ctx` 上，`ctx.get('attachments')` 在没 inject 时是 `undefined`。表现极具误导性——图片仍然能被模型看到（控制器准入时自己存了库），只是宿主拿不到 id，气泡画不出来。
- **`Image()` 要 `file://` URI**：给它裸沙箱路径 `/data/storage/...` 不报错，只是永远画不出来（我们看到的是一块灰占位）。`fileUri.getUriFromPath(path)` 一行解决。
- **选择器的文件名是百分号编码的，而且可能编两层**：直接拿 uri 最后一段当文件名，再 `encodeURIComponent` 拼进 `/upload?name=`，宿主 `searchParams` 只解一层，看到的就是 `%E5%8A%9F…`。要在手机端先解码（缺失时容错），宿主再兜一层。
- **存储层会把长名字截到 120 字符**：截断点可能落在一个 `%XX` 中间，`decodeURIComponent` 于是整串抛异常、解码全线放弃。修法两条：削掉悬空的 `%` 再解；以及宿主直接用上传时的原名，不要回读存储层的编码文件名。
- **`file` 内容块对模型等于「一句话」**：DSH 的 `fileHandleText()` 只给路径和「你自己去读」，而且路径要先映射进会话的 fs 世界；附件库不在那个世界里，映射失败就变成「本环境读不到，去告诉用户这个限制」。这就是「发文件她收不到」的真正来源——**不要依赖这个块**，另存一份到她的工作区、把真实路径写进文字里。
- **判断依据别只看 UI**：文件和图片一样，UI 上显示得出来只说明元数据通了；内容有没有到模型是两件事。验文件要让她说出文件里的字。
- **人在外面连不上，公网 502（2026-11-30）**：`alan.evanyuepersonalagent.site` 解析正常、返回 502，本机网关 `127.0.0.1:17381/health` 却是 200——断的是**反向隧道**，不是 DSH 也不是 Cloudflare。
  - 根因：`Start-AlanLocal.ps1` 的 supervisor 在「DSH 没在跑、要先拉起它」的冷启动路径上，3 秒后就去探测网关；`Test-MobileGateway` 里的 `curl.exe` 失败，配上脚本顶上的 `$ErrorActionPreference = 'Stop'`，一次**正常的失败探测**被升级成未捕获异常，`finally` 打出「Local supervisor stopped」，进程直接退出。而计划任务只有「登录时」一个触发器，于是隧道再也没人拉起来——从 11-29 10:53 一直 502 到次日中午。
  - 判断依据：`local-service.log` 里 10:53:47 启动、10:53:48「DSH is not running; starting it」、10:53:51「Local supervisor stopped」，中间没有任何「Waiting for the DSH mobile gateway」；而历史上这行一次都没出现过——说明 `Test-MobileGateway` 从来没机会返回 false，一失败就抛。
  - 修法：`Test-MobileGateway` 用 try/catch 吞掉异常返回 `$false`；`Ensure-Dsh` 也包一层，失败只记日志等下一轮。当时顺手加过一个「每 5 分钟」的重复触发器，次日又撤掉了——它和「脚本被写成无 BOM 的 UTF-8」撞在一起，PowerShell 5.1 按 GBK 解析中文注释直接语法错误，于是每 5 分钟闪一次控制台、任务 `LastTaskResult=1`，隧道照样没人拉（见 §11）。部署脚本在 `D:\dsh-home\dsh-orb\mobile-deploy\`，仓库副本在 `deploy/alan-relay/windows/`，两边要一起改；**这个文件必须保持 UTF-8 with BOM**。

## 11. 连不上时先看日志（dsh.129）

以前网关是完全静默的：连上了没、被什么挡的，日志里一个字都没有，只能靠「外面架个探针看有没有连接进来」去猜。现在每条连接都留一行，前缀统一是 `dsh-orb: mobile`：

| 日志行 | 意思 |
| --- | --- |
| `mobile connected from 127.0.0.1 clients=1` | 手机连上了（经 SSH 隧道时来源恒为 `127.0.0.1`） |
| `mobile closed 127.0.0.1 after 812s clients=0` | 断了，带存活时长 |
| `mobile refused ws from …: no token sent` | 请求到了网关，但没带令牌（多半是 App 里存的地址/令牌不对） |
| `mobile refused ws from …: token mismatch` | 令牌不匹配（重新配对一次） |
| `mobile refused ws from …: already 4 phones` | 并发已达上限 |
| `mobile refused GET /attachment/… from …` | 同一种 401，但发生在 HTTP 路由上 |
| `mobile upload 周报.xlsx 194KB …` | 文件真的到了电脑 |
| `mobile prompt 42 chars, 1 attachments` | 她收到了一句话（只记长度，不记内容） |
| `mobile attachment sha256:… is missing from the store` | 手机来取附件，但宿主的两个桶里都没有这个 id（见下） |

**附件有两个桶，别只查一个**：图片经 `saveImage` 落在 `attachments\v1\objects\<前2位>\<sha256>`，文件经 `saveFile` 落在 `attachments\v1\file-objects\…`（另在 `files\<前2位>\<sha256>\<原名>` 留一份带名字的副本）。手机只持有一个 `sha256:` id，不知道它当初是图片还是文件，所以 `readAttachment` 必须两处都找——2026-12-06 真机上「她发来的文件点开提示 HTTP 404」就是这个：老实现只查 `objects/`，图片一直没事，文件必然 404。

读法（日志时间戳是 **UTC**，比本地少 8 小时）：

```powershell
Select-String -Path 'D:\dsh-home\logs\desktop-next.log' -Pattern 'dsh-orb: mobile ' | Select-Object -Last 20
```

**判定**：连一条 `refused` 都没有 = 请求根本没到电脑（手机网络 / Cloudflare / 隧道），跟 DSH 无关；有 `refused … no token` = 到了网关但鉴权没过；有 `connected` 却没有 `prompt` = 连上了、消息没发出去。`X-Forwarded-For` 有就一起记（`from 127.0.0.1 via 203.0.113.7`），分别是本机回环和转发链上的来源。令牌本身永远不进日志——只记「带了 / 没带 / 不对」。

## 12. 她主动发到手机（dsh.130）

以前附件只能**他 → 她**。她要递一张截图或一份成品，只能指望他自己去 `D:\dsh-home\dsh_orb\inbox` 里翻。dsh.130 起宿主多一个 `send_to_phone` 工具，她可以主动把电脑上的文件/图片递到他手机上，手机画成附件卡。

**工具长什么样**（`packages/host/src/tool-send-to-phone.ts`）：

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `path` | 是 | 绝对路径，或相对她工作区（`inbox/周报.xlsx`） |
| `caption` | 否 | 一句说明，和附件一起出现 |

返回给模型的只有结论，不回吐文件内容：`{ok:true, sent:true}` / `{ok:false, error:'中文原因'}`。文件不存在、是目录、超过 24 MiB、附件库拒收都会如实返回；描述里明确写了「别自己改口说已经发了」。`send_to_phone` 注册在官方 `tools` 服务的全局层（`index.ts` 的 `inject` 里因此多了 `'tools'`），球会话和主窗口会话都看得到——它只是把一个文件递到他的手机，跟哪个会话无关。

**消息形状**：和用户消息**共用一套**字段，只是方向反了。手机收到的仍是一个 `block` 帧：

```json
{ "type": "block", "kind": "assistant", "text": "这是截图",
  "attachments": [{ "kind": "image", "attachmentId": "sha256:…", "mediaType": "image/png",
                    "width": 1440, "height": 900, "name": "截图.png", "bytes": 273118 }] }
```

- `kind` 由后缀决定：png / jpg / jpeg / webp / gif → `image`，其余 → `file`。后缀像图片但附件库存不进去（改过后缀的文本、截断的 png）时退回文件卡，不让整次发送失败。
- 字节存的地方**就是**手机上传用的那一处：`ctx.get('attachments')` 的 `saveImage` / `saveFile` → `D:\dsh-home\attachments\v1\objects\<前两位>/<sha256>`，`attachmentId` 即内容的 sha256。没有第二套存储；`GET /attachment/<id>` 照旧按同一枚 Bearer 令牌把它们取回去。
- 没有 `caption` 时块文本是 `[图片] 截图.png` / `[文件] 报表.xlsx` 这种标签行——`block()` 会丢掉空文本块，而重连后的历史全靠这条块还原卡片。手机画卡片时会把这类标签行隐藏（`visibleText`），桌面上照旧看得到。
- 这种只有标签的块**不进语音**（`block()` 的 `silent` 参数），否则她会把「[图片] 截图.png」念出来。

**卡片怎么画**：助手分支以前只画文字，`ForEach(item.attachments, …)` 只写在 `kind === 'user'` 分支里，所以助手带的附件在手机上是隐形的。现在两个分支共用 `PhotoCard` / `FileCard`：助手消息不套气泡、不右对齐，卡片排在文字**上方**（`Column({space:6})`），点击与缩略图加载复用原组件。

**手机没连的时候**：照样算成功。块和附件元数据先落进 `mobileSnapshot()`，手机下次连上（`hello`）或发 `sync` 时补看到这条；`sent:true` 只表示「已经发进对话」，不表示「手机此刻在线」。这也是为什么不能拿连接数当成功判据。

**已知边界**：工具只管递文件，不解释内容；手机端要重编 HAP 才会画助手附件卡（旧安装会收到 `attachments` 字段但不渲染，文字仍在）。协议版本仍是 3，没有新增消息类型。

