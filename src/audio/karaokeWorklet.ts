/**
 * 伴奏（人声消除）音频链路。
 *
 * 算法移植自 NASMusicTV 的 SpectralMaskProcessor：
 *   Mid  = (L + R) / 2，Side = (L - R) / 2
 *   Mid 走 250Hz 一阶低通，只保留贝斯/底鼓等居中低频
 *   输出 = 低通 Mid + Side × 1.2（保留立体声伴奏）
 *
 * 这一版比早期「120Hz~8kHz 分频段温和衰减」更激进，是 NASMusicTV 实测后保留的取向：
 * 对残留人声零容忍，低频损失可接受。Web 侧保持同样参数，避免两端听感不一致。
 */

export interface KaraokeDspState {
  lowpass: number
}

export const KARAOKE_CUTOFF_HZ = 250
export const KARAOKE_SIDE_GAIN = 1.2
export const KARAOKE_PROCESSOR_NAME = 'yueting-karaoke-dsp'

/** AudioWorklet 全局由浏览器提供，这里只补充 TS 声明，不参与运行时代码。 */
declare const AudioWorkletProcessor: new () => { port: { onmessage: ((event: MessageEvent) => void) | null } }
declare const sampleRate: number

export function createKaraokeDspState(): KaraokeDspState {
  return { lowpass: 0 }
}

/** 一阶 RC 低通系数：alpha = 1 - exp(-2π·cutoff/sampleRate) */
export function karaokeLowpassAlpha(sampleRateValue: number, cutoffHz: number): number {
  if (!Number.isFinite(sampleRateValue) || sampleRateValue <= 0) return 0
  return 1 - Math.exp((-2 * Math.PI * cutoffHz) / sampleRateValue)
}

/**
 * 单帧处理。保持纯函数风格（除 state.lowpass 外无外部依赖），便于 AudioWorklet
 * 通过 toString() 内联同一份实现，避免 JS 侧与 Worklet 侧算法漂移。
 */
export function processKaraokeStereo(
  state: KaraokeDspState,
  left: number,
  right: number,
  alpha: number,
  sideGain: number,
  enabled: boolean,
  outLeft: Float32Array,
  outRight: Float32Array,
  index: number,
): void {
  if (!enabled) {
    outLeft[index] = left
    outRight[index] = right
    return
  }

  const mid = (left + right) * 0.5
  const side = (left - right) * 0.5
  state.lowpass += alpha * (mid - state.lowpass)
  const lowMid = state.lowpass

  let nextLeft = lowMid + side * sideGain
  let nextRight = lowMid - side * sideGain
  if (nextLeft > 1) nextLeft = 1
  else if (nextLeft < -1) nextLeft = -1
  if (nextRight > 1) nextRight = 1
  else if (nextRight < -1) nextRight = -1

  outLeft[index] = nextLeft
  outRight[index] = nextRight
}

/**
 * 在 Worklet 全局作用域内执行，返回要注册的 processor 类。
 * 常量通过参数传入，避免编译后把模块级 `exports.XXX` 带进 Worklet 源码。
 */
function KaraokeProcessorFactory(cutoffHz: number, sideGain: number) {
  class KaraokeProcessor extends AudioWorkletProcessor {
    private state: KaraokeDspState
    private alpha: number
    private enabled: boolean

    constructor() {
      super()
      this.state = { lowpass: 0 }
      this.alpha = karaokeLowpassAlpha(sampleRate, cutoffHz)
      this.enabled = true
      this.port.onmessage = (event: MessageEvent) => {
        const data = event.data as { type?: string; value?: boolean } | null
        if (data?.type === 'setEnabled') {
          this.enabled = !!data.value
          this.state.lowpass = 0
        } else if (data?.type === 'reset') {
          this.state.lowpass = 0
        }
      }
    }

    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
      const input = inputs[0]
      const output = outputs[0]
      if (!output || output.length === 0) return true

      const left = input?.[0]
      const right = input?.[1]
      if (!left) return true

      const outLeft = output[0]
      const outRight = output[1] ?? outLeft

      // 单声道无法做 Mid/Side，直接旁路，避免把整首歌变成低通闷响。
      if (!right) {
        outLeft.set(left.subarray(0, outLeft.length))
        if (output[1]) output[1].set(left.subarray(0, output[1].length))
        return true
      }

      const frames = Math.min(left.length, right.length, outLeft.length, outRight.length)
      for (let i = 0; i < frames; i += 1) {
        processKaraokeStereo(
          this.state,
          left[i],
          right[i],
          this.alpha,
          sideGain,
          this.enabled,
          outLeft,
          outRight,
          i,
        )
      }
      return true
    }
  }

  return KaraokeProcessor
}

export const KARAOKE_WORKLET_SOURCE = [
  `const KARAOKE_CUTOFF_HZ = ${KARAOKE_CUTOFF_HZ};`,
  `const KARAOKE_SIDE_GAIN = ${KARAOKE_SIDE_GAIN};`,
  `const karaokeLowpassAlpha = ${karaokeLowpassAlpha.toString()};`,
  `const processKaraokeStereo = ${processKaraokeStereo.toString()};`,
  `const KaraokeProcessor = (${KaraokeProcessorFactory.toString()})(${KARAOKE_CUTOFF_HZ}, ${KARAOKE_SIDE_GAIN});`,
  `registerProcessor('${KARAOKE_PROCESSOR_NAME}', KaraokeProcessor);`,
].join('\n')

/** HTMLAudioElement → Worklet → Destination 的常驻链路。 */
export class KaraokeAudioGraph {
  private context: AudioContext | null = null
  private source: MediaElementAudioSourceNode | null = null
  private node: AudioWorkletNode | null = null
  private attachPromise: Promise<void> | null = null
  private enabled = false

  get attached(): boolean {
    return this.node != null
  }

  async attach(audio: HTMLAudioElement): Promise<void> {
    if (this.attachPromise) return this.attachPromise
    this.attachPromise = this.doAttach(audio)
    try {
      await this.attachPromise
    } catch (err) {
      this.attachPromise = null
      throw err
    }
  }

  private async doAttach(audio: HTMLAudioElement): Promise<void> {
    const AudioContextCtor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioContextCtor) throw new Error('WEB_AUDIO_UNSUPPORTED')

    const context = new AudioContextCtor({ latencyHint: 'interactive' })
    const moduleUrl = URL.createObjectURL(
      new Blob([KARAOKE_WORKLET_SOURCE], { type: 'application/javascript' }),
    )
    try {
      await context.audioWorklet.addModule(moduleUrl)
    } catch (err) {
      void context.close().catch(() => {})
      throw err
    } finally {
      URL.revokeObjectURL(moduleUrl)
    }

    try {
      const source = context.createMediaElementSource(audio)
      const node = new AudioWorkletNode(context, KARAOKE_PROCESSOR_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      })
      source.connect(node)
      node.connect(context.destination)
      this.context = context
      this.source = source
      this.node = node
      node.port.postMessage({ type: 'setEnabled', value: this.enabled })
    } catch (err) {
      void context.close().catch(() => {})
      throw err
    }
  }

  async resume(): Promise<void> {
    if (this.context?.state === 'suspended') {
      try {
        await this.context.resume()
      } catch {
        /* 浏览器会在下一次用户手势时再恢复 */
      }
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    this.node?.port.postMessage({ type: 'setEnabled', value: enabled })
  }

  reset(): void {
    this.node?.port.postMessage({ type: 'reset' })
  }

  dispose(): void {
    this.node?.port.postMessage({ type: 'reset' })
    this.node?.disconnect()
    this.source?.disconnect()
    const context = this.context
    this.context = null
    this.source = null
    this.node = null
    this.attachPromise = null
    this.enabled = false
    if (context) void context.close().catch(() => {})
  }
}
