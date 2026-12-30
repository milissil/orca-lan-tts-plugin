/**
 * Desktop MP3 speaker queue with (sessionId, itemId, sentenceIndex) deduplication.
 * Primary backend: pipes Edge-TTS MP3 buffer directly to `ffplay -nodisp -autoexit -loglevel quiet -af atempo=... -i pipe:0`
 * with `windowsHide: true` (zero temp files).
 * Fallback backend on Windows: hidden STA PowerShell PresentationCore.MediaPlayer (deletes temp MP3 in finally).
 */
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  synthesizeEdgeMp3,
  type EdgeTtsSynthesisInput,
  type EdgeTtsSynthesisOutput
} from './edge-tts-client'
import { DEFAULT_EDGE_VOICE, isValidMp3Buffer } from './edge-tts-protocol'
import { isSilentAssistantPlaceholder, StreamingSentenceSplitter } from './speech-text-cleaner'

const MAX_DEDUPE_KEYS = 500
const PLAYBACK_TIMEOUT_MS = 45_000

export function resolveMediaBinary(name: 'ffmpeg' | 'ffplay'): string | null {
  const exeName = process.platform === 'win32' ? `${name}.exe` : name
  const pathEnv = process.env.PATH ?? process.env.Path ?? ''
  for (const rawDir of pathEnv.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, '')
    if (!dir) {
      continue
    }
    const candidate = path.join(dir, exeName)
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate
      }
    } catch {
      // ignore inaccessible PATH entries
    }
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA ?? ''
    const staticCandidates = [
      localAppData ? path.join(localAppData, 'Microsoft', 'WinGet', 'Links', exeName) : '',
      path.join('C:', 'ProgramData', 'chocolatey', 'bin', exeName),
      path.join('C:', 'ffmpeg', 'bin', exeName)
    ].filter(Boolean)
    for (const candidate of staticCandidates) {
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return candidate
        }
      } catch {
        // ignore
      }
    }
    if (localAppData) {
      const ffmpegRoot = path.join(localAppData, 'ffmpeg')
      try {
        for (const entry of fs.readdirSync(ffmpegRoot)) {
          const candidate = path.join(ffmpegRoot, entry, 'bin', exeName)
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate
          }
        }
      } catch {
        // ignore missing directory
      }
    }
  }

  return null
}

export function clampSpeechRate(rate: unknown): number {
  const num = Number(rate)
  if (!Number.isFinite(num)) {
    return 1
  }
  return Math.round(Math.min(2, Math.max(0.5, num)) * 100) / 100
}

export type PlayMp3Result = {
  backend: 'ffplay' | 'powershell'
}

export type DesktopPlaybackItem = {
  dedupeKey: string | null
  text: string
  voice: string
  rate: number
  proxyUrl: string
  prefetch?: Promise<EdgeTtsSynthesisOutput>
  abortController?: AbortController
}

export type PlaybackTransition = 'started' | 'ended' | 'queue_updated'

export type DesktopAudioPlayerOptions = {
  ffplayPath?: string | null
  synthesize?: (input: EdgeTtsSynthesisInput) => Promise<EdgeTtsSynthesisOutput>
  playMp3Buffer?: (
    mp3: Buffer,
    rate: number,
    signal: AbortSignal
  ) => Promise<PlayMp3Result>
  log?: (message: string) => void
  onStateChange?: (state: {
    playing: boolean
    transition: PlaybackTransition
    queueLength: number
    backend: 'ffplay' | 'powershell' | null
    reason: string
  }) => void
  onError?: (message: string) => void
}

function forceKillProcess(child: ChildProcess | null): void {
  if (!child || child.killed) {
    return
  }
  try {
    child.kill('SIGKILL')
  } catch {
    try {
      child.kill()
    } catch {
      // ignore already-exited child
    }
  }
}

export class DesktopAudioPlayer {
  private ffplayPath: string | null
  private readonly synthesizeFn: (input: EdgeTtsSynthesisInput) => Promise<EdgeTtsSynthesisOutput>
  private readonly customPlayMp3Buffer?: (
    mp3: Buffer,
    rate: number,
    signal: AbortSignal
  ) => Promise<PlayMp3Result>
  private readonly log: (message: string) => void
  private readonly onStateChange?: DesktopAudioPlayerOptions['onStateChange']
  private readonly onError?: DesktopAudioPlayerOptions['onError']

  private readonly queue: DesktopPlaybackItem[] = []
  private readonly seenKeys = new Set<string>()
  private generation = 0
  private activeDrainGen: number | null = null
  private playing = false
  private activeBackend: 'ffplay' | 'powershell' | null = null
  private activeChild: ChildProcess | null = null
  private activePlayAbort: AbortController | null = null
  private lastReplyText: string | null = null
  private lastSpokenPreview: string | null = null

  constructor(options: DesktopAudioPlayerOptions = {}) {
    this.ffplayPath = options.ffplayPath !== undefined ? options.ffplayPath : null
    this.synthesizeFn = options.synthesize ?? synthesizeEdgeMp3
    this.customPlayMp3Buffer = options.playMp3Buffer
    this.log = options.log ?? (() => {})
    this.onStateChange = options.onStateChange
    this.onError = options.onError
  }

  setFfplayPath(resolved: string | null): void {
    this.ffplayPath = resolved
  }

  getFfplayPath(): string | null {
    return this.ffplayPath
  }

  isPlaying(): boolean {
    return this.playing
  }

  getQueueLength(): number {
    return this.queue.length
  }

  getActiveBackend(): 'ffplay' | 'powershell' | null {
    return this.activeBackend
  }

  getLastReplyText(): string | null {
    return this.lastReplyText
  }

  getLastSpokenPreview(): string | null {
    return this.lastSpokenPreview
  }

  rememberReplyText(rawText: string): void {
    const trimmed = rawText.trim()
    if (trimmed && !isSilentAssistantPlaceholder(trimmed)) {
      this.lastReplyText = trimmed
    }
  }

  private markDedupeKey(key: string): boolean {
    if (this.seenKeys.has(key)) {
      return false
    }
    this.seenKeys.add(key)
    while (this.seenKeys.size > MAX_DEDUPE_KEYS) {
      const oldest = this.seenKeys.values().next().value
      if (oldest === undefined) {
        break
      }
      this.seenKeys.delete(oldest)
    }
    return true
  }

  enqueueSentence(params: {
    sessionId: string
    itemId: string
    sentenceIndex: number
    text: string
    voice?: string
    rate?: number
    proxyUrl?: string
  }): boolean {
    const cleaned = params.text.trim()
    if (!cleaned) {
      return false
    }
    const dedupeKey = `${params.sessionId}::${params.itemId}::${params.sentenceIndex}`
    if (!this.markDedupeKey(dedupeKey)) {
      return false
    }
    this.pushItem({
      dedupeKey,
      text: cleaned,
      voice: params.voice?.trim() || DEFAULT_EDGE_VOICE,
      rate: clampSpeechRate(params.rate),
      proxyUrl: params.proxyUrl?.trim() ?? ''
    })
    return true
  }

  enqueueDirect(params: {
    text: string
    voice?: string
    rate?: number
    proxyUrl?: string
  }): boolean {
    const cleaned = params.text.trim()
    if (!cleaned) {
      return false
    }
    this.pushItem({
      dedupeKey: null,
      text: cleaned,
      voice: params.voice?.trim() || DEFAULT_EDGE_VOICE,
      rate: clampSpeechRate(params.rate),
      proxyUrl: params.proxyUrl?.trim() ?? ''
    })
    return true
  }

  replayLast(params: { voice?: string; rate?: number; proxyUrl?: string }): boolean {
    if (!this.lastReplyText) {
      return false
    }
    this.stopAll('replay')
    const splitter = new StreamingSentenceSplitter()
    const sentences = splitter.flush(this.lastReplyText)
    if (sentences.length === 0) {
      return false
    }
    for (const sentence of sentences) {
      this.enqueueDirect({
        text: sentence,
        voice: params.voice,
        rate: params.rate,
        proxyUrl: params.proxyUrl
      })
    }
    return true
  }

  async playPreSynthesizedMp3(
    mp3: Buffer,
    rate = 1,
    signal?: AbortSignal
  ): Promise<PlayMp3Result> {
    this.stopAll('direct_sample')
    const myGen = this.generation
    const controller = new AbortController()
    this.activePlayAbort = controller
    const onExtAbort = () => controller.abort()
    signal?.addEventListener('abort', onExtAbort, { once: true })

    this.playing = true
    this.emitState('started', 'sample_start')
    try {
      const res = await this.playBufferInternal(mp3, clampSpeechRate(rate), controller.signal)
      return res
    } finally {
      signal?.removeEventListener('abort', onExtAbort)
      if (this.activePlayAbort === controller) {
        this.activePlayAbort = null
      }
      if (this.generation === myGen) {
        this.playing = false
        this.activeBackend = null
        this.emitState('ended', 'sample_end')
      }
    }
  }

  private pushItem(item: DesktopPlaybackItem): void {
    this.queue.push(item)
    this.kickPrefetch()
    this.emitState('queue_updated', 'enqueued')
    if (this.activeDrainGen !== this.generation) {
      void this.drainQueue(this.generation)
    }
  }

  private kickPrefetch(): void {
    // Prefetch at most the first 2 queued items so latency stays low without flooding Edge-TTS.
    const limit = Math.min(2, this.queue.length)
    for (let i = 0; i < limit; i++) {
      const item = this.queue[i]!
      if (!item.prefetch) {
        const controller = new AbortController()
        item.abortController = controller
        // Synthesize at rate=1; tempo is applied once by ffplay `-af atempo=<rate>` or MediaPlayer SpeedRatio.
        const p = this.synthesizeFn({
          text: item.text,
          voice: item.voice,
          rate: 1,
          pitch: '+0Hz',
          proxyUrl: item.proxyUrl,
          onLog: (m) => this.log(m),
          signal: controller.signal
        })
        // Attach a no-op rejection handler so aborts never trigger unhandledRejection.
        p.catch(() => undefined)
        item.prefetch = p
      }
    }
  }

  private emitState(transition: PlaybackTransition, reason: string): void {
    try {
      this.onStateChange?.({
        playing: this.playing,
        transition,
        queueLength: this.queue.length,
        backend: this.activeBackend,
        reason
      })
    } catch {
      // ignore state listener errors
    }
  }

  private async drainQueue(myGen: number): Promise<void> {
    if (this.activeDrainGen === myGen) {
      return
    }
    this.activeDrainGen = myGen

    try {
      while (this.generation === myGen && this.queue.length > 0) {
        this.kickPrefetch()
        const item = this.queue.shift()!
        this.lastSpokenPreview = item.text.slice(0, 120)
        if (!this.playing) {
          this.playing = true
          this.emitState('started', 'playback_start')
        }

        let synth: EdgeTtsSynthesisOutput
        try {
          synth = await (item.prefetch ??
            this.synthesizeFn({
              text: item.text,
              voice: item.voice,
              rate: 1,
              pitch: '+0Hz',
              proxyUrl: item.proxyUrl,
              onLog: (m) => this.log(m)
            }))
        } catch (err) {
          if (this.generation !== myGen) {
            break
          }
          const msg = err instanceof Error ? err.message : String(err)
          this.log(`desktop TTS synthesis error: ${msg}`)
          this.onError?.(`桌面播报合成失败: ${msg}`)
          continue
        }

        if (this.generation !== myGen) {
          break
        }
        if (!isValidMp3Buffer(synth.audio)) {
          this.onError?.('桌面播报合成返回无效 MP3 数据')
          continue
        }

        const playAbort = new AbortController()
        this.activePlayAbort = playAbort
        try {
          const res = await this.playBufferInternal(synth.audio, item.rate, playAbort.signal)
          this.activeBackend = res.backend
        } catch (err) {
          if (this.generation !== myGen) {
            break
          }
          const msg = err instanceof Error ? err.message : String(err)
          this.log(`desktop speaker playback error: ${msg}`)
          this.onError?.(`桌面外放失败: ${msg}`)
        } finally {
          if (this.activePlayAbort === playAbort) {
            this.activePlayAbort = null
          }
        }
      }
    } finally {
      if (this.generation === myGen) {
        this.activeDrainGen = null
        if (this.playing) {
          this.playing = false
          this.activeBackend = null
          this.emitState('ended', 'playback_end')
        }
        if (this.queue.length > 0) {
          void this.drainQueue(myGen)
        }
      }
    }
  }

  private async playBufferInternal(
    mp3: Buffer,
    rate: number,
    signal: AbortSignal
  ): Promise<PlayMp3Result> {
    if (signal.aborted) {
      return { backend: this.ffplayPath ? 'ffplay' : 'powershell' }
    }
    if (this.customPlayMp3Buffer) {
      return this.customPlayMp3Buffer(mp3, rate, signal)
    }
    if (this.ffplayPath) {
      try {
        this.activeBackend = 'ffplay'
        await this.playViaFfplay(this.ffplayPath, mp3, rate, signal)
        return { backend: 'ffplay' }
      } catch (err) {
        if (signal.aborted || process.platform !== 'win32') {
          throw err
        }
        this.log(
          `ffplay playback failed, falling back to PowerShell MediaPlayer: ${err instanceof Error ? err.message : String(err)}`
        )
      }
    }
    if (process.platform === 'win32') {
      this.activeBackend = 'powershell'
      await this.playViaPowerShellMediaPlayer(mp3, rate, signal)
      return { backend: 'powershell' }
    }
    throw new Error('ffplay_not_found')
  }

  private playViaFfplay(
    ffplayExe: string,
    mp3: Buffer,
    rate: number,
    signal: AbortSignal
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        resolve()
        return
      }
      const clampedRate = clampSpeechRate(rate)
      const args = [
        '-nodisp',
        '-autoexit',
        '-loglevel',
        'quiet',
        '-af',
        `atempo=${clampedRate}`,
        '-i',
        'pipe:0'
      ]
      const child = spawn(ffplayExe, args, {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true
      })
      this.activeChild = child

      let settled = false
      let stderrText = ''
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrText.length < 1024) {
          stderrText += chunk.toString('utf8')
        }
      })

      const finish = (err: Error | null) => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        if (this.activeChild === child) {
          this.activeChild = null
        }
        if (err) {
          reject(err)
        } else {
          resolve()
        }
      }

      const onAbort = () => {
        forceKillProcess(child)
        finish(null)
      }
      signal.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        forceKillProcess(child)
        finish(new Error(`ffplay playback timeout (${PLAYBACK_TIMEOUT_MS}ms)`))
      }, PLAYBACK_TIMEOUT_MS)
      timer.unref?.()

      child.once('error', (err) => finish(err))
      child.once('close', (code) => {
        if (signal.aborted || code === 0) {
          finish(null)
        } else {
          finish(new Error(`ffplay exited with code ${code ?? 'null'} ${stderrText.trim()}`.trim()))
        }
      })

      child.stdin?.on('error', () => {
        // EPIPE can fire when ffplay closes early on abort; close event handles outcome.
      })
      try {
        child.stdin?.end(mp3)
      } catch {
        // ignore write failure if already closing
      }
    })
  }

  private async playViaPowerShellMediaPlayer(
    mp3: Buffer,
    rate: number,
    signal: AbortSignal
  ): Promise<void> {
    if (signal.aborted) {
      return
    }
    const tmpPath = path.join(os.tmpdir(), `orca-tts-play-${crypto.randomUUID()}.mp3`)
    await fsp.writeFile(tmpPath, mp3)
    const speedRatio = clampSpeechRate(rate)
    const escapedPath = tmpPath.replaceAll("'", "''")
    const script = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName PresentationCore',
      '$player = New-Object System.Windows.Media.MediaPlayer',
      `$player.Open([System.Uri]::new('${escapedPath}'))`,
      `$player.SpeedRatio = ${speedRatio}`,
      '$deadline = [DateTime]::UtcNow.AddSeconds(40)',
      'while (-not $player.NaturalDuration.HasTimeSpan -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 30 }',
      '$durMs = if ($player.NaturalDuration.HasTimeSpan) { [int]$player.NaturalDuration.TimeSpan.TotalMilliseconds } else { 3000 }',
      `$waitMs = [int][Math]::Ceiling($durMs / ${speedRatio}) + 250`,
      '$player.Play()',
      'Start-Sleep -Milliseconds $waitMs',
      '$player.Stop()',
      '$player.Close()'
    ].join('; ')

    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          resolve()
          return
        }
        const child = spawn(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-Command', script],
          { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true }
        )
        this.activeChild = child

        let settled = false
        let stderrText = ''
        child.stderr?.on('data', (chunk: Buffer) => {
          if (stderrText.length < 1024) {
            stderrText += chunk.toString('utf8')
          }
        })

        const finish = (err: Error | null) => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          if (this.activeChild === child) {
            this.activeChild = null
          }
          if (err) {
            reject(err)
          } else {
            resolve()
          }
        }

        const onAbort = () => {
          forceKillProcess(child)
          finish(null)
        }
        signal.addEventListener('abort', onAbort, { once: true })

        const timer = setTimeout(() => {
          forceKillProcess(child)
          finish(new Error('PowerShell MediaPlayer timeout'))
        }, PLAYBACK_TIMEOUT_MS)
        timer.unref?.()

        child.once('error', (err) => finish(err))
        child.once('close', (code) => {
          if (signal.aborted || code === 0) {
            finish(null)
          } else {
            finish(
              new Error(
                `PowerShell MediaPlayer exited with code ${code ?? 'null'} ${stderrText.trim()}`.trim()
              )
            )
          }
        })
      })
    } finally {
      await fsp.unlink(tmpPath).catch(() => undefined)
    }
  }

  stopAll(reason = 'stopped'): void {
    this.generation += 1
    this.activeDrainGen = null
    for (const item of this.queue) {
      try {
        item.abortController?.abort()
      } catch {
        // ignore
      }
    }
    this.queue.length = 0
    try {
      this.activePlayAbort?.abort()
    } catch {
      // ignore
    }
    this.activePlayAbort = null
    forceKillProcess(this.activeChild)
    this.activeChild = null
    const wasPlaying = this.playing
    this.playing = false
    this.activeBackend = null
    // Only signal 'ended' for real playback stops; replay/direct_sample immediately restart playback.
    if (wasPlaying && reason !== 'replay' && reason !== 'direct_sample' && reason !== 'disposed') {
      this.emitState('ended', reason)
    }
  }

  dispose(): void {
    this.stopAll('disposed')
  }
}
