/**
 * Windows DirectShow microphone discovery (preferring ASCII Alternative Name `@device_cm_...`)
 * and 16kHz mono s16le PCM capture via `ffmpeg -f dshow`, with 400ms pre-roll ring buffer
 * and 48k `.m4a` encoding (falling back cleanly to pure-JS `.wav`).
 */
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resolveMediaBinary } from './desktop-audio-player'
import type { MicDeviceInfo, MicTestResult } from './protocol'
import {
  encodePcm16ToWav,
  Pcm16FrameAnalyzer,
  PcmPreRollRingBuffer,
  type PcmFrameFeatures
} from './voice-vad'

export const CAPTURE_SAMPLE_RATE = 16_000
export const CAPTURE_CHANNELS = 1
export const CAPTURE_BYTES_PER_SECOND = CAPTURE_SAMPLE_RATE * CAPTURE_CHANNELS * 2
export const CAPTURE_FRAME_MS = 60
export const CAPTURE_FRAME_BYTES = Math.round((CAPTURE_BYTES_PER_SECOND * CAPTURE_FRAME_MS) / 1000)
export const PRE_ROLL_MS = 400
export const PRE_ROLL_BYTES = Math.round((CAPTURE_BYTES_PER_SECOND * PRE_ROLL_MS) / 1000)
const MAX_CAPTURE_BYTES = CAPTURE_BYTES_PER_SECOND * 65
const MIN_CAPTURE_MS = 280

function isPureAscii(text: string): boolean {
  return /^[\x20-\x7E]+$/.test(text)
}

/**
 * Parses `ffmpeg -hide_banner -list_devices true -f dshow -i dummy` stderr output.
 * Extracts DirectShow audio devices along with their pure-ASCII Alternative Name (`@device_cm_...`).
 */
export function parseDirectShowAudioDevices(stderrText: string): MicDeviceInfo[] {
  const lines = stderrText.split(/\r?\n/)
  const devices: MicDeviceInfo[] = []
  let legacyAudioSection = false
  let awaitingAltForIndex: number | null = null

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    if (/DirectShow video devices/i.test(line)) {
      legacyAudioSection = false
      awaitingAltForIndex = null
      continue
    }
    if (/DirectShow audio devices/i.test(line)) {
      legacyAudioSection = true
      awaitingAltForIndex = null
      continue
    }

    const altMatch = /Alternative name\s+"([^"]+)"/i.exec(line)
    if (altMatch && awaitingAltForIndex !== null) {
      const alt = altMatch[1]!.trim()
      const target = devices[awaitingAltForIndex]
      if (target && alt) {
        const ascii = isPureAscii(alt)
        target.alternativeName = alt
        target.isAsciiAlternative = ascii
        if (ascii) {
          target.captureSpecifier = alt
        }
      }
      awaitingAltForIndex = null
      continue
    }

    // Modern ffmpeg format: [dshow @ ...] "Device Name" (audio)
    const typedMatch = /\]\s+"([^"]+)"\s+\((audio|video|none)\)/i.exec(line)
    if (typedMatch) {
      const friendlyName = typedMatch[1]!.trim()
      const kind = typedMatch[2]!.toLowerCase()
      if (kind === 'audio' && friendlyName) {
        devices.push({
          friendlyName,
          alternativeName: null,
          captureSpecifier: friendlyName,
          isAsciiAlternative: false
        })
        awaitingAltForIndex = devices.length - 1
      } else {
        awaitingAltForIndex = null
      }
      continue
    }

    // Legacy ffmpeg format under "DirectShow audio devices": [dshow @ ...] "Device Name"
    if (legacyAudioSection) {
      const legacyMatch = /\]\s+"([^"]+)"\s*$/.exec(line)
      if (legacyMatch && !/Alternative name/i.test(line)) {
        const friendlyName = legacyMatch[1]!.trim()
        if (friendlyName) {
          devices.push({
            friendlyName,
            alternativeName: null,
            captureSpecifier: friendlyName,
            isAsciiAlternative: false
          })
          awaitingAltForIndex = devices.length - 1
        }
      }
    }
  }

  return devices
}

export async function listDirectShowMicrophones(
  explicitFfmpegPath?: string | null
): Promise<{ ffmpegPath: string | null; devices: MicDeviceInfo[]; error: string | null }> {
  const ffmpegPath = explicitFfmpegPath ?? resolveMediaBinary('ffmpeg')
  if (!ffmpegPath) {
    return { ffmpegPath: null, devices: [], error: '未找到 ffmpeg 可执行文件' }
  }
  if (process.platform !== 'win32') {
    return { ffmpegPath, devices: [], error: null }
  }

  return new Promise((resolve) => {
    try {
      execFile(
        ffmpegPath,
        ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'],
        { timeout: 5_000, windowsHide: true, encoding: 'utf8', maxBuffer: 512 * 1024 },
        (_err, _stdout, stderr) => {
          // ffmpeg intentionally exits non-zero when probing `-i dummy`; parse stderr regardless.
          const text = typeof stderr === 'string' ? stderr : ''
          const devices = parseDirectShowAudioDevices(text)
          resolve({
            ffmpegPath,
            devices,
            error: devices.length === 0 ? '未枚举到 DirectShow 麦克风设备' : null
          })
        }
      )
    } catch (err) {
      resolve({
        ffmpegPath,
        devices: [],
        error: err instanceof Error ? err.message : String(err)
      })
    }
  })
}

export function pickPreferredMicrophone(
  devices: readonly MicDeviceInfo[],
  overrideSetting?: string | null
): MicDeviceInfo | null {
  const override = overrideSetting?.trim() ?? ''
  if (override) {
    const matched = devices.find(
      (d) =>
        d.alternativeName === override ||
        d.friendlyName === override ||
        d.captureSpecifier === override
    )
    if (matched) {
      return matched
    }
    const ascii = isPureAscii(override)
    return {
      friendlyName: override,
      alternativeName: ascii ? override : null,
      captureSpecifier: override,
      isAsciiAlternative: ascii
    }
  }
  return devices.find((d) => d.isAsciiAlternative) ?? devices[0] ?? null
}

export type FinalizedAudioCapture =
  | {
      ok: true
      format: 'm4a' | 'wav'
      fileName: string
      buffer: Buffer
      durationMs: number
      tempCleaned: true
    }
  | {
      ok: false
      error: string
      detailStderr?: string | null
      waitedMs?: number
      firstFrameReceived?: boolean
    }

export type MicRecorderDriver = {
  isMonitoring(): boolean
  isCapturing(): boolean
  hasFirstFrame(): boolean
  getFirstFrameLatencyMs(): number | null
  getLastStderr(): string | null
  startMonitoring(
    device: MicDeviceInfo,
    callbacks: {
      onFrame: (features: PcmFrameFeatures, captureDurationMs: number) => void
      onError: (message: string) => void
    }
  ): Promise<void>
  beginCapture(includePreRoll?: boolean): void
  discardCapture(): void
  finishCapture(options?: { trimTrailingSilenceMs?: number }): Promise<FinalizedAudioCapture>
  stopMonitoring(): void
  testMicrophone(device: MicDeviceInfo, durationMs?: number): Promise<MicTestResult>
  dispose(): void
}

function forceKillChild(child: ChildProcess | null): void {
  if (!child || child.killed) {
    return
  }
  try {
    child.kill('SIGKILL')
  } catch {
    try {
      child.kill()
    } catch {
      // ignore
    }
  }
}

export class DesktopMicRecorder implements MicRecorderDriver {
  private ffmpegPath: string | null
  private readonly log: (message: string) => void
  private captureChild: ChildProcess | null = null
  private encodeChild: ChildProcess | null = null
  private readonly analyzer = new Pcm16FrameAnalyzer(CAPTURE_SAMPLE_RATE)
  private readonly preRoll = new PcmPreRollRingBuffer(PRE_ROLL_BYTES)
  private remainder: Buffer = Buffer.alloc(0)
  private capturing = false
  private capturedChunks: Buffer[] = []
  private capturedBytes = 0
  private stoppingIntentionally = false
  private monitoringStartedAt = 0
  private firstFrameReceived = false
  private firstFrameLatencyMs: number | null = null
  private lastStderr: string | null = null

  constructor(options: { ffmpegPath?: string | null; log?: (message: string) => void } = {}) {
    this.ffmpegPath = options.ffmpegPath ?? null
    this.log = options.log ?? (() => {})
  }

  setFfmpegPath(resolved: string | null): void {
    this.ffmpegPath = resolved
  }

  getFfmpegPath(): string | null {
    return this.ffmpegPath
  }

  isMonitoring(): boolean {
    return this.captureChild !== null && !this.captureChild.killed
  }

  isCapturing(): boolean {
    return this.capturing
  }

  hasFirstFrame(): boolean {
    return this.firstFrameReceived
  }

  getFirstFrameLatencyMs(): number | null {
    return this.firstFrameLatencyMs
  }

  getLastStderr(): string | null {
    return this.lastStderr
  }

  async startMonitoring(
    device: MicDeviceInfo,
    callbacks: {
      onFrame: (features: PcmFrameFeatures, captureDurationMs: number) => void
      onError: (message: string) => void
    }
  ): Promise<void> {
    this.stopMonitoring()
    const exe = this.ffmpegPath ?? resolveMediaBinary('ffmpeg')
    if (!exe) {
      throw new Error('未找到 ffmpeg，无法开启麦克风采集')
    }
    this.ffmpegPath = exe
    this.analyzer.reset()
    this.preRoll.clear()
    this.remainder = Buffer.alloc(0)
    this.capturing = false
    this.capturedChunks = []
    this.capturedBytes = 0
    this.stoppingIntentionally = false
    this.monitoringStartedAt = Date.now()
    this.firstFrameReceived = false
    this.firstFrameLatencyMs = null
    this.lastStderr = null

    const inputSpec =
      process.platform === 'win32'
        ? ['-f', 'dshow', '-audio_buffer_size', '20', '-i', `audio=${device.captureSpecifier}`]
        : process.platform === 'darwin'
          ? ['-f', 'avfoundation', '-i', `:${device.captureSpecifier}`]
          : ['-f', 'pulse', '-i', device.captureSpecifier || 'default']

    // Low-latency probe/buffer flags reduce Windows DirectShow first-frame cold-start latency.
    const args = [
      '-hide_banner',
      '-loglevel',
      'warning',
      '-fflags',
      'nobuffer',
      '-flags',
      'low_delay',
      '-probesize',
      '32',
      '-analyzeduration',
      '0',
      ...inputSpec,
      '-ac',
      String(CAPTURE_CHANNELS),
      '-ar',
      String(CAPTURE_SAMPLE_RATE),
      '-flush_packets',
      '1',
      '-f',
      's16le',
      'pipe:1'
    ]

    const child = spawn(exe, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    })
    this.captureChild = child

    let stderrBuf = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      if (stderrBuf.length < 2048) {
        stderrBuf += text
      }
      const meaningful = stderrBuf
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !/Guessed Channel Layout/i.test(line))
        .join(' | ')
      if (meaningful) {
        this.lastStderr = meaningful.slice(0, 500)
        this.log(`ffmpeg dshow stderr: ${this.lastStderr}`)
      }
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      if (this.captureChild !== child) {
        return
      }
      const combined = this.remainder.length > 0 ? Buffer.concat([this.remainder, chunk]) : chunk
      let offset = 0
      while (offset + CAPTURE_FRAME_BYTES <= combined.length) {
        const frame = combined.subarray(offset, offset + CAPTURE_FRAME_BYTES)
        offset += CAPTURE_FRAME_BYTES
        if (!this.firstFrameReceived) {
          this.firstFrameReceived = true
          this.firstFrameLatencyMs = Math.max(0, Date.now() - this.monitoringStartedAt)
        }
        this.preRoll.push(frame)
        if (this.capturing && this.capturedBytes < MAX_CAPTURE_BYTES) {
          this.capturedChunks.push(Buffer.from(frame))
          this.capturedBytes += frame.length
        }
        const features = this.analyzer.analyze(frame)
        const captureDurationMs = this.capturing
          ? Math.round((this.capturedBytes / CAPTURE_BYTES_PER_SECOND) * 1000)
          : 0
        try {
          callbacks.onFrame(features, captureDurationMs)
        } catch {
          // isolate frame callback failures
        }
      }
      this.remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0)
    })

    child.once('error', (err) => {
      if (this.captureChild === child) {
        this.captureChild = null
      }
      this.lastStderr = err.message
      if (!this.stoppingIntentionally) {
        callbacks.onError(`ffmpeg 麦克风采集启动失败: ${err.message}`)
      }
    })

    child.once('close', (code) => {
      if (this.captureChild === child) {
        this.captureChild = null
      }
      if (!this.stoppingIntentionally && code !== 0) {
        const detail = this.lastStderr || stderrBuf.trim() || `exit code ${code ?? 'null'}`
        this.lastStderr = detail
        callbacks.onError(`麦克风采集意外中断: ${detail}`)
      }
    })
  }

  beginCapture(includePreRoll = true): void {
    this.capturedChunks = []
    this.capturedBytes = 0
    if (includePreRoll) {
      const pre = this.preRoll.snapshot()
      if (pre.length > 0) {
        this.capturedChunks.push(pre)
        this.capturedBytes += pre.length
      }
    }
    this.capturing = true
  }

  discardCapture(): void {
    this.capturing = false
    this.capturedChunks = []
    this.capturedBytes = 0
  }

  async finishCapture(options?: { trimTrailingSilenceMs?: number }): Promise<FinalizedAudioCapture> {
    this.capturing = false
    const chunks = this.capturedChunks
    const totalBytes = this.capturedBytes
    this.capturedChunks = []
    this.capturedBytes = 0

    if (totalBytes <= 0 || chunks.length === 0) {
      const waitedMs =
        this.monitoringStartedAt > 0 ? Math.max(0, Date.now() - this.monitoringStartedAt) : 0
      return {
        ok: false,
        error: 'empty_capture',
        detailStderr: this.lastStderr,
        waitedMs,
        firstFrameReceived: this.firstFrameReceived
      }
    }

    let pcm = Buffer.concat(chunks, totalBytes)
    const trimMs = Math.max(0, Math.round(options?.trimTrailingSilenceMs ?? 0))
    if (trimMs > 0) {
      const trimBytes = Math.floor((trimMs / 1000) * CAPTURE_BYTES_PER_SECOND) & ~1
      const minKeepBytes = Math.floor((MIN_CAPTURE_MS / 1000) * CAPTURE_BYTES_PER_SECOND) & ~1
      if (pcm.length - trimBytes >= minKeepBytes) {
        pcm = pcm.subarray(0, pcm.length - trimBytes)
      }
    }

    const durationMs = Math.round((pcm.length / CAPTURE_BYTES_PER_SECOND) * 1000)
    if (durationMs < MIN_CAPTURE_MS) {
      return { ok: false, error: 'too_short' }
    }

    const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    const exe = this.ffmpegPath ?? resolveMediaBinary('ffmpeg')
    if (exe) {
      try {
        const m4aBuffer = await this.encodePcmToM4a(exe, pcm)
        if (m4aBuffer.length > 128) {
          return {
            ok: true,
            format: 'm4a',
            fileName: `orca-voice-${stamp}.m4a`,
            buffer: m4aBuffer,
            durationMs,
            tempCleaned: true
          }
        }
      } catch (err) {
        this.log(
          `m4a encode failed, falling back to wav: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }

    const wavBuffer = encodePcm16ToWav(pcm, CAPTURE_SAMPLE_RATE, CAPTURE_CHANNELS)
    return {
      ok: true,
      format: 'wav',
      fileName: `orca-voice-${stamp}.wav`,
      buffer: wavBuffer,
      durationMs,
      tempCleaned: true
    }
  }

  private async encodePcmToM4a(ffmpegExe: string, pcm: Buffer): Promise<Buffer> {
    const tmpPath = path.join(os.tmpdir(), `orca-voice-enc-${crypto.randomUUID()}.m4a`)
    try {
      await new Promise<void>((resolve, reject) => {
        const args = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-f',
          's16le',
          '-ar',
          String(CAPTURE_SAMPLE_RATE),
          '-ac',
          String(CAPTURE_CHANNELS),
          '-i',
          'pipe:0',
          '-c:a',
          'aac',
          '-b:a',
          '48k',
          '-movflags',
          '+faststart',
          tmpPath
        ]
        const child = spawn(ffmpegExe, args, {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true
        })
        this.encodeChild = child

        let settled = false
        let stderr = ''
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderr.length < 1024) {
            stderr += chunk.toString('utf8')
          }
        })
        const finish = (err: Error | null) => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          if (this.encodeChild === child) {
            this.encodeChild = null
          }
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        }
        const timer = setTimeout(() => {
          forceKillChild(child)
          finish(new Error('ffmpeg m4a encode timeout'))
        }, 10_000)
        timer.unref?.()

        child.once('error', (err) => finish(err))
        child.once('close', (code) => {
          if (code === 0) {
            finish(null)
          } else {
            finish(new Error(`ffmpeg m4a encode failed (${code ?? 'null'}): ${stderr.trim()}`))
          }
        })
        child.stdin?.on('error', () => {
          // ignore broken pipe; close handler reports status
        })
        child.stdin?.end(pcm)
      })
      return await fsp.readFile(tmpPath)
    } finally {
      await fsp.unlink(tmpPath).catch(() => undefined)
    }
  }

  async testMicrophone(device: MicDeviceInfo, durationMs = 1_800): Promise<MicTestResult> {
    const exe = this.ffmpegPath ?? resolveMediaBinary('ffmpeg')
    if (!exe) {
      return {
        ok: false,
        deviceName: device.friendlyName,
        captureSpecifier: device.captureSpecifier,
        durationMs: 0,
        frames: 0,
        peakDb: -60,
        avgRmsDb: -60,
        avgVoiceBandDb: -60,
        allZero: true,
        error: '未找到 ffmpeg 可执行文件'
      }
    }

    const clampedMs = Math.min(5_000, Math.max(500, Math.round(durationMs)))
    const analyzer = new Pcm16FrameAnalyzer(CAPTURE_SAMPLE_RATE)
    const inputSpec =
      process.platform === 'win32'
        ? ['-f', 'dshow', '-audio_buffer_size', '40', '-i', `audio=${device.captureSpecifier}`]
        : process.platform === 'darwin'
          ? ['-f', 'avfoundation', '-i', `:${device.captureSpecifier}`]
          : ['-f', 'pulse', '-i', device.captureSpecifier || 'default']

    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      ...inputSpec,
      '-t',
      (clampedMs / 1000).toFixed(2),
      '-ac',
      String(CAPTURE_CHANNELS),
      '-ar',
      String(CAPTURE_SAMPLE_RATE),
      '-f',
      's16le',
      'pipe:1'
    ]

    return new Promise<MicTestResult>((resolve) => {
      const started = Date.now()
      let child: ChildProcess | null = null
      let remainder: Buffer = Buffer.alloc(0)
      let frames = 0
      let peakDb = -60
      let sumRmsDb = 0
      let sumVoiceDb = 0
      let allZero = true
      let stderr = ''
      let settled = false

      const finish = (error: string | null) => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        forceKillChild(child)
        const elapsed = Date.now() - started
        resolve({
          ok: !error && frames > 0,
          deviceName: device.friendlyName,
          captureSpecifier: device.captureSpecifier,
          durationMs: elapsed,
          frames,
          peakDb: Math.round(peakDb * 10) / 10,
          avgRmsDb: frames > 0 ? Math.round((sumRmsDb / frames) * 10) / 10 : -60,
          avgVoiceBandDb: frames > 0 ? Math.round((sumVoiceDb / frames) * 10) / 10 : -60,
          allZero,
          error: error ?? (frames === 0 ? '未收到麦克风音频帧' : null)
        })
      }

      const timer = setTimeout(() => finish('麦克风测试超时'), clampedMs + 4_000)
      timer.unref?.()

      try {
        child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      } catch (err) {
        finish(err instanceof Error ? err.message : String(err))
        return
      }

      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 1024) {
          stderr += chunk.toString('utf8')
        }
      })

      child.stdout?.on('data', (chunk: Buffer) => {
        const combined = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk
        let offset = 0
        while (offset + CAPTURE_FRAME_BYTES <= combined.length) {
          const frame = combined.subarray(offset, offset + CAPTURE_FRAME_BYTES)
          offset += CAPTURE_FRAME_BYTES
          const f = analyzer.analyze(frame)
          frames += 1
          if (f.rmsDb > peakDb) {
            peakDb = f.rmsDb
          }
          sumRmsDb += f.rmsDb
          sumVoiceDb += f.voiceBandDb
          if (!f.allZero) {
            allZero = false
          }
        }
        remainder = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0)
      })

      child.once('error', (err) => finish(err.message))
      child.once('close', (code) => {
        if (code === 0 || frames > 0) {
          finish(null)
        } else {
          finish(stderr.trim() || `ffmpeg exited with code ${code ?? 'null'}`)
        }
      })
    })
  }

  stopMonitoring(): void {
    this.stoppingIntentionally = true
    this.capturing = false
    this.firstFrameReceived = false
    this.capturedChunks = []
    this.capturedBytes = 0
    this.remainder = Buffer.alloc(0)
    this.preRoll.clear()
    forceKillChild(this.captureChild)
    this.captureChild = null
  }

  dispose(): void {
    this.stopMonitoring()
    forceKillChild(this.encodeChild)
    this.encodeChild = null
  }
}
