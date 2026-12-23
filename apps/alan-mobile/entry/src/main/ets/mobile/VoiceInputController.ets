import { speechRecognizer } from '@kit.CoreSpeechKit'
import { abilityAccessCtrl, common, Permissions } from '@kit.AbilityKit'
import { BusinessError } from '@kit.BasicServicesKit'

/**
 * 一次语音输入会话的 UI 回调。所有回调都在主线程同步触发；本类会吞掉 UI 回调抛出的异常，
 * 保证识别状态仍能收尾，不会因为某个回调出错而卡在 starting/listening/finishing。
 */
export interface VoiceInputCallbacks {
  /** state: 'idle' | 'starting' | 'listening' | 'finishing' | 'error'；error 后会立即再发一次 idle。 */
  onStateChange: (state: string, detail: string) => void
  /**
   * 边说边出的显示文本。它是本段语音到目前为止的完整最佳文本快照（整段累计，不是增量 delta），
   * 调用方应用它替换本次语音写入的草稿区间，不要追加在上一次 partial 后面。文本已 trim，非空才回调。
   */
  onPartial: (text: string) => void
  /**
   * 本段识别的最终整段文本，非空才回调，每段至多一次。最终文本同样应替换本次语音的草稿区间，不是追加。
   * 空结果 / cancel / 识别中断不会触发 onFinal。
   */
  onFinal: (text: string) => void
}

/**
 * 基于 CoreSpeechKit 的离线中文听写控制器（@kit.CoreSpeechKit → speechRecognizer）。
 * 已核对随 DevEco SDK 提供的 @hms.ai.speechRecognizer.d.ts：
 * - createEngine 的 online: 1 表示离线，language 仅支持 'zh-CN'；
 * - startListening(params) 由识别引擎自行调用系统麦克风，本 SDK 版本没有 audioSource 参数；
 * - writeAudio 用于外部音频流，本控制器不使用；finish/cancel/shutdown 都是同步 void 方法；
 * - 结果字段为 SpeechRecognitionResult.result / isFinal / isLast。
 * 识别完全在本机完成，不依赖电脑或云端在线；只负责收音转文字，不发送消息。
 */
export class VoiceInputController {
  private static readonly MAX_LISTEN_MS: number = 30000
  private static readonly FINISH_FALLBACK_MS: number = 3000
  private static readonly MAX_START_ATTEMPTS: number = 2

  private readonly context: common.UIAbilityContext
  private readonly callbacks: VoiceInputCallbacks
  private readonly engineCreateParams: speechRecognizer.CreateEngineParams
  private engine: speechRecognizer.SpeechRecognitionEngine | null = null
  /** 'idle' | 'starting' | 'listening' | 'finishing' | 'error'（error 只存在于 onStateChange 回调期间）。 */
  private state: string = 'idle'
  private sessionId: string = ''
  private seq: number = 0
  /** 会话代次令牌：start/cancel/release/收尾都会递增，旧引擎回调无法影响新会话。 */
  private epoch: number = 0
  /** 当前段最新的识别文本快照（不是增量）。 */
  private segmentText: string = ''
  private finalEmitted: boolean = false
  private maxTimer: number = -1
  private finishTimer: number = -1

  constructor(context: common.UIAbilityContext, callbacks: VoiceInputCallbacks) {
    this.context = context
    this.callbacks = callbacks
    // 不传 extraParams：SDK 默认 locate='CN'、recognizerMode='short'。
    const createParams: speechRecognizer.CreateEngineParams = {
      language: 'zh-CN',
      online: 1
    }
    this.engineCreateParams = createParams
  }

  /**
   * 运行时申请麦克风权限。权限结果 authResults[i] === 0 才表示已授权；
   * 被拒绝、权限未在 module.json5 声明或系统调用异常都返回 false，绝不抛未捕获异常。
   * 注意：module.json5 仍需声明 ohos.permission.MICROPHONE（由集成任务配置）。
   */
  static async requestMicPermission(context: common.UIAbilityContext): Promise<boolean> {
    try {
      const manager: abilityAccessCtrl.AtManager = abilityAccessCtrl.createAtManager()
      const permissionList: Permissions[] = ['ohos.permission.MICROPHONE']
      const result = await manager.requestPermissionsFromUser(context, permissionList)
      if (result.authResults.length === 0 || result.authResults.length !== permissionList.length) {
        return false
      }
      for (let i: number = 0; i < result.authResults.length; i++) {
        if (result.authResults[i] !== 0) {
          return false
        }
      }
      return true
    } catch (err) {
      return false
    }
  }

  /** 仅真正在收音（listening）时为 true；starting/finishing 请配合 isActive() 判断。 */
  isListening(): boolean {
    return this.state === 'listening'
  }

  /** starting / listening / finishing 任一阶段都为 true，供 UI 判断是否显示停止/取消按钮。 */
  isActive(): boolean {
    return this.state === 'starting' || this.state === 'listening' || this.state === 'finishing'
  }

  /**
   * 申请权限 → 创建/复用引擎 → 开始离线识别。
   * 当前会话仍 active 时再次调用直接返回 false（调用方应在 active 时走 finish()/cancel()）。
   * 启动失败会回调 onStateChange('error', 中文原因)，随后立即复位 'idle'，返回 false，绝不卡在 starting。
   */
  async start(): Promise<boolean> {
    if (this.isActive()) {
      return false
    }
    const epoch: number = ++this.epoch
    this.seq++
    const sid: string = 'vs-' + Date.now().toString() + '-' + this.seq.toString()
    this.sessionId = sid
    this.segmentText = ''
    this.finalEmitted = false
    this.clearTimers()
    this.state = 'starting'
    this.emitState('starting', '正在准备语音识别')
    if (epoch !== this.epoch) {
      return false
    }

    const granted: boolean = await VoiceInputController.requestMicPermission(this.context)
    if (epoch !== this.epoch) {
      return false
    }
    if (!granted) {
      this.fail(epoch, '无法使用麦克风：请在系统设置中允许本应用使用麦克风', false)
      return false
    }

    let failCode: number = 0
    let failReason: string = '请稍后重试'
    for (let attempt: number = 0; attempt < VoiceInputController.MAX_START_ATTEMPTS; attempt++) {
      if (epoch !== this.epoch) {
        return false
      }
      try {
        let eng: speechRecognizer.SpeechRecognitionEngine | null = this.engine
        if (eng === null) {
          const created: speechRecognizer.SpeechRecognitionEngine =
            await speechRecognizer.createEngine(this.engineCreateParams)
          if (epoch !== this.epoch) {
            // 创建期间用户已取消或页面已销毁：释放刚创建的引擎，保持旧会话无回调。
            this.shutdownSpecific(created)
            return false
          }
          this.engine = created
          eng = created
        }
        if (eng === null) {
          continue
        }
        if (eng.isBusy()) {
          failCode = 1002200006
          failReason = this.describeError(failCode)
          this.discardEngine()
          continue
        }
        eng.setListener(this.makeListener(epoch, sid))
        const audioInfo: speechRecognizer.AudioInfo = {
          audioType: 'pcm',
          sampleRate: 16000,
          soundChannel: 1,
          sampleBit: 16
        }
        const startParams: speechRecognizer.StartParams = {
          sessionId: sid,
          audioInfo: audioInfo
        }
        eng.startListening(startParams)
        if (epoch !== this.epoch) {
          // 同步回调已收尾或被取消。
          return false
        }
        if (this.state === 'starting') {
          this.state = 'listening'
          this.emitState('listening', '正在聆听，请说话')
        }
        if (epoch === this.epoch && this.state === 'listening') {
          this.armMaxTimer(epoch)
        }
        return epoch === this.epoch && this.isActive()
      } catch (err) {
        const be: BusinessError = err as BusinessError
        failCode = typeof be.code === 'number' ? be.code : 0
        failReason = this.describeError(failCode)
        // 无论旧引擎是否仍登记在案，都丢弃引用并 shutdown；下一次尝试重新创建。
        this.discardEngine()
      }
    }

    if (epoch !== this.epoch) {
      return false
    }
    this.fail(epoch, '语音识别暂时不可用：' + failReason, true)
    return false
  }

  /**
   * 正常结束收音并等待最终结果（isFinal/isLast、onComplete，或 3 秒兜底）。
   * 已有 segmentText 时，兜底会把它作为唯一一次 onFinal 发出；无文本则静默回 idle。重复调用无副作用。
   * 若尚在 starting（权限框/创建引擎阶段）则等价于 cancel()：尚未开始收音，不会产出最终文本。
   */
  finish(): void {
    if (this.state === 'starting') {
      this.cancel()
      return
    }
    if (this.state !== 'listening') {
      return
    }
    const epoch: number = this.epoch
    this.clearMaxTimer()
    this.state = 'finishing'
    this.emitState('finishing', '正在完成识别')
    if (epoch !== this.epoch) {
      return
    }
    const eng: speechRecognizer.SpeechRecognitionEngine | null = this.engine
    if (eng === null) {
      this.settleByFallback(epoch)
      return
    }
    try {
      eng.finish(this.sessionId)
    } catch (err) {
      // 结束指令失败时不再等 3 秒，立即用已有文本兜底收尾。
      if (epoch === this.epoch) {
        this.settleByFallback(epoch)
      }
      return
    }
    if (epoch !== this.epoch) {
      // finish() 的同步回调已经给出最终结果并收尾。
      return
    }
    this.armFinishTimer(epoch)
  }

  /**
   * 立即中止本段：调用引擎 cancel(sessionId)、递增 epoch，使后续 onResult/onComplete/onError 全部失效。
   * 不会触发 onFinal；不销毁引擎，下次 start 可复用。空闲时调用无副作用。
   */
  cancel(): void {
    if (!this.isActive()) {
      return
    }
    const wasRecognizing: boolean = this.state === 'listening' || this.state === 'finishing'
    this.clearTimers()
    this.epoch++
    this.finalEmitted = true
    this.segmentText = ''
    if (wasRecognizing && this.engine !== null) {
      try {
        this.engine.cancel(this.sessionId)
      } catch (err) {
        // 引擎可能已结束或正在重建；令牌已失效，忽略即可。
      }
    }
    this.state = 'idle'
    this.emitState('idle', '已取消')
  }

  /**
   * 页面销毁时调用：使所有令牌失效、清定时器、尝试 cancel + 无条件 shutdown 并丢弃引擎引用。
   * 幂等，可重复调用；之后若还想用，再次 start() 会重新 createEngine。
   */
  release(): void {
    const wasActive: boolean = this.isActive()
    const wasRecognizing: boolean = this.state === 'listening' || this.state === 'finishing'
    this.epoch++
    this.clearTimers()
    if (wasRecognizing && this.engine !== null) {
      try {
        this.engine.cancel(this.sessionId)
      } catch (err) {
        // 引擎已停止时 cancel 可能报错，释放流程继续。
      }
    }
    this.finalEmitted = true
    this.segmentText = ''
    this.discardEngine()
    this.sessionId = ''
    const shouldNotify: boolean = this.state !== 'idle'
    this.state = 'idle'
    if (wasActive || shouldNotify) {
      this.emitState('idle', '')
    }
  }

  /** 每次会话创建独立的 listener；五个成员都是 d.ts 中 RecognitionListener 的必需方法。 */
  private makeListener(epoch: number, sid: string): speechRecognizer.RecognitionListener {
    const listener: speechRecognizer.RecognitionListener = {
      onStart: (sessionId: string, eventMessage: string): void => {
        if (epoch !== this.epoch || sessionId !== sid) {
          return
        }
        if (this.state === 'starting') {
          this.state = 'listening'
          this.emitState('listening', '正在聆听，请说话')
        }
      },
      onEvent: (sessionId: string, eventCode: number, eventMessage: string): void => {
        // vadBegin(1) / vadEnd(3) 只是说话起止提示，不改变会话状态；结果由 onResult/onComplete 收尾。
      },
      onResult: (sessionId: string, result: speechRecognizer.SpeechRecognitionResult): void => {
        if (epoch !== this.epoch || sessionId !== sid || this.finalEmitted) {
          return
        }
        if (this.state !== 'starting' && this.state !== 'listening' && this.state !== 'finishing') {
          return
        }
        const text: string = result.result.trim()
        if (text.length > 0) {
          // result.result 是本段最佳文本快照：覆盖上一次 partial，不做字符串拼接。
          this.segmentText = text
        }
        if (result.isFinal || result.isLast) {
          const finalText: string = this.segmentText.trim()
          if (finalText.length > 0) {
            this.emitFinalAndIdle(epoch, finalText)
          } else {
            this.finishSilently(epoch)
          }
          return
        }
        if (text.length > 0) {
          this.emitPartial(text)
        }
      },
      onComplete: (sessionId: string, eventMessage: string): void => {
        if (epoch !== this.epoch || sessionId !== sid || this.finalEmitted) {
          return
        }
        if (this.state !== 'starting' && this.state !== 'listening' && this.state !== 'finishing') {
          return
        }
        const text: string = this.segmentText.trim()
        if (text.length > 0) {
          // 正常路径下 isFinal 已先到；若设备只给 onComplete，则用最后快照补发唯一一次 onFinal。
          this.emitFinalAndIdle(epoch, text)
        } else {
          this.finishSilently(epoch)
        }
      },
      onError: (sessionId: string, errorCode: number, errorMessage: string): void => {
        if (epoch !== this.epoch || sessionId !== sid) {
          return
        }
        if (this.state !== 'starting' && this.state !== 'listening' && this.state !== 'finishing') {
          return
        }
        // 错误信息只转成简短中文原因，不向 UI 暴露英文堆栈或用户语音内容。
        this.fail(epoch, '语音识别中断：' + this.describeError(errorCode), true)
      }
    }
    return listener
  }

  /** 30 秒防永久收音：到点自动 finish，再补一条中文状态提示。 */
  private armMaxTimer(epoch: number): void {
    this.clearMaxTimer()
    this.maxTimer = setTimeout((): void => {
      this.maxTimer = -1
      if (epoch !== this.epoch || this.state !== 'listening') {
        return
      }
      this.finish()
      if (epoch === this.epoch && String(this.state) === 'finishing') {
        this.emitState('finishing', '已达到单次语音时长上限，正在自动结束')
      }
    }, VoiceInputController.MAX_LISTEN_MS)
  }

  /** finish 之后的 3 秒兜底，确保不会永远停在 finishing。 */
  private armFinishTimer(epoch: number): void {
    this.clearFinishTimer()
    this.finishTimer = setTimeout((): void => {
      this.finishTimer = -1
      if (epoch !== this.epoch || this.state !== 'finishing') {
        return
      }
      this.settleByFallback(epoch)
    }, VoiceInputController.FINISH_FALLBACK_MS)
  }

  /** 兜底收尾：有已识别快照就当作最终文本发一次，否则静默回 idle。 */
  private settleByFallback(epoch: number): void {
    if (epoch !== this.epoch) {
      return
    }
    const text: string = this.segmentText.trim()
    if (text.length > 0) {
      this.emitFinalAndIdle(epoch, text)
    } else {
      this.finishSilently(epoch)
    }
  }

  /** 发出唯一一次非空 onFinal，随后（未被新会话占用时）发 idle。 */
  private emitFinalAndIdle(epoch: number, text: string): void {
    if (epoch !== this.epoch || this.finalEmitted) {
      return
    }
    this.finalEmitted = true
    this.segmentText = text
    this.clearTimers()
    const token: number = epoch + 1
    this.epoch = token
    // 先置内部 idle，允许 onFinal 回调里立即 start() 下一段；下一段会拿到更新的 epoch。
    this.state = 'idle'
    try {
      this.callbacks.onFinal(text)
    } catch (err) {
      // UI 回调异常不影响状态收尾。
    }
    if (this.epoch === token && this.state === 'idle') {
      this.emitState('idle', '')
    }
  }

  /** 空结果/取消式收尾：不触发 onFinal，直接 idle。 */
  private finishSilently(epoch: number): void {
    if (epoch !== this.epoch) {
      return
    }
    this.clearTimers()
    this.finalEmitted = true
    this.segmentText = ''
    this.epoch++
    this.state = 'idle'
    this.emitState('idle', '')
  }

  /**
   * 失败收尾：先发 error，再立即发 idle 并复位内部状态；递增 epoch 屏蔽旧引擎之后的所有回调。
   * 若 error 回调里重新 start()，则尊重新会话，不再补发旧会话的 idle。
   */
  private fail(epoch: number, detail: string, destroyEngine: boolean): void {
    if (epoch !== this.epoch) {
      return
    }
    this.clearTimers()
    const token: number = epoch + 1
    this.epoch = token
    this.finalEmitted = true
    this.segmentText = ''
    this.state = 'error'
    if (destroyEngine) {
      this.discardEngine()
    }
    this.emitState('error', detail)
    if (this.epoch === token && this.state === 'error') {
      this.state = 'idle'
      this.emitState('idle', '')
    }
  }

  /** 只是取消引擎资源；下次 start 会重新 createEngine。 */
  private discardEngine(): void {
    const eng: speechRecognizer.SpeechRecognitionEngine | null = this.engine
    this.engine = null
    if (eng !== null) {
      this.shutdownSpecific(eng)
    }
  }

  private shutdownSpecific(eng: speechRecognizer.SpeechRecognitionEngine): void {
    try {
      eng.shutdown()
    } catch (err) {
      // 引擎可能已经释放，忽略 shutdown 异常。
    }
  }

  private emitState(state: string, detail: string): void {
    try {
      this.callbacks.onStateChange(state, detail)
    } catch (err) {
      // UI 回调异常不能阻断识别回收。
    }
  }

  private emitPartial(text: string): void {
    try {
      this.callbacks.onPartial(text)
    } catch (err) {
      // 同上：partial 写入草稿失败不终止识别。
    }
  }

  private clearMaxTimer(): void {
    if (this.maxTimer >= 0) {
      clearTimeout(this.maxTimer)
      this.maxTimer = -1
    }
  }

  private clearFinishTimer(): void {
    if (this.finishTimer >= 0) {
      clearTimeout(this.finishTimer)
      this.finishTimer = -1
    }
  }

  private clearTimers(): void {
    this.clearMaxTimer()
    this.clearFinishTimer()
  }

  /** 把 SDK 数字错误码折叠成给用户看的简短中文原因，不直接展示英文 errorMessage。 */
  private describeError(code: number): string {
    switch (code) {
      case 1002200001:
        return '引擎初始化失败'
      case 1002200002:
        return '启动收音失败'
      case 1002200003:
        return '录音时间过长'
      case 1002200004:
        return '结束识别失败'
      case 1002200005:
        return '取消识别失败'
      case 1002200006:
        return '识别服务正忙，请稍后再试'
      case 1002200007:
        return '识别引擎未就绪，请重试'
      case 1002200008:
        return '识别引擎正在重建，请稍后重试'
      case 1002200009:
        return '系统语音服务暂时不可用，请稍后重试'
      case 1002200010:
        return '音频写入失败，请重试'
      case 401:
        return '当前设备不支持该识别配置'
      default:
        return code > 0 ? '请检查麦克风后重试（错误码 ' + code.toString() + '）' : '请稍后重试'
    }
  }
}
