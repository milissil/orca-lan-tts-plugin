/**
 * LAN HTTP bridge server exposing /health and /tts over Node's built-in http module.
 * Preserves 100% backwards compatibility for mobile clients while exposing v0.2.0 playbackRoute
 * metadata and notifying the desktop voice orchestrator for cross-device echo guard.
 */
import http from 'node:http'
import os from 'node:os'
import { URL } from 'node:url'
import {
  synthesizeEdgeMp3,
  type EdgeTtsSynthesisInput,
  type EdgeTtsSynthesisOutput
} from './edge-tts-client'
import { DEFAULT_EDGE_VOICE, isValidMp3Buffer } from './edge-tts-protocol'
import type { BridgeState, BridgeStatusSnapshot, PlaybackRoute, TestSynthesisResult } from './protocol'

export const DEFAULT_BRIDGE_PORT = 1235
export const DEFAULT_BRIDGE_HOST = '0.0.0.0'
const MAX_TEXT_CHARS = 4000
const MAX_BODY_BYTES = 32 * 1024
const STOP_TIMEOUT_MS = 1_200

export type BridgeConfig = {
  port: number
  defaultVoice: string
  proxyUrl: string
}

export type LanTtsBridgeOptions = {
  host?: string
  config?: Partial<BridgeConfig>
  synthesize?: (input: EdgeTtsSynthesisInput) => Promise<EdgeTtsSynthesisOutput>
  log?: (message: string) => void
  onStateChange?: (snapshot: BridgeStatusSnapshot) => void
  getHealthExtras?: () => Record<string, unknown>
  getPlaybackRoute?: () => PlaybackRoute
  onPhoneTtsServed?: (info: { bytes: number; voice: string; textLength: number }) => void
}

type HttpError = Error & { statusCode?: number }

export function listLanIpv4Addresses(): string[] {
  const out: string[] = []
  try {
    for (const entries of Object.values(os.networkInterfaces())) {
      if (!entries) {
        continue
      }
      for (const entry of entries) {
        if (
          entry.family === 'IPv4' &&
          !entry.internal &&
          !entry.address.startsWith('198.18.') &&
          !entry.address.startsWith('169.254.')
        ) {
          out.push(entry.address)
        }
      }
    }
  } catch {
    // ignore network interface read errors
  }
  out.sort((a, b) => lanPriority(a) - lanPriority(b))
  return out
}

function lanPriority(ip: string): number {
  if (ip.startsWith('192.168.')) {
    return 0
  }
  if (ip.startsWith('10.')) {
    return 1
  }
  return 2
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const fail = (err: HttpError) => {
      if (done) {
        return
      }
      done = true
      reject(err)
    }
    req.on('data', (chunk: Buffer) => {
      if (done) {
        return
      }
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        fail(Object.assign(new Error('body_too_large'), { statusCode: 413 }))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (done) {
        return
      }
      done = true
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        const parsed: unknown = raw ? JSON.parse(raw) : {}
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('invalid_json'), { statusCode: 400 }))
          return
        }
        resolve(parsed as Record<string, unknown>)
      } catch {
        reject(Object.assign(new Error('invalid_json'), { statusCode: 400 }))
      }
    })
    req.on('error', (err) => fail(err))
  })
}

function normalizePort(value: unknown, fallback = DEFAULT_BRIDGE_PORT): number {
  const num = Number(value)
  if (Number.isInteger(num) && num >= 0 && num <= 65535) {
    return num
  }
  return fallback
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function errorCode(err: unknown): string | null {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : null
}

export class LanTtsBridgeServer {
  private readonly host: string
  private readonly synthesizeFn: (input: EdgeTtsSynthesisInput) => Promise<EdgeTtsSynthesisOutput>
  private readonly log: (message: string) => void
  private readonly onStateChange?: (snapshot: BridgeStatusSnapshot) => void
  private readonly getHealthExtras?: () => Record<string, unknown>
  private readonly getPlaybackRoute?: () => PlaybackRoute
  private readonly onPhoneTtsServed?: (info: {
    bytes: number
    voice: string
    textLength: number
  }) => void

  private config: BridgeConfig
  private server: http.Server | null = null
  private boundPort: number
  private state: BridgeState = 'stopped'
  private totalRequests = 0
  private successCount = 0
  private errorCount = 0
  private lastError: string | null = null
  private lastRoute: string | null = null
  private lastLatencyMs: number | null = null
  private lastSuccessAt: number | null = null
  private lifecycleChain: Promise<unknown> = Promise.resolve()

  constructor(options: LanTtsBridgeOptions = {}) {
    this.host = options.host ?? DEFAULT_BRIDGE_HOST
    this.synthesizeFn = options.synthesize ?? synthesizeEdgeMp3
    this.log = options.log ?? (() => {})
    this.onStateChange = options.onStateChange
    this.getHealthExtras = options.getHealthExtras
    this.getPlaybackRoute = options.getPlaybackRoute
    this.onPhoneTtsServed = options.onPhoneTtsServed
    this.config = {
      port: normalizePort(options.config?.port, DEFAULT_BRIDGE_PORT),
      defaultVoice: options.config?.defaultVoice?.trim() || DEFAULT_EDGE_VOICE,
      proxyUrl: options.config?.proxyUrl?.trim() ?? ''
    }
    this.boundPort = this.config.port
  }

  snapshot(): BridgeStatusSnapshot {
    const activePort = this.state === 'running' ? this.boundPort : this.config.port
    const ips = listLanIpv4Addresses()
    const lanUrls =
      ips.length > 0
        ? ips.map((ip) => `http://${ip}:${activePort}/tts`)
        : [`http://127.0.0.1:${activePort}/tts`]
    return {
      state: this.state,
      port: activePort,
      defaultVoice: this.config.defaultVoice,
      proxyUrl: this.config.proxyUrl,
      lanUrls,
      totalRequests: this.totalRequests,
      successCount: this.successCount,
      errorCount: this.errorCount,
      lastError: this.lastError,
      lastRoute: this.lastRoute,
      lastLatencyMs: this.lastLatencyMs,
      lastSuccessAt: this.lastSuccessAt
    }
  }

  private emitState(): void {
    try {
      this.onStateChange?.(this.snapshot())
    } catch {
      // ignore listener errors
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycleChain.then(fn, fn)
    this.lifecycleChain = next.catch(() => undefined)
    return next
  }

  async updateConfig(next: Partial<BridgeConfig>): Promise<BridgeStatusSnapshot> {
    return this.enqueue(async () => {
      const prevPort = this.config.port
      this.config = {
        port: next.port !== undefined ? normalizePort(next.port, this.config.port) : this.config.port,
        defaultVoice:
          next.defaultVoice !== undefined
            ? next.defaultVoice.trim() || DEFAULT_EDGE_VOICE
            : this.config.defaultVoice,
        proxyUrl: next.proxyUrl !== undefined ? next.proxyUrl.trim() : this.config.proxyUrl
      }
      if (this.config.port !== prevPort && this.state !== 'stopped') {
        await this.stopInternal()
        await this.startInternal()
      } else {
        this.emitState()
      }
      return this.snapshot()
    })
  }

  start(): Promise<BridgeStatusSnapshot> {
    return this.enqueue(async () => {
      await this.startInternal()
      return this.snapshot()
    })
  }

  stop(): Promise<BridgeStatusSnapshot> {
    return this.enqueue(async () => {
      await this.stopInternal()
      return this.snapshot()
    })
  }

  async testSynthesis(input?: {
    text?: string
    voice?: string
    signal?: AbortSignal
    onAudioReady?: (audio: Buffer) => Promise<void>
  }): Promise<TestSynthesisResult> {
    const text = input?.text?.trim() || '你好，局域网语音中转测试正常。'
    const voice = input?.voice?.trim() || this.config.defaultVoice
    const started = Date.now()
    this.totalRequests += 1
    try {
      const { audio, route } = await this.synthesizeFn({
        text,
        voice,
        rate: 1,
        pitch: '+0Hz',
        proxyUrl: this.config.proxyUrl,
        onLog: (m) => this.log(m),
        signal: input?.signal
      })
      const latencyMs = Date.now() - started
      const mp3HeaderHex = audio.subarray(0, 8).toString('hex')
      if (!isValidMp3Buffer(audio)) {
        const error = `invalid_mp3_header(${mp3HeaderHex || 'empty'})`
        this.errorCount += 1
        this.lastError = error
        this.emitState()
        return { ok: false, bytes: audio.length, latencyMs, voice, route, mp3HeaderHex, error }
      }
      this.successCount += 1
      this.lastError = null
      this.lastRoute = route
      this.lastLatencyMs = latencyMs
      this.lastSuccessAt = Date.now()
      this.emitState()

      let playedOnDesktop = false
      if (input?.onAudioReady) {
        await input.onAudioReady(audio)
        playedOnDesktop = true
      }

      this.log(
        `test synthesis OK ${audio.length}B ${latencyMs}ms route=${route} header=${mp3HeaderHex} desktopPlay=${playedOnDesktop}`
      )
      return {
        ok: true,
        bytes: audio.length,
        latencyMs,
        voice,
        route,
        mp3HeaderHex,
        playedOnDesktop,
        error: null
      }
    } catch (err) {
      const latencyMs = Date.now() - started
      const error = errorMessage(err)
      this.errorCount += 1
      this.lastError = error
      this.emitState()
      this.log(`test synthesis ERR (${latencyMs}ms): ${error}`)
      return {
        ok: false,
        bytes: 0,
        latencyMs,
        voice,
        route: null,
        mp3HeaderHex: null,
        playedOnDesktop: false,
        error
      }
    }
  }

  private async startInternal(): Promise<void> {
    if (this.server && this.state === 'running' && this.boundPort === this.config.port) {
      return
    }
    await this.stopInternal()

    const targetPort = this.config.port
    const srv = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err) => {
        const msg = errorMessage(err)
        this.log(`unhandled request error: ${msg}`)
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: msg }))
        }
      })
    })

    srv.on('clientError', (_err, socket) => {
      try {
        if (socket.writable) {
          socket.end('HTTP/1.1 400 Bad Request\r\n\r\n')
        }
      } catch {
        // ignore client socket close error
      }
    })

    const outcome = await new Promise<
      { ok: true; port: number } | { ok: false; code: string | null; message: string }
    >((resolve) => {
      let settled = false
      const onError = (err: Error) => {
        if (settled) {
          return
        }
        settled = true
        srv.off('listening', onListening)
        try {
          srv.close()
        } catch {
          // ignore close after failed listen
        }
        resolve({ ok: false, code: errorCode(err), message: errorMessage(err) })
      }
      const onListening = () => {
        if (settled) {
          return
        }
        settled = true
        srv.off('error', onError)
        const addr = srv.address()
        const actualPort =
          addr && typeof addr === 'object' && typeof addr.port === 'number'
            ? addr.port
            : targetPort
        resolve({ ok: true, port: actualPort })
      }
      srv.once('error', onError)
      srv.once('listening', onListening)
      try {
        srv.listen(targetPort, this.host)
      } catch (err) {
        onError(err instanceof Error ? err : new Error(String(err)))
      }
    })

    if (!outcome.ok) {
      this.server = null
      this.state = outcome.code === 'EADDRINUSE' ? 'conflict' : 'error'
      this.lastError =
        outcome.code === 'EADDRINUSE'
          ? `Port ${targetPort} is already in use (EADDRINUSE)`
          : outcome.message
      this.log(`failed to listen on ${this.host}:${targetPort}: ${this.lastError}`)
      this.emitState()
      return
    }

    srv.on('error', (err) => {
      const msg = errorMessage(err)
      this.state = errorCode(err) === 'EADDRINUSE' ? 'conflict' : 'error'
      this.lastError = msg
      this.log(`server runtime error: ${msg}`)
      this.emitState()
    })

    this.server = srv
    this.boundPort = outcome.port
    this.state = 'running'
    this.lastError = null
    this.log(`listening on http://${this.host}:${outcome.port} (default=${this.config.defaultVoice})`)
    this.emitState()
  }

  private async stopInternal(): Promise<void> {
    const srv = this.server
    this.server = null
    if (!srv) {
      if (this.state !== 'stopped') {
        this.state = 'stopped'
        this.emitState()
      }
      return
    }
    try {
      srv.closeIdleConnections?.()
      srv.closeAllConnections?.()
    } catch {
      // ignore if runtime lacks closeAllConnections
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, STOP_TIMEOUT_MS)
      timer.unref?.()
      try {
        srv.close(() => done())
      } catch {
        done()
      }
    })
    this.state = 'stopped'
    this.log(`stopped listening on port ${this.boundPort}`)
    this.emitState()
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    const routeMode = this.getPlaybackRoute?.() ?? 'both'
    res.setHeader('X-Orca-Playback-Route', routeMode)

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    let reqUrl: URL
    try {
      reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: 'invalid_url' }))
      return
    }

    if (reqUrl.pathname === '/health' && req.method === 'GET') {
      let extras: Record<string, unknown> = {}
      try {
        extras = this.getHealthExtras?.() ?? {}
      } catch {
        extras = {}
      }
      const payload = JSON.stringify({
        ok: true,
        service: 'orca-edge-tts-relay',
        plugin: 'lan-tts-bridge',
        version: '0.2.1',
        port: this.boundPort,
        defaultVoice: this.config.defaultVoice,
        playbackRoute: routeMode,
        ...extras,
        stats: {
          total: this.totalRequests,
          succeeded: this.successCount,
          failed: this.errorCount
        }
      })
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(payload)
      return
    }

    if (reqUrl.pathname === '/tts' && (req.method === 'POST' || req.method === 'GET')) {
      const started = Date.now()
      this.totalRequests += 1
      try {
        let text = ''
        let voice = this.config.defaultVoice
        let rate = 1
        let pitch = '+0Hz'
        if (req.method === 'POST') {
          const body = await readJsonBody(req)
          text = typeof body.text === 'string' ? body.text.trim() : ''
          if (typeof body.voice === 'string' && body.voice.trim()) {
            voice = body.voice.trim()
          }
          if (body.rate !== undefined) {
            rate = Number(body.rate)
          }
          if (typeof body.pitch === 'string' && body.pitch.trim()) {
            pitch = body.pitch.trim()
          }
        } else {
          text = (reqUrl.searchParams.get('text') || '').trim()
          const qVoice = (reqUrl.searchParams.get('voice') || '').trim()
          if (qVoice) {
            voice = qVoice
          }
          if (reqUrl.searchParams.has('rate')) {
            rate = Number(reqUrl.searchParams.get('rate'))
          }
          const qPitch = (reqUrl.searchParams.get('pitch') || '').trim()
          if (qPitch) {
            pitch = qPitch
          }
        }

        if (!text) {
          this.errorCount += 1
          this.emitState()
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'missing_text' }))
          return
        }
        if (text.length > MAX_TEXT_CHARS) {
          text = text.slice(0, MAX_TEXT_CHARS)
        }

        const { audio, route } = await this.synthesizeFn({
          text,
          voice,
          rate,
          pitch,
          proxyUrl: this.config.proxyUrl,
          onLog: (m) => this.log(m)
        })
        const latencyMs = Date.now() - started
        this.successCount += 1
        this.lastError = null
        this.lastRoute = route
        this.lastLatencyMs = latencyMs
        this.lastSuccessAt = Date.now()
        this.emitState()

        try {
          this.onPhoneTtsServed?.({ bytes: audio.length, voice, textLength: text.length })
        } catch {
          // never fail HTTP delivery on local echo-guard notification
        }

        res.writeHead(200, {
          'Content-Type': 'audio/mpeg',
          'Content-Length': String(audio.length),
          'Cache-Control': 'no-store'
        })
        res.end(audio)
        this.log(
          `OK ${audio.length}B ${latencyMs}ms route=${route} voice=${voice} len=${text.length}`
        )
      } catch (err) {
        const httpErr = err as HttpError | undefined
        const status =
          typeof httpErr?.statusCode === 'number' && httpErr.statusCode >= 400
            ? httpErr.statusCode
            : 502
        const message = errorMessage(err)
        this.errorCount += 1
        this.lastError = message
        this.emitState()
        this.log(`ERR ${status}: ${message}`)
        if (!res.headersSent) {
          res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: message }))
        }
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ ok: false, error: 'not_found' }))
  }
}
