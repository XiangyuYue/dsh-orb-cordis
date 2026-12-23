# 鸿蒙 2×2 桌面服务卡片集成说明（app-main 阅读）

本模块由 `app-widget-mod` 交付：只新增 `EntryFormAbility.ets`、`WidgetCard.ets`、`alan_form.json` 与本说明；没有修改任何现有文件，也没有运行 hvigor。下面的模块注册需要由 app-main 在 `entry/src/main/module.json5` 中完成。

## 1. SDK 依据（本次实际读取）

- `D:/DevEco Studio/sdk/default/openharmony/ets/api/@ohos.app.form.FormExtensionAbility.d.ts`：`onAddForm(want: Want): formBindingData.FormBindingData` 是同步返回；`onUpdateForm(formId: string, wantParams?: Record<string, Object>): void` 是同步 `void` 回调；`onRemoveForm(formId: string): void`。实际可见性回调叫 `onChangeFormVisibility(newStatus: Record<string, number>): void`，本模块未使用。
- `@ohos.app.form.formBindingData.d.ts`：`createFormBindingData(obj?: Object | string): FormBindingData` 接受对象或 JSON 字符串；字段通过 `@LocalStorageProp` 同名接收。
- `@ohos.app.form.formProvider.d.ts`：`updateForm(formId: string, formBindingData: FormBindingData): Promise<void>`；`onUpdateForm` 内不阻塞等待，给 Promise 挂 `.catch`。
- `@ohos.data.preferences.d.ts`：`getPreferencesSync(context, { name })`、`getSync(key, defaultValue)`、`putSync(key, value)`、`flush(): Promise<void>`。
- `D:/DevEco Studio/sdk/default/openharmony/ets/component/common.d.ts` 第 1981 行：`declare function postCardAction(component: Object, action: Object): void`；卡片用显式 `CardRouterAction` 接口的对象字面量调用，避免无类型字面量。
- `D:/DevEco Studio/sdk/default/openharmony/toolchains/modulecheck/forms.json` 是卡片配置校验定义：顶层 `forms` 数组，必填 `name`、`isDefault`、`supportDimensions`、`defaultDimension`、`updateEnabled`；`displayName`/`description` 允许直接写字符串，`colorMode` 可取 `auto`，`window` 可选。官方模板 `D:/DevEco Studio/plugins/deveco-code-plugin/previewProject/entry/src/main/resources/base/profile/form_config.json` 给出 `src: "./ets/widget/pages/WidgetCard.ets"` 的 HAP 相对路径约定。

## 2. module.json5 需要新增的内容

在 `entry/src/main/module.json5` 的 `module` 对象内，与现有 `abilities` 同级，新增 `extensionAbilities`。不要把它写进 `abilities`，也不要把卡片页加入 `main_pages.json`：

```json5
    "extensionAbilities": [
      {
        "name": "EntryFormAbility",
        "srcEntry": "./ets/entryformability/EntryFormAbility.ets",
        "label": "$string:EntryAbility_label",
        "description": "$string:module_desc",
        "type": "form",
        "metadata": [
          {
            "name": "ohos.extension.form",
            "resource": "$profile:alan_form"
          }
        ]
      }
    ]
```

说明：

- `resource` 必须保持 `$profile:alan_form`，它对应已新增的 `entry/src/main/resources/base/profile/alan_form.json`。
- `label` 与 `description` 复用现有的 `EntryAbility_label`（阿岚）和 `module_desc`，所以**本卡片不需要在 `string.json` 新增条目**。卡片选择器显示名与描述来自 `alan_form.json` 的字面量 `阿岚` 与 `阿岚的最新动态`。若集成时想用独立文案，可选新增 `EntryFormAbility_label`/`EntryFormAbility_desc` 后改这两个引用，不是必需。
- `alan_form.json` 的 `forms[0]`：`name=AlanWidget`、`src=./ets/widget/pages/WidgetCard.ets`、`uiSyntax=arkts`、`window={designWidth:720,autoDesignWidth:true}`、`colorMode=auto`、`isDefault=true`、`updateEnabled=true`、`defaultDimension=2*2`、`supportDimensions=[2*2]`。没有写互斥的 `updateDuration`/`scheduledUpdateTime`，也没有写 schema 不识别的字段。`updateForm` 手动刷新不依赖定时刷新计划。
- 不新增权限，不改 `AppScope/app.json5`，不改主 `EntryAbility`。卡片点击仅把既有主 Ability 拉起，不需要额外路由参数或 `onNewWant` 分支。

## 3. 共享 preferences 契约

主 APP 与 FormExtensionAbility 都使用同一沙箱内的 preferences：`name: 'alan_widget'`。

| 键 | 类型 | 写入方 | 含义 |
| --- | --- | --- | --- |
| `formIdsJson` | string（JSON 字符串数组） | 仅 EntryFormAbility（以及本模块的发布辅助函数不改它） | `onAddForm` 去重追加 formId，`onRemoveForm` 移除。主 APP 绝不要覆盖此键。 |
| `statusText` | string | 主 APP / `publishWidgetData` | 状态短句，如 `阿岚在线`、`电脑离线·已连服务器`、`未连接`。 |
| `lastLine` | string | 主 APP / `publishWidgetData` | 最近一句纯文本摘要，建议不超过 80 字。 |
| `updatedAt` | string | 主 APP / `publishWidgetData` | 本地时间 `HH:mm`，可为空串；卡片有值时显示在右上角。 |

`EntryFormAbility.ets` 额外导出以下函数，主 APP 可直接复用：

- `readWidgetData(context: common.Context): formBindingData.FormBindingData`：读取并对坏值兜底，返回可直接交给 `onAddForm`/`updateForm` 的绑定数据。
- `refreshAllForms(context: common.Context): void`：读取 `formIdsJson`，把当前绑定数据逐个交给 `formProvider.updateForm(formId, data)`；每个调用独立 try/catch 与 `.catch`，无效 formId 不阻断其它卡片。
- `publishWidgetData(context: common.Context, statusText: string, lastLine: string, updatedAt: string): void`：清洗为单行纯文本并截断（状态 32 字、摘要 80 字、时间 16 字），写回三个展示键并 `flush`，随后自动刷新全部已登记卡片。它不触碰 `formIdsJson`。

### 主 APP 的接入方式（推荐）

在已有的前台连接状态变化、收到/完成一条阿岚回复、`onForeground` 等时机，把状态与最近一句摘要同步到卡片。页面 `pages/Index.ets` 已有上下文取法：`const context = this.getUIContext().getHostContext() as common.UIAbilityContext`。

```ts
// pages/Index.ets 顶部（从 EntryAbility 中调用时路径同样是 ../entryformability/EntryFormAbility）
import { publishWidgetData, refreshAllForms } from '../entryformability/EntryFormAbility'

// 状态或最近一句摘要变化时；context 为已有的 UIAbilityContext
publishWidgetData(context, '阿岚在线', lastLine, '14:23')

// 回到前台时即使内容没变也可调用，自动覆盖期间新添加的卡片等场景
refreshAllForms(context)
```

建议状态映射：PC 在线（桥接给出 `pcOnline:true`）用 `阿岚在线`；仅云端桥接可达、PC 离线用 `电脑离线·已连服务器`；网关/服务器都不可达用 `未连接`；尚未连接时由卡片默认显示 `正在连接…`。

`lastLine` 取最近一条阿岚回复或当前最后一段纯文本，去掉 Markdown 标记、换行和多余空白；不要把令牌、认证头、服务地址或大段代码写进去。流式回答期间不必每个 token 都推送，建议在回答完成/状态切换时推，或在前台节流为每几百毫秒一次并确保最终状态送达。卡片只显示 3 行；预览文本超长会被截断省略。

若主 APP 想自己写 preferences 而不调用 `publishWidgetData`，只写 `statusText`/`lastLine`/`updatedAt`，`putSync` 后调用 `flush().catch(() => {})`，然后调用 `refreshAllForms(context)`。不要重写 `formIdsJson`。

## 4. 生命周期与卡片行为

- `onAddForm(want)`：从 `want.parameters[formInfo.FormParam.IDENTITY_KEY]` 取 formId，尝试用 `putSync('formIdsJson', JSON.stringify(...))` 去重登记并异步 `flush`，然后同步返回 `readWidgetData(this.context)`；偏好读取/写入失败也返回兜底数据。
- `onUpdateForm(formId)`：同步返回 `void`，从当前 preferences 读最新值，并调用 `formProvider.updateForm(formId, data)` 异步推送；异常与 Promise 拒绝均吞掉，保留上一帧。
- `onRemoveForm(formId)`：从登记列表移除并回写。
- `WidgetCard.ets`：`@Entry @Component struct WidgetCard`；`@LocalStorageProp` 读取 `statusText`、`lastLine`、`updatedAt`。根容器是浅色 `#FFFDF9` 圆角卡片，14vp 内边距；「岚」字头像、阿岚名称、状态圆点/状态句、最近一句（最多 3 行省略）、底部「点击和阿岚说话」与可选右上时间。
- 点击根容器调用 `postCardAction(this, { action: 'router', abilityName: 'EntryAbility' })`，其中 action 先用显式 `CardRouterAction` 接口标注。拉起的是既有 `EntryAbility`，不依赖额外图片资源。
- 状态句包含「在线」且不含「离线」时圆点为绿色 `#34A853`，其余为灰色 `#A8ADB4`。背景/文字色写死以保证浅色卡片可读，`colorMode:auto` 仅声明卡片跟随宿主模式；如真机深色桌面出现不协调，可后续改成资源色，当前实现仍保持浅色底和深色字。

## 5. 交付后的集成验证（app-main 完成）

1. 合并 module.json5 配置后运行既定 hvigor `assembleHap`，必须为 `BUILD SUCCESSFUL`；确认 `alan_form.json` 打包进 HAP。worker 按分工未运行 hvigor。
2. 如连接真机，安装签名 HAP 后在桌面添加「服务卡片 → 阿岚 → 2×2」，检查初始渲染、状态/摘要变化后的主动刷新、移除后重加、点击拉起主 APP、重启/重建后列表不重复。
3. 设备不可用时至少完成构建与配置校验；本次只做了 SDK 定义核对及静态校验，未做真机卡片渲染验收。
