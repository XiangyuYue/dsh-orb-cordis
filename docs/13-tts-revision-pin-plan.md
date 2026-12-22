# 计划书：把 TTS 模型钉到 Hub commit（借鉴上游 0.3.x）

> 状态：**已实施（2026-11-24，`0.2.0-dsh.113`）**。上游参考 `390363b`（0.3.1）的 `packages/voice/src/manifest.ts` 与 `packages/host/src/voice-download.ts`。
> 本计划只改自维护分支（实施时在 `local/orb-build`，其提交已并入现在的 `feat/kernel-0.3-migration`），不回推上游、不合并上游分支。

## 1. 要解决的问题

我们现在下载语音模型用的是**可变引用 `main`**：

```ts
// packages/host/src/voice-download.ts:359（现状）
await fetchToFile(`${origin.base}/${repo}/resolve/main/${encoded}`, dest, file.bytes)
```

Hugging Face 的「仓库不可变」只对 **commit** 成立，`main` 是会动的。上游在 10 天里对同一个文件名产出过 3 个不同摘要，结果是**新装或重下拿到一段摘要表里没有的字节，校验失败、语音起不来**——而我们这种"摘要表里多接一个值"的补丁只是事后追认，下次上游再重传还会再中一次。

上游的结论写得很直白：*"A commit's tree is immutable, but `main` is a moving ref… Every URL therefore resolves a pinned commit, never `main`"*，并且把换版本定义成一次**有意的发布步骤**：改 commit、必要时更新接受摘要、smoke test 合成。

## 2. 目标与非目标

**目标**

1. 所有 TTS 下载 URL 解析到固定 commit，不再出现 `resolve/main`。
2. 已安装目录里的旧文件继续被接受，不触发无谓重下。
3. 新装/重下拿到的字节与钉住的 commit 一致，摘要校验可长期成立。
4. 换模型版本是一次显式改动，写在代码里可评审。

**非目标**

- 不新增/删除接受摘要（我们比上游多一个 `78a9fd17…`，这是 10-29 重导出，继续接受）。
- 不改 ASR / 唤醒词模型的下载路径（那两个不是 Hub 的可变引用问题）。
- 不动上游、不做自动跟随上游版本的机制。

## 3. 方案

### 3.1 manifest 增加三个修订号

`packages/voice/src/manifest.ts`：

```ts
export const TTS_ZH_REVISION = '4ddc32d1724e5ea167116096b860de07b8dcb781'
export const TTS_EN_REVISION = 'be5535c9e754d0dfd3ab66dac34f78c5b5d66d50'
export const TTS_VOCODER_REVISION = 'bee11a0c31f3054fa7e73752e59f50d1e05340af'
```

取值直接对齐上游 0.3.1 钉的那三个 commit（2026-10-24 那批构建）。因为我们的接受摘要表是上游的超集（含 `47e82b11…`、`ff1cc7f7…`、`f8e8bae6…`、`4d7771c0…`、`0574a135…`，另有 `78a9fd17…`），**钉住后新旧两边都能过校验**。

同时把 `manifest.ts` 那段注释改成"commit 不可变、main 会动、换版本是发布步骤"，避免以后有人图省事改回 `main`。

### 3.2 下载器参数化修订号

`packages/host/src/voice-download.ts`：

1. 新增纯函数（可单测）：

   ```ts
   export function hubResolveUrl(base: string, repo: string, revision: string, path: string): string {
     const encoded = path.split('/').map(encodeURIComponent).join('/')
     return `${base}/${repo}/resolve/${revision}/${encoded}`
   }
   ```

2. `TtsPart` 增加 `revision: string`，`TTS_PARTS` 三行分别填 `TTS_ZH_REVISION` / `TTS_EN_REVISION` / `TTS_VOCODER_REVISION`。
3. `downloadHubFile(origins, repo, revision, file, dest)` 多接一个 `revision`，内部改用 `hubResolveUrl`。
4. 调用点（`downloadTts` 里的 `downloadHubFile(...)`）把 `job.part.revision` 传下去。

改动量：`manifest.ts` 约 +12 行（常量 + 注释），`voice-download.ts` 约 +6/-4 行 + 新函数，**不触碰** `fetchToFile`、摘要校验、`absentVoiceModels`、`voice-models.ts`。

## 4. 兼容与迁移

| 场景 | 行为 |
| --- | --- |
| 已经装好（本机现在就是） | 文件都在，`absentVoiceModels` 不触发下载，什么都不变 |
| 缺中文模型要重下 | 从 `resolve/<zh commit>` 拿，字节属于 `47e82b11…`，在现有接受表里 |
| 旧目录里是 10-29 版本（`78a9fd17…`） | 仍在接受表里，不会因为钉住而判失败、也不会被强制替换 |
| 上游以后再改 `main` | 与我们无关，钉的是 commit |

## 5. 测试与验收

1. **单元测试**（`packages/host/tests/`）：新增 `voice-download` 相关的纯函数测试
   - `hubResolveUrl('https://hf-mirror.com', 'csukuangfj/x', 'abc123', 'a/b c.onnx')` → 路径段逐个 `encodeURIComponent`，空格变 `%20`，`/` 保留；
   - 断言不再出现 `resolve/main`。
2. **类型检查**：`npx tsc --noEmit -p packages/voice/tsconfig.json`、`... packages/host/tsconfig.json`。
3. **现有语音测试**：`node --experimental-transform-types --test packages/voice/tests/*.test.ts packages/host/tests/voice*.test.ts`（注意 `voice.test.ts` 有文档记载的 EPIPE 偶发，别误判）。
4. **真机/本机 smoke**（手工，不下载整模型）：
   - 临时把 `D:\dsh-home` 下缓存里的中文模型改名，触发一次真实下载，确认 URL 是 `resolve/<commit>`、进度能走完、摘要通过、语音能出声；完成后把改名还原。
   - 若不想动现有模型：至少用 `curl -I` 验证 `resolve/<commit>/model-steps-3.onnx` 在 `hf-mirror` 上返回 200。
5. **回归**：语音播报（qwen 云端）不受影响；手机端播报链路（`mobile-audio`）不受影响。

## 6. 风险与回滚

| 风险 | 应对 |
| --- | --- |
| 钉住的 commit 在 `hf-mirror` 上 404 | 先 `curl -I` 两个源验证；不行就换 commit 或临时保留 `main` 作为**最后**回退（`TTS_ORIGINS` 尾部加一个 `resolve/main` 的 origin，仅在 404 时命中） |
| 摘要不匹配 | 说明该 commit 的字节不在接受表里，**不要**为了让校验通过就加摘要；先核对是否选错 commit |
| 影响现有安装 | 已装文件不重下，风险面只在"缺文件才下载"的路径 |
| 回滚 | `git revert` 该次提交并重新打包；已下载的文件不需要删除 |

## 7. 发布步骤

1. 改代码 + 加测试，`pnpm build`、`pnpm --filter dsh-orb run pack`（版本升到 `0.2.0-dsh.113`）。
2. desktop profile 换 tarball：`pnpm install --no-frozen-lockfile --update-checksums`。
3. 手工重启 DSH（当前会话跑在 DSH 里，不能自停）。
4. 重启后复验：`/health` 正常、手机连得上、发一句能出声；`local-service.log` 无异常。
5. 更新 `docs/05-voice.md` 或 `docs/09-voice-tts.md` 里关于模型来源的描述，并在 `docs/10-project-map.md` 的"已完成"记一条。

## 8. 明确不做

- 不改摘要接受列表的顺序与内容（除了将来真的换 commit 时的显式评审）。
- 不引入"自动检查上游新版本"的逻辑（我们的更新探测本来就是关的，`DSH_ORB_ALLOW_UPDATE=1` 是唯一逃生口）。
- 不把 ASR/唤醒词一起改，避免把一次低风险改动扩大成下载框架重写。
## 9. 实施记录（2026-11-24）

- `packages/voice/src/manifest.ts`：新增 `TTS_ZH_REVISION = 4ddc32d1…`、`TTS_EN_REVISION = be5535c9…`、`TTS_VOCODER_REVISION = bee11a0c…`，并把原注释改成"commit 不可变、`main` 会动、换版本是发布步骤"。
- `packages/host/src/voice-download.ts`：新增 `hubResolveUrl(base, repo, revision, path)`；`TtsPart` 带 `revision`；`downloadHubFile()` 多接一个 `revision` 并用 `hubResolveUrl` 拼 URL。全仓 `resolve/main` 已清零。
- 落地前逐个 `curl -I -L` 验证钉住的三个文件：都是 200，`content-length` 与下载器检查值一致（75,624,188 / 74,157,257 / 53,884,024）。
- 测试：`packages/host/tests/voice-download.test.ts` 新增 3 条（钉 commit 而非 main、路径分段编码、三个修订号都是 40 位十六进制），该文件 9/9 通过；`packages/voice/tests/*` + `voice-models` + `voice-download` 合计 113 通过 / 0 失败 / 6 跳过；两个包的 `tsc --noEmit` 干净。
- 版本与产物：`0.2.0-dsh.113` 已打包并装进 desktop profile；安装后 `dist/host` 含 `4ddc32d1…`、不含 `resolve/main`。
- 待用户手动重启 DSH 后生效；现有模型文件不触发重下，行为与之前一致。