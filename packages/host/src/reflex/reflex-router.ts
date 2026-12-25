/**
 * Pure, conservative router deciding whether a user utterance belongs to the real-time reflex
 * engine or to Alann's main conversation. Prefer missing a trigger over hijacking normal chat.
 */

export type ReflexRoute =
  | { kind: 'normal' }
  | { kind: 'start'; goal: string }
  | { kind: 'stop' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'forward'; text: string; partial: boolean }

// Explicit prefixes (highest priority): allow optional colon/comma/space or direct content.
// `reflex` must not match English words like `reflexology`.
const EXPLICIT_PREFIX_RE = /^(?:(实时操作|快速操作|帮我操作电脑|让反射手)\s*[:：，,]?\s*|reflex(?![A-Za-z])\s*[:：，,]?\s*)([\s\S]+)$/iu

const STOP_RE = /^(?:停|停下|停止|停停停|停一下|别动|别点了|别操作了|先停一下|停下来|快停下|手停一下|取消操作|stop)[吧啊呀啦呢]?[！!。.\s]*$/iu
const PAUSE_RE = /^(?:暂停|先暂停|暂停一下|缓一下|稍停|先缓缓)[吧啊呀啦呢]?[！!。.\s]*$/u
const RESUME_RE = /^(?:继续|接着打|继续打|接着刚才|恢复操作|接着操作|继续操作|接着刚才的)[吧啊呀啦呢]?[！!。.\s]*$/u

// Technical Q&A / programming / document-writing intents never auto-trigger desktop control.
const NEGATIVE_INTENT_RE = new RegExp(
  [
    '写[^。！!\n]{0,24}脚本',
    '写[^。！!\n]{0,16}代码',
    '写代码', '代码里', '代码中', '脚本里',
    '如何实现', '怎么实现', '怎么写', '怎样实现', '怎么做',
    '原理', '什么是', '什么是', '为什么会', '为什么', '为啥',
    '帮我分析', '分析一下', '帮我查', '查一下', '调研',
    '文档', 'PPT', 'ppt', 'pdf', 'PDF', 'Excel公式', 'Excel 公式',
    '鼠标坏了', '键盘坏了', '失灵', '故障', '报错', '怎么修', '怎么办', '教程',
  ].join('|'),
  'u',
)

// Messaging to real people (WeChat etc.) is excluded from implicit auto-routing (explicit prefix still works).
const HIGH_RISK_MESSAGE_RE = /(?:微信|QQ|飞书|钉钉|企微|好友|联系人|群)[^。\n]{0,20}(?:发消息|发给|发条|发个|发送|转给|转发|告诉|通知|红包|转账)|(?:发消息|发个消息|发条消息|发微信)[^。\n]{0,16}(?:给|说)|(?:给|帮)[^。\n]{0,8}(?:发微信|发消息|发条微信)/u

const DESKTOP_NOUN_RE = /电脑|屏幕|桌面|光标|窗口|任务栏|开始菜单|桌面图标|回收站/u
const DESKTOP_APP_RE = /记事本|计算器|画图|浏览器|浏览器窗口|编辑器窗口|文件夹窗口|资源管理器|设置窗口/u
const GAME_TARGET_RE = /镜牢/u

const DIRECT_GUI_VERB_RE = /点一下|点击|点开|点|双击|右键|按下|按一下|按|输入|打字|打开|启动|关掉|关闭|最小化|最大化|拖动|拖拽|拖动|滚动|滚一下|往下滚|往上滚|滑一下|滑动|切换|选中|勾选|刷新|下拉/u
const GUI_COMBO_INTENT_RE = /帮我|帮忙|请|给我|替我|自动|实时|直接|操作|把|将|在|去/u
const FORWARD_REDIRECT_RE = /点|按|输入|滚动|往下|往上|别买|换成|改成|重试|滑|拖/u
const QUESTION_FORM_RE = /为什么|什么是|原理|吗[？?]?$|？|\?$/u

function matchExplicitPrefix(text: string): { goal: string } | null {
  const t = text.trim()
  const m = EXPLICIT_PREFIX_RE.exec(t)
  if (!m) return null
  const goal = (m[2] ?? '').trim()
  if (!goal) return null
  return { goal }
}

export function isStopCommand(text: string): boolean {
  const s = text.trim()
  if (!s || s.length > 12) return false
  return STOP_RE.test(s)
}

export function isPauseCommand(text: string): boolean {
  const s = text.trim()
  if (!s || s.length > 10) return false
  return PAUSE_RE.test(s)
}

export function isResumeCommand(text: string): boolean {
  const s = text.trim()
  if (!s || s.length > 10) return false
  return RESUME_RE.test(s)
}

export function isExplicitDesktopTask(text: string): boolean {
  const t = text.trim()
  if (!t) return false
  if (matchExplicitPrefix(t)) return true
  if (NEGATIVE_INTENT_RE.test(t)) return false
  if (HIGH_RISK_MESSAGE_RE.test(t)) return false
  if (/^(?:请|帮我|帮忙)?(?:操作|控制)(?:一下)?(?:电脑|桌面|鼠标)$/u.test(t)) return true

  // Game continuation patterns like 接着推镜牢 / 帮我打一下镜牢
  if (GAME_TARGET_RE.test(t) && /(?:接着|继续)?(?:推|打|刷|玩|操作)(?:一下|几把)?镜牢|镜牢[^。\n]{0,8}(?:推|打|刷|玩)|(?:接着|继续)(?:推|打|刷)镜牢/u.test(t)) {
    return true
  }

  // Screen/desktop + concrete GUI verb (+ light helper intent so '点击事件的原理' etc. stay excluded)
  if (DESKTOP_NOUN_RE.test(t) && DIRECT_GUI_VERB_RE.test(t) && (GUI_COMBO_INTENT_RE.test(t) || /^(?:(?:桌面|屏幕)(?:上|里)?|帮我|在|把|将|往|去|点|按|滚|滑|双击|右键)/u.test(t))) {
    // Require explicit manipulation rather than abstract discussion about '屏幕' / '窗口'
    if (!/(?:什么是|介绍一下|讲讲)/u.test(t)) return true
  }

  // Named safe desktop app + direct manipulation
  if (DESKTOP_APP_RE.test(t) && DIRECT_GUI_VERB_RE.test(t)) {
    return true
  }

  return false
}

export function decideReflexRoute(
  text: string,
  opts: { reflexActive: boolean; enabled: boolean; source?: string },
): ReflexRoute {
  const s = text.trim()
  if (!s) return { kind: 'normal' }

  // Emergency stop always wins while reflex task is active, even if feature flag got disabled.
  if (opts.reflexActive && isStopCommand(s)) return { kind: 'stop' }
  if (opts.reflexActive && isPauseCommand(s)) return { kind: 'pause' }

  const explicit = matchExplicitPrefix(s)
  if (explicit) {
    if (!opts.enabled) return { kind: 'normal' }
    return { kind: 'start', goal: explicit.goal }
  }

  if (opts.reflexActive) {
    if (opts.enabled && isResumeCommand(s)) return { kind: 'resume' }
    if (
      opts.enabled &&
      s.length <= 80 &&
      FORWARD_REDIRECT_RE.test(s) &&
      !QUESTION_FORM_RE.test(s) &&
      !isPauseCommand(s)
    ) {
      return { kind: 'forward', text: s, partial: false }
    }
    return { kind: 'normal' }
  }

  if (opts.enabled && isExplicitDesktopTask(s)) return { kind: 'start', goal: s }
  return { kind: 'normal' }
}
