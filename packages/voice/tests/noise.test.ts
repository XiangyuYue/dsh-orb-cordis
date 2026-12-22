import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_MIN_SPEECH_MS, DEFAULT_MIN_SPEECH_RMS, isProtectedShortUtterance, isPureFiller, isSubstantiveInstruction, noiseReason } from '../src/noise.ts'

const AMBIENT_WEAK = { speechMs: 300, speechRms: 0.03 }
const VERY_WEAK = { speechMs: 80, speechRms: 0.0005, minSpeechMs: DEFAULT_MIN_SPEECH_MS, minSpeechRms: DEFAULT_MIN_SPEECH_RMS }

const PROTECTED_INSTRUCTIONS = [
  '开灯', '关灯', '暂停', '继续', '退出', '关机', '重启', '别放', '往下', '往上', '点开', '放大', '缩小',
  '好了', '重来', '停一下', '静音', '回车', '确定', '取消', '返回', '刷新', '保存', '关闭', '打开',
  '删除', '全选', '复制', '粘贴', '截图', '截屏', '锁屏', '播放', '下一首', '上一首', '挂断', '接听',
  '翻页', '算了',
]
// 动作前缀通用规则（不靠逐词枚举）：2~6 个汉字、以常见动作动词开头。
const PREFIX_INSTRUCTIONS = ['关一下', '查天气', '发过去', '转人工', '切歌', '调亮一点', '找一下', '读一下', '写邮件', '按一下']
const PROTECTED_EMOTIONS = ['好烦', '开心', '好耶', '难过', '想你', '我累了', '心累', '崩溃', '焦虑', '委屈', '郁闷', '生气', '无聊', '好累', '饿了', '好困', '好饿', '好开心', '好难受']

describe('utterance noise filtering', () => {
  it('drops blank, punctuation-only and pure filler utterances', () => {
    for (const text of ['', '   ', '，。！？', '...', '啊', '呃', '诶', '那个', '这个', '然后', '啊啊啊', '哦哦哦', '那个那个', '嗯嗯嗯', '呃……']) {
      assert.ok(noiseReason(text) !== undefined, text)
    }
    assert.equal(noiseReason('，。！？'), 'empty')
    assert.equal(noiseReason(''), 'empty')
    assert.equal(noiseReason('啊'), 'filler')
    assert.equal(noiseReason('那个'), 'filler')
    assert.equal(isPureFiller('哈哈哈'), true)
    assert.equal(isPureFiller('打开记事本'), false)
    assert.equal(isPureFiller('算了'), false, '算了 is a real intent, not a filler')
  })

  it('leaves acknowledgements to the existing backchannel path', () => {
    // 宿主先判 isBackchannel 再判噪声；这里放行，避免把「好的」变成新指令。
    for (const text of ['嗯', '嗯嗯', '好的', '明白了', '对', '哦', '噢']) {
      assert.equal(noiseReason(text), undefined, text)
    }
  })

  it('keeps stop words, dismiss phrases, keywords and wake words on the fast path', () => {
    for (const text of ['停', '停止', '停下', '停下来', '别说了', '别做了', '停。', '阿岚停']) {
      assert.equal(noiseReason(text, { ...VERY_WEAK, wakeWords: ['阿岚'] }), undefined, text)
    }
    assert.equal(noiseReason('好的，你给我退下吧。', { ...VERY_WEAK, dismissPhrases: ['退下吧'] }), undefined)
    assert.equal(noiseReason('阿岚', { ...VERY_WEAK, interjectKeyword: '阿岚' }), undefined)
    assert.equal(noiseReason('你好阿岚', { ...VERY_WEAK, wakeWords: ['阿岚'] }), undefined)
    assert.equal(noiseReason('啊', { ...VERY_WEAK, keyword: true }), undefined, 'acoustic keyword hits are never filtered by text')
  })

  it('protects common short commands and short emotion sentences from ambient mic-noise gates', () => {
    for (const text of [...PROTECTED_INSTRUCTIONS, ...PREFIX_INSTRUCTIONS]) {
      assert.equal(isProtectedShortUtterance(text), true, `protected: ${text}`)
      assert.equal(noiseReason(text, AMBIENT_WEAK), undefined, `not noise: ${text}`)
      assert.equal(isSubstantiveInstruction(text), true, `substantive: ${text}`)
    }
    for (const text of PROTECTED_EMOTIONS) {
      assert.equal(isProtectedShortUtterance(text), true, `protected emotion: ${text}`)
      assert.equal(noiseReason(text, AMBIENT_WEAK), undefined, `emotion is not noise: ${text}`)
      assert.equal(isSubstantiveInstruction(text), true, `emotion is substantive: ${text}`)
    }
    // 短指令/短情绪同样豁免单独的极低 RMS（语音能量门槛）。
    for (const text of ['暂停', '继续', '算了', '好烦', '想你']) {
      assert.equal(noiseReason(text, { speechMs: 900, speechRms: 0.002 }), undefined, text)
    }
  })

  it('still rejects filler, punctuation, empty and single-char remnants after a wake prefix', () => {
    for (const text of ['啊', '哦', '噢', '呃', '诶', '那个', '嗯哼']) {
      assert.equal(noiseReason(text, { ...AMBIENT_WEAK, fromWake: true }), 'filler', text)
      assert.equal(isSubstantiveInstruction(text), false, text)
    }
    assert.equal(noiseReason('', { fromWake: true }), 'empty')
    assert.equal(noiseReason('，。！？', { fromWake: true }), 'empty')
    assert.equal(noiseReason('滋', { ...AMBIENT_WEAK, fromWake: true }), 'short', 'single-char junk stays rejected')
    assert.equal(isSubstantiveInstruction('滋'), false)
    // 剥掉唤醒前缀后的真实短指令即使只有 80ms/极低能量也放行（阿岚开灯 → 开灯）。
    assert.equal(noiseReason('开灯', { ...VERY_WEAK, fromWake: true }), undefined)
    // fromWake 不是 keyword:true，单独成句的语气词不会整段跳过。
    assert.equal(noiseReason('啊', { ...VERY_WEAK, keyword: true }), undefined)
    assert.equal(noiseReason('啊', { ...VERY_WEAK, fromWake: true }), 'filler')
  })

  it('drops short or low-energy non-keyword fragments', () => {
    assert.equal(isProtectedShortUtterance('明天多云'), false)
    assert.equal(noiseReason('明天多云', { speechMs: 300 }), 'short')
    assert.equal(noiseReason('明天多云', { speechMs: 800, speechRms: 0.001 }), 'weak')
    assert.equal(noiseReason('明天多云', { speechMs: 800, speechRms: 0.05 }), undefined)
    assert.equal(noiseReason('明天多云'), undefined, 'host fake children without metrics still pass text checks')
    assert.equal(noiseReason('滋', AMBIENT_WEAK), 'short', 'unprotected short fragments still hit the ambient gate')
    assert.equal(noiseReason('滋', { speechMs: 800, speechRms: 0.001 }), 'weak')
    assert.equal(noiseReason('不'), 'short')
    assert.equal(noiseReason('嗯打开记事本', { speechMs: 900, speechRms: 0.05 }), undefined)
  })

  it('requires a substantive instruction for wake-less direct interjection', () => {
    for (const text of ['换个角色继续打', '打开记事本', '继续', '嗯打开记事本', '查一下今天的天气', '等一下', ...PROTECTED_INSTRUCTIONS, ...PREFIX_INSTRUCTIONS, ...PROTECTED_EMOTIONS]) {
      assert.equal(isSubstantiveInstruction(text), true, text)
    }
    for (const text of ['', ' ', '，。', '啊', '嗯', '哦', '那个', '这个', '诶', '好的', '明白了', '啊啊啊', '嗯嗯', '诶诶', '在吗', '滋']) {
      assert.equal(isSubstantiveInstruction(text), false, text)
    }
  })
})
