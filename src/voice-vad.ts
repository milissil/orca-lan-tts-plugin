/**
 * Pure TypeScript Voice Activity Detector, 16kHz PCM frame feature analyzer (300-3400Hz biquad),
 * 400ms pre-roll ring buffer, MicSilenceWatchdog, and WAV header encoder. Zero dependencies.
 */
import type { VadSensitivity } from './protocol'

export type VadPhase = 'armed' | 'speaking'

export type VadConfig = {
  sensitivity: VadSensitivity
  silenceTimeoutMs: number
  thresholdOffsetDb?: number
  minSpeechDurationMs?: number
  minContiguousVoicedMs?: number
  maxUtteranceMs?: number
  onsetFrames?: number
  shortDiscardSilenceMs?: number
  tailPaddingMs?: number
}

export type VadFrameInput = {
  rmsDb: number
  voiceBandDb?: number
  voiceBandRatio?: number
  zcr?: number
  crestFactor?: number
  frameMs: number
  captureDurationMs?: number
}

export type VadDecision =
  | {
      action: 'none'
      phase: VadPhase
      thresholdDb: number
      noiseFloorDb: number
      speechDurationMs: number
      captureDurationMs: number
    }
  | {
      action: 'begin_capture'
      phase: 'speaking'
      thresholdDb: number
      noiseFloorDb: number
      speechDurationMs: number
    }
  | {
      action: 'discard'
      reason: 'too_short' | 'noise_rejected'
      phase: 'armed'
      speechDurationMs: number
    }
  | {
      action: 'commit'
      reason: 'silence' | 'max_duration'
      phase: 'armed'
      durationMs: number
      speechDurationMs: number
      trimTrailingSilenceMs: number
    }

export type VadSensitivityPreset = {
  id: VadSensitivity
  label: string
  minAbsDb: number
  marginDb: number
  holdHysteresisDb: number
  onsetFrames: number
  minVoicedMs: number
  minContiguousVoicedMs: number
  minVoiceBandRatio: number
  maxCrestFactor: number
  maxZcr: number
}

export const VAD_SENSITIVITY_PRESETS: Record<VadSensitivity, VadSensitivityPreset> = {
  high: {
    id: 'high',
    label: '灵敏 (轻声)',
    minAbsDb: -46,
    marginDb: 7,
    holdHysteresisDb: 3.5,
    onsetFrames: 3,
    minVoicedMs: 360,
    minContiguousVoicedMs: 180,
    minVoiceBandRatio: 0.34,
    maxCrestFactor: 10.5,
    maxZcr: 0.44
  },
  medium: {
    id: 'medium',
    label: '标准 (默认)',
    minAbsDb: -42,
    marginDb: 9.5,
    holdHysteresisDb: 3.5,
    onsetFrames: 4,
    minVoicedMs: 420,
    minContiguousVoicedMs: 240,
    minVoiceBandRatio: 0.42,
    maxCrestFactor: 8.8,
    maxZcr: 0.38
  },
  low: {
    id: 'low',
    label: '防噪 (嘈杂)',
    minAbsDb: -36,
    marginDb: 13,
    holdHysteresisDb: 3,
    onsetFrames: 5,
    minVoicedMs: 480,
    minContiguousVoicedMs: 300,
    minVoiceBandRatio: 0.5,
    maxCrestFactor: 7.5,
    maxZcr: 0.34
  }
}

export const DEFAULT_VAD_MAX_UTTERANCE_MS = 60_000
export const DEFAULT_VAD_SHORT_DISCARD_SILENCE_MS = 420
export const DEFAULT_VAD_TAIL_PADDING_MS = 250
export const MIC_SILENT_WARNING_MS = 3_500
export const MIC_SILENT_WARNING_TEXT =
  '持续未检测到麦克风输入（全静音），请检查系统麦克风权限、静音开关或更换设备。'

const INITIAL_NOISE_FLOOR_DB = -52
const MIN_NOISE_FLOOR_DB = -58
const MAX_NOISE_FLOOR_DB = -20
const MAX_START_THRESHOLD_DB = -10
const MIN_START_THRESHOLD_DB = -50
const MIN_SPEECH_ZCR = 0.012
const FLOOR_WINDOW_SIZE = 25
const FAST_CALIBRATION_ALPHA = 0.42
const STEADY_FLOOR_ALPHA = 0.1
const FLOOR_PERCENTILE_RATIO = 0.25
const CALIBRATION_SETTLE_FRAMES = 2

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) {
    return INITIAL_NOISE_FLOOR_DB
  }
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * ratio)))
  return sorted[idx] ?? INITIAL_NOISE_FLOOR_DB
}

export class VoiceActivityDetector {
  private sensitivity: VadSensitivity
  private silenceTimeoutMs: number
  private thresholdOffsetDb: number
  private minSpeechDurationOverrideMs?: number
  private minContiguousVoicedOverrideMs?: number
  private maxUtteranceMs: number
  private onsetFramesOverride?: number
  private shortDiscardSilenceMs: number
  private tailPaddingMs: number

  private phase: VadPhase = 'armed'
  private noiseFloorDb = INITIAL_NOISE_FLOOR_DB
  private floorWindow: number[] = []
  private fastCalibrationRemainingMs = 0
  private calibrationFramesSeen = 0
  private onsetCount = 0
  private onsetAccumMs = 0
  private voicedDurationMs = 0
  private currentVoicedRunMs = 0
  private maxContiguousVoicedMs = 0
  private unvoicedDipFrames = 0
  private captureDurationMs = 0
  private silenceMs = 0
  private manualForced = false

  constructor(config: VadConfig) {
    this.sensitivity = config.sensitivity
    this.silenceTimeoutMs = config.silenceTimeoutMs
    this.thresholdOffsetDb = clamp(config.thresholdOffsetDb ?? 0, -8, 8)
    this.minSpeechDurationOverrideMs = config.minSpeechDurationMs
    this.minContiguousVoicedOverrideMs = config.minContiguousVoicedMs
    this.maxUtteranceMs = config.maxUtteranceMs ?? DEFAULT_VAD_MAX_UTTERANCE_MS
    this.onsetFramesOverride = config.onsetFrames
    this.shortDiscardSilenceMs =
      config.shortDiscardSilenceMs ?? DEFAULT_VAD_SHORT_DISCARD_SILENCE_MS
    this.tailPaddingMs = config.tailPaddingMs ?? DEFAULT_VAD_TAIL_PADDING_MS
  }

  private getPreset(): VadSensitivityPreset {
    return VAD_SENSITIVITY_PRESETS[this.sensitivity]
  }

  private getEffectiveOnsetFrames(): number {
    return this.onsetFramesOverride ?? this.getPreset().onsetFrames
  }

  private getEffectiveMinVoicedMs(): number {
    return this.minSpeechDurationOverrideMs ?? this.getPreset().minVoicedMs
  }

  private getEffectiveMinContiguousMs(): number {
    return this.minContiguousVoicedOverrideMs ?? this.getPreset().minContiguousVoicedMs
  }

  updateConfig(patch: Partial<VadConfig>): void {
    if (patch.sensitivity !== undefined) {
      this.sensitivity = patch.sensitivity
    }
    if (patch.silenceTimeoutMs !== undefined) {
      this.silenceTimeoutMs = patch.silenceTimeoutMs
    }
    if (patch.thresholdOffsetDb !== undefined) {
      this.thresholdOffsetDb = clamp(patch.thresholdOffsetDb, -8, 8)
    }
    if (patch.minSpeechDurationMs !== undefined) {
      this.minSpeechDurationOverrideMs = patch.minSpeechDurationMs
    }
    if (patch.minContiguousVoicedMs !== undefined) {
      this.minContiguousVoicedOverrideMs = patch.minContiguousVoicedMs
    }
    if (patch.maxUtteranceMs !== undefined) {
      this.maxUtteranceMs = patch.maxUtteranceMs
    }
    if (patch.onsetFrames !== undefined) {
      this.onsetFramesOverride = patch.onsetFrames
    }
    if (patch.shortDiscardSilenceMs !== undefined) {
      this.shortDiscardSilenceMs = patch.shortDiscardSilenceMs
    }
    if (patch.tailPaddingMs !== undefined) {
      this.tailPaddingMs = patch.tailPaddingMs
    }
  }

  reset(resetNoiseFloor = false): void {
    this.phase = 'armed'
    this.onsetCount = 0
    this.onsetAccumMs = 0
    this.voicedDurationMs = 0
    this.currentVoicedRunMs = 0
    this.maxContiguousVoicedMs = 0
    this.unvoicedDipFrames = 0
    this.captureDurationMs = 0
    this.silenceMs = 0
    this.manualForced = false
    if (resetNoiseFloor) {
      this.noiseFloorDb = INITIAL_NOISE_FLOOR_DB
      this.floorWindow = []
      this.fastCalibrationRemainingMs = 0
      this.calibrationFramesSeen = 0
    }
  }

  /** Re-learns ambient noise baseline rapidly (e.g. 500ms after playback cooldown). */
  beginFastNoiseCalibration(durationMs = 500): void {
    this.reset(true)
    this.fastCalibrationRemainingMs = Math.max(0, Math.round(durationMs))
    this.calibrationFramesSeen = 0
  }

  forceBeginSpeaking(): void {
    this.phase = 'speaking'
    this.manualForced = true
    this.onsetCount = 0
    this.onsetAccumMs = 0
    this.voicedDurationMs = 0
    this.currentVoicedRunMs = 0
    this.maxContiguousVoicedMs = 0
    this.unvoicedDipFrames = 0
    this.captureDurationMs = 0
    this.silenceMs = 0
  }

  getThresholds(): { startDb: number; holdDb: number; noiseFloorDb: number } {
    const preset = this.getPreset()
    const baseStart = Math.max(preset.minAbsDb, this.noiseFloorDb + preset.marginDb)
    const startDb = clamp(
      baseStart + this.thresholdOffsetDb,
      MIN_START_THRESHOLD_DB,
      MAX_START_THRESHOLD_DB
    )
    const holdDb = startDb - preset.holdHysteresisDb
    return { startDb, holdDb, noiseFloorDb: this.noiseFloorDb }
  }

  getPhase(): VadPhase {
    return this.phase
  }

  private passesSpectralSpeechGate(frame: VadFrameInput): boolean {
    const preset = this.getPreset()
    if (
      typeof frame.voiceBandRatio === 'number' &&
      Number.isFinite(frame.voiceBandRatio) &&
      frame.voiceBandRatio < preset.minVoiceBandRatio
    ) {
      return false
    }
    if (
      typeof frame.crestFactor === 'number' &&
      Number.isFinite(frame.crestFactor) &&
      frame.crestFactor > preset.maxCrestFactor
    ) {
      return false
    }
    if (
      typeof frame.zcr === 'number' &&
      Number.isFinite(frame.zcr) &&
      (frame.zcr < MIN_SPEECH_ZCR || frame.zcr > preset.maxZcr)
    ) {
      return false
    }
    return true
  }

  private updateNoiseFloorSample(effectiveDb: number, crestFactor: number | undefined): void {
    if (typeof crestFactor === 'number' && Number.isFinite(crestFactor) && crestFactor > 7.5) {
      return
    }
    const bounded = clamp(effectiveDb, MIN_NOISE_FLOOR_DB, MAX_NOISE_FLOOR_DB)
    this.floorWindow.push(bounded)
    if (this.floorWindow.length > FLOOR_WINDOW_SIZE) {
      this.floorWindow.shift()
    }
    const target = percentile(this.floorWindow, FLOOR_PERCENTILE_RATIO)
    const fast = this.fastCalibrationRemainingMs > 0 || this.floorWindow.length <= 5
    const alpha = fast ? FAST_CALIBRATION_ALPHA : STEADY_FLOOR_ALPHA
    this.noiseFloorDb = clamp(
      this.noiseFloorDb + alpha * (target - this.noiseFloorDb),
      MIN_NOISE_FLOOR_DB,
      MAX_NOISE_FLOOR_DB
    )
  }

  private hasQualifiedSpeech(): boolean {
    return (
      this.voicedDurationMs >= this.getEffectiveMinVoicedMs() &&
      this.maxContiguousVoicedMs >= this.getEffectiveMinContiguousMs()
    )
  }

  feed(frame: VadFrameInput): VadDecision {
    const frameMs = Math.max(1, Math.round(frame.frameMs))
    const rawDb = clamp(Number.isFinite(frame.rmsDb) ? frame.rmsDb : -60, -60, 0)
    const effectiveDb =
      typeof frame.voiceBandDb === 'number' && Number.isFinite(frame.voiceBandDb)
        ? clamp(frame.voiceBandDb, -60, 0)
        : rawDb
    const spectralOk = this.passesSpectralSpeechGate(frame)
    const { holdDb } = this.getThresholds()

    if (this.phase === 'armed') {
      const calibrating = this.fastCalibrationRemainingMs > 0
      if (calibrating) {
        this.fastCalibrationRemainingMs = Math.max(0, this.fastCalibrationRemainingMs - frameMs)
        this.calibrationFramesSeen += 1
        const isStrongClearSpeech = spectralOk && effectiveDb > -16
        if (!isStrongClearSpeech) {
          this.updateNoiseFloorSample(effectiveDb, frame.crestFactor)
        }
        if (this.calibrationFramesSeen <= CALIBRATION_SETTLE_FRAMES) {
          this.onsetCount = 0
          this.onsetAccumMs = 0
          const updated = this.getThresholds()
          return {
            action: 'none',
            phase: 'armed',
            thresholdDb: updated.startDb,
            noiseFloorDb: this.noiseFloorDb,
            speechDurationMs: 0,
            captureDurationMs: 0
          }
        }
      }

      const activeThresholds = this.getThresholds()
      if (spectralOk && effectiveDb >= activeThresholds.startDb) {
        this.onsetCount += 1
        this.onsetAccumMs += frameMs
        if (this.onsetCount >= this.getEffectiveOnsetFrames()) {
          this.phase = 'speaking'
          this.manualForced = false
          this.voicedDurationMs = this.onsetAccumMs
          this.currentVoicedRunMs = this.onsetAccumMs
          this.maxContiguousVoicedMs = this.onsetAccumMs
          this.unvoicedDipFrames = 0
          this.captureDurationMs = this.onsetAccumMs
          this.silenceMs = 0
          this.onsetCount = 0
          this.onsetAccumMs = 0
          return {
            action: 'begin_capture',
            phase: 'speaking',
            thresholdDb: activeThresholds.startDb,
            noiseFloorDb: this.noiseFloorDb,
            speechDurationMs: this.voicedDurationMs
          }
        }
        return {
          action: 'none',
          phase: 'armed',
          thresholdDb: activeThresholds.startDb,
          noiseFloorDb: this.noiseFloorDb,
          speechDurationMs: 0,
          captureDurationMs: 0
        }
      }

      this.onsetCount = 0
      this.onsetAccumMs = 0
      if (!calibrating) {
        this.updateNoiseFloorSample(effectiveDb, frame.crestFactor)
      }
      const updated = this.getThresholds()
      return {
        action: 'none',
        phase: 'armed',
        thresholdDb: updated.startDb,
        noiseFloorDb: this.noiseFloorDb,
        speechDurationMs: 0,
        captureDurationMs: 0
      }
    }

    const reportedDur =
      typeof frame.captureDurationMs === 'number' && frame.captureDurationMs > 0
        ? frame.captureDurationMs
        : 0
    this.captureDurationMs = Math.max(this.captureDurationMs + frameMs, reportedDur)

    if (this.captureDurationMs >= this.maxUtteranceMs) {
      const durationMs = this.captureDurationMs
      const speechDurationMs = this.voicedDurationMs
      const qualified = this.manualForced || this.hasQualifiedSpeech()
      this.reset(false)
      if (!qualified) {
        return {
          action: 'discard',
          reason: 'noise_rejected',
          phase: 'armed',
          speechDurationMs
        }
      }
      return {
        action: 'commit',
        reason: 'max_duration',
        phase: 'armed',
        durationMs,
        speechDurationMs,
        trimTrailingSilenceMs: 0
      }
    }

    if (spectralOk && effectiveDb >= holdDb) {
      this.voicedDurationMs += frameMs
      this.currentVoicedRunMs += frameMs
      this.unvoicedDipFrames = 0
      if (this.currentVoicedRunMs > this.maxContiguousVoicedMs) {
        this.maxContiguousVoicedMs = this.currentVoicedRunMs
      }
      this.silenceMs = 0
      return {
        action: 'none',
        phase: 'speaking',
        thresholdDb: holdDb,
        noiseFloorDb: this.noiseFloorDb,
        speechDurationMs: this.voicedDurationMs,
        captureDurationMs: this.captureDurationMs
      }
    }

    this.silenceMs += frameMs
    if (this.currentVoicedRunMs > 0) {
      this.unvoicedDipFrames += 1
      if (this.unvoicedDipFrames > 1) {
        this.currentVoicedRunMs = 0
        this.unvoicedDipFrames = 0
      }
    }

    if (
      !this.manualForced &&
      !this.hasQualifiedSpeech() &&
      this.silenceMs >= this.shortDiscardSilenceMs
    ) {
      const speechDurationMs = this.voicedDurationMs
      const reason =
        speechDurationMs >= this.getEffectiveMinVoicedMs() ? 'noise_rejected' : 'too_short'
      this.reset(false)
      return {
        action: 'discard',
        reason,
        phase: 'armed',
        speechDurationMs
      }
    }

    if (!this.manualForced && this.silenceMs >= this.silenceTimeoutMs) {
      const durationMs = this.captureDurationMs
      const speechDurationMs = this.voicedDurationMs
      const trimTrailingSilenceMs = Math.max(0, this.silenceMs - this.tailPaddingMs)
      const qualified = this.hasQualifiedSpeech()
      this.reset(false)
      if (!qualified) {
        return {
          action: 'discard',
          reason:
            speechDurationMs >= this.getEffectiveMinVoicedMs() ? 'noise_rejected' : 'too_short',
          phase: 'armed',
          speechDurationMs
        }
      }
      return {
        action: 'commit',
        reason: 'silence',
        phase: 'armed',
        durationMs,
        speechDurationMs,
        trimTrailingSilenceMs
      }
    }

    return {
      action: 'none',
      phase: 'speaking',
      thresholdDb: holdDb,
      noiseFloorDb: this.noiseFloorDb,
      speechDurationMs: this.voicedDurationMs,
      captureDurationMs: this.captureDurationMs
    }
  }
}

export class MicSilenceWatchdog {
  private silentDurationMs = 0
  private lastRmsDb: number | null = null
  private warned = false

  reset(): void {
    this.silentDurationMs = 0
    this.lastRmsDb = null
    this.warned = false
  }

  feed(input: { rmsDb: number; peakNorm: number; allZero?: boolean; frameMs: number }): {
    warning: string | null
    newlyTriggered: boolean
  } {
    const isAllZero = input.allZero === true || (input.rmsDb <= -59.5 && input.peakNorm <= 0.0002)
    const isFlatLow =
      this.lastRmsDb !== null && Math.abs(input.rmsDb - this.lastRmsDb) < 0.05 && input.rmsDb <= -52
    this.lastRmsDb = input.rmsDb

    if (isAllZero || isFlatLow) {
      this.silentDurationMs += Math.max(1, input.frameMs)
      if (this.silentDurationMs >= MIC_SILENT_WARNING_MS) {
        const newlyTriggered = !this.warned
        this.warned = true
        return { warning: MIC_SILENT_WARNING_TEXT, newlyTriggered }
      }
      return { warning: this.warned ? MIC_SILENT_WARNING_TEXT : null, newlyTriggered: false }
    }

    this.silentDurationMs = 0
    this.warned = false
    return { warning: null, newlyTriggered: false }
  }
}

export type PcmFrameFeatures = {
  rmsDb: number
  voiceBandDb: number
  voiceBandRatio: number
  peakNorm: number
  zcr: number
  crestFactor: number
  allZero: boolean
  frameMs: number
}

// Lightweight 2nd-order band-pass filter (300-3400Hz @ 16kHz) for human voice energy estimation.
class BiquadFilter {
  private readonly b0: number
  private readonly b1: number
  private readonly b2: number
  private readonly a1: number
  private readonly a2: number
  private x1 = 0
  private x2 = 0
  private y1 = 0
  private y2 = 0
  constructor(b0: number, b1: number, b2: number, a1: number, a2: number) {
    this.b0 = b0
    this.b1 = b1
    this.b2 = b2
    this.a1 = a1
    this.a2 = a2
  }

  reset(): void {
    this.x1 = 0
    this.x2 = 0
    this.y1 = 0
    this.y2 = 0
  }

  process(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
    this.x2 = this.x1
    this.x1 = x
    this.y2 = this.y1
    this.y1 = y
    return y
  }
}

function makeHighPass(cutoffHz: number, sampleRate: number): BiquadFilter {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate
  const cos = Math.cos(w0)
  const alpha = Math.sin(w0) / Math.SQRT2
  const a0 = 1 + alpha
  return new BiquadFilter((1 + cos) / 2 / a0, -(1 + cos) / a0, (1 + cos) / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0)
}

function makeLowPass(cutoffHz: number, sampleRate: number): BiquadFilter {
  const w0 = (2 * Math.PI * cutoffHz) / sampleRate
  const cos = Math.cos(w0)
  const alpha = Math.sin(w0) / Math.SQRT2
  const a0 = 1 + alpha
  return new BiquadFilter((1 - cos) / 2 / a0, (1 - cos) / a0, (1 - cos) / 2 / a0, (-2 * cos) / a0, (1 - alpha) / a0)
}

export class Pcm16FrameAnalyzer {
  private readonly sampleRate: number
  private readonly hp: BiquadFilter
  private readonly lp: BiquadFilter

  constructor(sampleRate = 16000) {
    this.sampleRate = sampleRate
    this.hp = makeHighPass(300, sampleRate)
    this.lp = makeLowPass(3400, sampleRate)
  }

  reset(): void {
    this.hp.reset()
    this.lp.reset()
  }

  analyze(pcm16le: Buffer): PcmFrameFeatures {
    const sampleCount = Math.floor(pcm16le.length / 2)
    if (sampleCount <= 0) {
      return {
        rmsDb: -60,
        voiceBandDb: -60,
        voiceBandRatio: 0,
        peakNorm: 0,
        zcr: 0,
        crestFactor: 1,
        allZero: true,
        frameMs: 0
      }
    }

    let sumSq = 0
    let bandSumSq = 0
    let peak = 0
    let zeroCrossings = 0
    let prevSample = 0
    let allZero = true

    for (let i = 0; i < sampleCount; i++) {
      const raw = pcm16le.readInt16LE(i * 2)
      if (raw !== 0) {
        allZero = false
      }
      const x = raw / 32768
      sumSq += x * x
      const absX = Math.abs(x)
      if (absX > peak) {
        peak = absX
      }
      if (i > 0 && ((x >= 0 && prevSample < 0) || (x < 0 && prevSample >= 0))) {
        zeroCrossings += 1
      }
      prevSample = x
      const bp = this.lp.process(this.hp.process(x))
      bandSumSq += bp * bp
    }

    const rms = Math.sqrt(sumSq / sampleCount)
    const bandRms = Math.sqrt(bandSumSq / sampleCount)
    const rmsDb = rms > 1e-6 ? clamp(20 * Math.log10(rms), -60, 0) : -60
    const voiceBandDb = bandRms > 1e-6 ? clamp(20 * Math.log10(bandRms), -60, 0) : -60
    const voiceBandRatio = sumSq > 1e-12 ? clamp(bandSumSq / sumSq, 0, 1) : 0
    const crestFactor = rms > 1e-6 ? clamp(peak / rms, 1, 30) : 1
    const zcr = sampleCount > 1 ? zeroCrossings / (sampleCount - 1) : 0
    const frameMs = Math.round((sampleCount / this.sampleRate) * 1000)

    return {
      rmsDb,
      voiceBandDb,
      voiceBandRatio,
      peakNorm: peak,
      zcr,
      crestFactor,
      allZero,
      frameMs
    }
  }
}

export class PcmPreRollRingBuffer {
  private readonly maxBytes: number
  private readonly chunks: Buffer[] = []
  private totalBytes = 0

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) {
      return
    }
    this.chunks.push(Buffer.from(chunk))
    this.totalBytes += chunk.length
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const overflow = this.totalBytes - this.maxBytes
      const head = this.chunks[0]!
      if (head.length <= overflow) {
        this.chunks.shift()
        this.totalBytes -= head.length
      } else {
        this.chunks[0] = head.subarray(overflow)
        this.totalBytes -= overflow
        break
      }
    }
  }

  snapshot(): Buffer {
    return this.chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(this.chunks, this.totalBytes)
  }

  clear(): void {
    this.chunks.length = 0
    this.totalBytes = 0
  }
}

export function encodePcm16ToWav(pcm16le: Buffer, sampleRate = 16000, channels = 1): Buffer {
  const bitsPerSample = 16
  const byteRate = (sampleRate * channels * bitsPerSample) / 8
  const blockAlign = (channels * bitsPerSample) / 8
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + pcm16le.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(pcm16le.length, 40)
  return Buffer.concat([header, pcm16le])
}

export function formatAudioByteSize(byteLength: number): string {
  const bytes = Math.max(0, Number.isFinite(byteLength) ? Math.round(byteLength) : 0)
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
  }
  const kb = bytes === 0 ? 0 : Math.max(1, Math.round(bytes / 1024))
  return `${kb} KB`
}

export function formatRawAudioVoicePrompt(
  hostPath: string,
  meta?: { durationMs?: number; byteLength?: number }
): string {
  const hasDuration =
    typeof meta?.durationMs === 'number' && Number.isFinite(meta.durationMs) && meta.durationMs >= 0
  const hasBytes =
    typeof meta?.byteLength === 'number' && Number.isFinite(meta.byteLength) && meta.byteLength >= 0
  if (hasDuration && hasBytes) {
    const durationLabel = `${(meta!.durationMs! / 1000).toFixed(1)}s`
    const sizeLabel = formatAudioByteSize(meta!.byteLength!)
    return `听原声 · ${durationLabel} · ${sizeLabel}：\n${hostPath}`
  }
  return `听原声：\n${hostPath}`
}

export function normalizeRecorderDbToMeterRatio(rmsDb: number): number {
  if (!Number.isFinite(rmsDb)) {
    return 0.04
  }
  return clamp((rmsDb + 60) / 54, 0.04, 1)
}
