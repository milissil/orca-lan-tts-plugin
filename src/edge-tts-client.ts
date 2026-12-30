/**
 * Zero-dependency Node TLS/WebSocket Edge-TTS client with direct-first + proxy fallback.
 * Uses only Node built-ins (crypto, net, tls, url, child_process).
 */
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import tls from 'node:tls'
import { URL } from 'node:url'
import {
  DEFAULT_EDGE_VOICE,
  EDGE_TTS_CHROMIUM_MAJOR,
  EDGE_TTS_OUTPUT_FORMAT,
  EDGE_TTS_SEC_MS_GEC_VERSION,
  EDGE_TTS_WSS_HOST,
  EDGE_TTS_WSS_PATH,
  EDGE_TTS_WSS_PORT,
  escapeSsmlText,
  formatEdgeTimestamp,
  formatProsodyRate,
  generateSecMsGecV2
} from './edge-tts-protocol'

const DIRECT_CONNECT_TIMEOUT_MS = 4_500
const PROXY_CONNECT_TIMEOUT_MS = 6_000
const WS_TIMEOUT_MS = 18_000
const SYSTEM_PROXY_CACHE_TTL_MS = 10_000
const STICKY_FALLBACK_PROXY_TTL_MS = 120_000

export type EdgeTtsError = Error & {
  statusCode?: number
  serverDate?: string | null
}

export type EdgeTtsSynthesisInput = {
  text: string
  voice?: string
  rate?: number
  pitch?: string
  proxyUrl?: string
  env?: Record<string, string | undefined>
  readSystemProxy?: () => Promise<string | null>
  attemptOnce?: (params: EdgeTtsAttemptInput) => Promise<Buffer>
  onLog?: (message: string) => void
  signal?: AbortSignal
  timeoutMs?: number
  connectTimeoutMs?: number
}

export type EdgeTtsAttemptInput = {
  text: string
  voice: string
  rate: number
  pitch: string
  skewSec: number
  proxyUrl: string | null
  signal?: AbortSignal
  timeoutMs?: number
  connectTimeoutMs?: number
}

export type EdgeTtsSynthesisOutput = {
  audio: Buffer
  route: string
}

export function normalizeHttpProxyUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const parsed = new URL(candidate)
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return null
    }
    return parsed.href.replace(/\/+$/, '')
  } catch {
    return null
  }
}

export function formatProxyRouteLabel(proxyUrl: string | null): string {
  if (!proxyUrl) {
    return 'direct'
  }
  try {
    const parsed = new URL(proxyUrl)
    return `proxy:${parsed.host}`
  } catch {
    return 'proxy'
  }
}

/** Parses Windows WinINET `ProxyServer` value (`host:port` or `http=...;https=...`). */
export function parseWindowsProxyServer(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  if (!trimmed.includes('=')) {
    return normalizeHttpProxyUrl(trimmed)
  }
  const pairs = new Map<string, string>()
  for (const part of trimmed.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) {
      continue
    }
    const scheme = part.slice(0, eq).trim().toLowerCase()
    const target = part.slice(eq + 1).trim()
    if (scheme && target) {
      pairs.set(scheme, target)
    }
  }
  return (
    normalizeHttpProxyUrl(pairs.get('https')) ??
    normalizeHttpProxyUrl(pairs.get('http')) ??
    null
  )
}

let cachedSystemProxy: { at: number; value: string | null } | null = null
let stickyFallbackProxy: { at: number; proxyUrl: string } | null = null

export function resetEdgeTtsClientStateForTest(): void {
  cachedSystemProxy = null
  stickyFallbackProxy = null
  clockSkewSeconds = 0
}

function resolveWindowsRegExe(): string {
  const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  const candidate = path.join(sysRoot, 'System32', 'reg.exe')
  try {
    if (fs.existsSync(candidate)) {
      return candidate
    }
  } catch {
    // ignore
  }
  return 'reg'
}

export async function readWindowsSystemProxyUrl(): Promise<string | null> {
  if (process.platform !== 'win32') {
    return null
  }
  const now = Date.now()
  if (cachedSystemProxy && now - cachedSystemProxy.at < SYSTEM_PROXY_CACHE_TTL_MS) {
    return cachedSystemProxy.value
  }
  const regExe = resolveWindowsRegExe()
  const outcome = await new Promise<{ ok: boolean; value: string | null }>((resolve) => {
    try {
      execFile(
        regExe,
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { timeout: 3_000, windowsHide: true },
        (err, stdout) => {
          if (err || typeof stdout !== 'string') {
            resolve({ ok: false, value: null })
            return
          }
          const enableMatch = /\bProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i.exec(stdout)
          const enabled = enableMatch ? Number(enableMatch[1]) !== 0 : false
          if (!enabled) {
            resolve({ ok: true, value: null })
            return
          }
          const serverMatch = /\bProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout)
          resolve({
            ok: true,
            value: serverMatch ? parseWindowsProxyServer(serverMatch[1]) : null
          })
        }
      )
    } catch {
      resolve({ ok: false, value: null })
    }
  })
  // Never cache failed/timed-out reg queries as null; retry fresh next call.
  if (outcome.ok) {
    cachedSystemProxy = { at: Date.now(), value: outcome.value }
  }
  return outcome.value
}

export function collectEnvProxyCandidates(env: Record<string, string | undefined>): string[] {
  const keys = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']
  const out: string[] = []
  for (const key of keys) {
    const normalized = normalizeHttpProxyUrl(env[key])
    if (normalized && !out.includes(normalized)) {
      out.push(normalized)
    }
  }
  return out
}

function encodeWsFrame(opcode: number, payloadBuf: Buffer): Buffer {
  const maskKey = crypto.randomBytes(4)
  const len = payloadBuf.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.alloc(6)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | len
    maskKey.copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.alloc(8)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    maskKey.copy(header, 4)
  } else {
    header = Buffer.alloc(14)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    maskKey.copy(header, 10)
  }
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i++) {
    masked[i] = payloadBuf[i]! ^ maskKey[i & 3]!
  }
  return Buffer.concat([header, masked])
}

function openTlsSocket(
  targetHost: string,
  targetPort: number,
  proxyRaw: string | null,
  connectTimeoutMs = proxyRaw ? PROXY_CONNECT_TIMEOUT_MS : DIRECT_CONNECT_TIMEOUT_MS,
  signal?: AbortSignal
): Promise<tls.TLSSocket> {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('edge_aborted'), { statusCode: 499 }))
  }

  if (proxyRaw) {
    return new Promise((resolve, reject) => {
      let settled = false
      const proxyUrl = new URL(proxyRaw)
      const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === 'https:' ? 443 : 80)
      const rawSock: net.Socket =
        proxyUrl.protocol === 'https:'
          ? tls.connect({ host: proxyUrl.hostname, port: proxyPort, servername: proxyUrl.hostname })
          : net.connect(proxyPort, proxyUrl.hostname)
      let tlsSock: tls.TLSSocket | null = null

      const finish = (err: Error | null, sock?: tls.TLSSocket) => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (err) {
          try {
            tlsSock?.destroy()
            rawSock.destroy()
          } catch {
            // ignore cleanup errors
          }
          reject(err)
        } else if (sock) {
          resolve(sock)
        }
      }

      const onAbort = () =>
        finish(Object.assign(new Error('edge_aborted'), { statusCode: 499 }))
      signal?.addEventListener('abort', onAbort, { once: true })

      const timer = setTimeout(() => {
        finish(
          Object.assign(new Error(`proxy_connect_timeout(${connectTimeoutMs}ms)`), {
            statusCode: 504
          })
        )
      }, connectTimeoutMs)

      rawSock.once('error', (err) => finish(err))
      const connectEvent = proxyUrl.protocol === 'https:' ? 'secureConnect' : 'connect'
      rawSock.once(connectEvent, () => {
        const auth =
          proxyUrl.username || proxyUrl.password
            ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')}\r\n`
            : ''
        try {
          rawSock.write(
            `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`
          )
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)))
          return
        }
        let buf = Buffer.alloc(0)
        const onData = (chunk: Buffer) => {
          buf = Buffer.concat([buf, chunk])
          const sep = buf.indexOf('\r\n\r\n')
          if (sep === -1) {
            return
          }
          rawSock.off('data', onData)
          const head = buf.subarray(0, sep).toString('latin1')
          if (!/^HTTP\/1\.[01]\s+200\b/i.test(head)) {
            finish(new Error(`proxy_connect_failed: ${head.split('\r\n')[0] ?? 'rejected'}`))
            return
          }
          tlsSock = tls.connect({ socket: rawSock, servername: targetHost })
          tlsSock.once('secureConnect', () => finish(null, tlsSock!))
          tlsSock.once('error', (err) => finish(err))
        }
        rawSock.on('data', onData)
      })
    })
  }

  return new Promise((resolve, reject) => {
    let settled = false
    const tlsSock = tls.connect({ host: targetHost, port: targetPort, servername: targetHost })

    const finish = (err: Error | null) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) {
        try {
          tlsSock.destroy()
        } catch {
          // ignore cleanup errors
        }
        reject(err)
      } else {
        resolve(tlsSock)
      }
    }

    const onAbort = () => finish(Object.assign(new Error('edge_aborted'), { statusCode: 499 }))
    signal?.addEventListener('abort', onAbort, { once: true })

    const timer = setTimeout(() => {
      finish(
        Object.assign(new Error(`edge_tls_timeout(${connectTimeoutMs}ms)`), { statusCode: 504 })
      )
    }, connectTimeoutMs)

    tlsSock.once('secureConnect', () => finish(null))
    tlsSock.once('error', (err) => finish(err))
  })
}

let clockSkewSeconds = 0

export async function synthesizeEdgeMp3Once(params: EdgeTtsAttemptInput): Promise<Buffer> {
  const { text, voice, rate, pitch, skewSec, proxyUrl, signal } = params
  const timeoutMs = params.timeoutMs ?? WS_TIMEOUT_MS
  const adjustedMs = Date.now() + skewSec * 1000
  const connectionId = crypto.randomBytes(16).toString('hex')
  const requestId = crypto.randomBytes(16).toString('hex')
  const muid = crypto.randomBytes(16).toString('hex').toUpperCase()
  const secMsGec = generateSecMsGecV2(adjustedMs / 1000)
  const timestamp = formatEdgeTimestamp(new Date(adjustedMs))
  const rateStr = formatProsodyRate(rate)
  const pitchStr = typeof pitch === 'string' && pitch.trim() ? pitch.trim() : '+0Hz'
  const escaped = escapeSsmlText(text)
  const safeVoice = /^[a-zA-Z0-9-]+$/.test(voice) ? voice : DEFAULT_EDGE_VOICE

  const path =
    `${EDGE_TTS_WSS_PATH}&ConnectionId=${connectionId}` +
    `&Sec-MS-GEC=${secMsGec}&Sec-MS-GEC-Version=${EDGE_TTS_SEC_MS_GEC_VERSION}`

  const wsKey = crypto.randomBytes(16).toString('base64')
  const upgradeReq =
    `GET ${path} HTTP/1.1\r\n` +
    `Host: ${EDGE_TTS_WSS_HOST}\r\n` +
    `Upgrade: websocket\r\n` +
    `Connection: Upgrade\r\n` +
    `Sec-WebSocket-Key: ${wsKey}\r\n` +
    `Sec-WebSocket-Version: 13\r\n` +
    `Pragma: no-cache\r\n` +
    `Cache-Control: no-cache\r\n` +
    `Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold\r\n` +
    `User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${EDGE_TTS_CHROMIUM_MAJOR}.0.0.0 Safari/537.36 Edg/${EDGE_TTS_CHROMIUM_MAJOR}.0.0.0\r\n` +
    `Accept-Language: en-US,en;q=0.9\r\n` +
    `Cookie: muid=${muid};\r\n\r\n`

  const configMessage =
    `X-Timestamp:${timestamp}\r\n` +
    `Content-Type:application/json; charset=utf-8\r\n` +
    `Path:speech.config\r\n\r\n` +
    `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"${EDGE_TTS_OUTPUT_FORMAT}"}}}}\r\n`

  const ssmlMessage =
    `X-RequestId:${requestId}\r\n` +
    `Content-Type:application/ssml+xml\r\n` +
    `X-Timestamp:${timestamp}Z\r\n` +
    `Path:ssml\r\n\r\n` +
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${safeVoice}'><prosody pitch='${pitchStr}' rate='${rateStr}' volume='+0%'>${escaped}</prosody></voice></speak>`

  const defaultConnectTimeout = proxyUrl ? PROXY_CONNECT_TIMEOUT_MS : DIRECT_CONNECT_TIMEOUT_MS
  const effectiveConnectTimeout = Math.min(params.connectTimeoutMs ?? defaultConnectTimeout, timeoutMs)
  const socket = await openTlsSocket(
    EDGE_TTS_WSS_HOST,
    EDGE_TTS_WSS_PORT,
    proxyUrl,
    effectiveConnectTimeout,
    signal
  )

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false
    let upgraded = false
    let recvBuf = Buffer.alloc(0)
    let fragOpcode = 0
    let fragParts: Buffer[] = []
    const audioChunks: Buffer[] = []

    const finish = (err: EdgeTtsError | null, value?: Buffer) => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      try {
        socket.destroy()
      } catch {
        // ignore close errors
      }
      if (err) {
        reject(err)
      } else {
        resolve(value ?? Buffer.alloc(0))
      }
    }

    const safeWrite = (data: string | Buffer) => {
      try {
        socket.write(data)
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)))
      }
    }

    const onAbort = () =>
      finish(Object.assign(new Error('edge_aborted'), { statusCode: 499 }))
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }

    const timer = setTimeout(() => {
      finish(Object.assign(new Error(`edge_ws_timeout(${timeoutMs}ms)`), { statusCode: 504 }))
    }, timeoutMs)

    const handleFrame = (opcode: number, payload: Buffer) => {
      if (opcode === 0x08) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        if (audioChunks.length > 0 && code === 1000) {
          finish(null, Buffer.concat(audioChunks))
        } else {
          finish(
            Object.assign(new Error(`edge_ws_close(${code}): ${reason || 'closed'}`), {
              statusCode: 502
            })
          )
        }
        return
      }
      if (opcode === 0x09) {
        safeWrite(encodeWsFrame(0x0a, payload))
        return
      }
      if (opcode === 0x01) {
        const textMsg = payload.toString('utf8')
        if (textMsg.includes('Path:turn.end')) {
          if (audioChunks.length === 0) {
            finish(Object.assign(new Error('edge_no_audio_received'), { statusCode: 502 }))
          } else {
            try {
              socket.write(encodeWsFrame(0x08, Buffer.from([0x03, 0xe8])))
            } catch {
              // ignore socket write after close
            }
            finish(null, Buffer.concat(audioChunks))
          }
        }
        return
      }
      if (opcode === 0x02) {
        if (payload.length < 2) {
          return
        }
        const headerLen = payload.readUInt16BE(0)
        const audioOffset = 2 + headerLen
        if (audioOffset >= payload.length) {
          return
        }
        const headerText = payload.subarray(2, audioOffset).toString('utf8')
        if (headerText.includes('Path:audio')) {
          audioChunks.push(Buffer.from(payload.subarray(audioOffset)))
        }
      }
    }

    const drainFrames = () => {
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0]!
        const b1 = recvBuf[1]!
        const fin = (b0 & 0x80) !== 0
        const opcode = b0 & 0x0f
        const masked = (b1 & 0x80) !== 0
        let payloadLen = b1 & 0x7f
        let offset = 2
        if (payloadLen === 126) {
          if (recvBuf.length < 4) {
            return
          }
          payloadLen = recvBuf.readUInt16BE(2)
          offset = 4
        } else if (payloadLen === 127) {
          if (recvBuf.length < 10) {
            return
          }
          payloadLen = Number(recvBuf.readBigUInt64BE(2))
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (recvBuf.length < offset + maskLen + payloadLen) {
          return
        }
        let payload = recvBuf.subarray(offset + maskLen, offset + maskLen + payloadLen)
        if (masked) {
          const mask = recvBuf.subarray(offset, offset + 4)
          payload = Buffer.from(payload)
          for (let i = 0; i < payload.length; i++) {
            payload[i] = payload[i]! ^ mask[i & 3]!
          }
        }
        recvBuf = recvBuf.subarray(offset + maskLen + payloadLen)

        if (opcode >= 0x08) {
          handleFrame(opcode, payload)
        } else if (opcode !== 0) {
          if (fin) {
            handleFrame(opcode, payload)
          } else {
            fragOpcode = opcode
            fragParts = [payload]
          }
        } else {
          fragParts.push(payload)
          if (fin) {
            const full = Buffer.concat(fragParts)
            const op = fragOpcode
            fragOpcode = 0
            fragParts = []
            handleFrame(op, full)
          }
        }
      }
    }

    socket.on('data', (chunk: Buffer) => {
      recvBuf = Buffer.concat([recvBuf, chunk])
      if (!upgraded) {
        const sep = recvBuf.indexOf('\r\n\r\n')
        if (sep === -1) {
          return
        }
        const head = recvBuf.subarray(0, sep).toString('latin1')
        recvBuf = recvBuf.subarray(sep + 4)
        const lines = head.split('\r\n')
        const statusMatch = /^HTTP\/1\.[01]\s+(\d+)\s*(.*)$/i.exec(lines[0] || '')
        const statusCode = statusMatch ? Number(statusMatch[1]) : 0
        if (statusCode !== 101) {
          const dateLine = lines.find((l) => /^date:/i.test(l))
          const serverDate = dateLine ? dateLine.slice(5).trim() : null
          finish(
            Object.assign(
              new Error(`edge_http_${statusCode}: ${statusMatch?.[2] || 'upgrade_failed'}`),
              { statusCode, serverDate }
            )
          )
          return
        }
        upgraded = true
        safeWrite(encodeWsFrame(0x01, Buffer.from(configMessage, 'utf8')))
        safeWrite(encodeWsFrame(0x01, Buffer.from(ssmlMessage, 'utf8')))
      }
      drainFrames()
    })

    socket.on('error', (err) => finish(err))
    socket.on('end', () => {
      if (!settled) {
        if (audioChunks.length > 0) {
          finish(null, Buffer.concat(audioChunks))
        } else {
          finish(Object.assign(new Error('edge_socket_eof_before_audio'), { statusCode: 502 }))
        }
      }
    })
    socket.on('close', () => {
      if (!settled) {
        if (audioChunks.length > 0) {
          finish(null, Buffer.concat(audioChunks))
        } else {
          finish(Object.assign(new Error('edge_socket_closed_before_audio'), { statusCode: 502 }))
        }
      }
    })

    safeWrite(upgradeReq)
  })
}

async function runWithClockSkewRetry(
  attemptOnce: (params: EdgeTtsAttemptInput) => Promise<Buffer>,
  base: Omit<EdgeTtsAttemptInput, 'skewSec'>
): Promise<Buffer> {
  try {
    return await attemptOnce({ ...base, skewSec: clockSkewSeconds })
  } catch (err) {
    const edgeErr = err as EdgeTtsError | undefined
    if (edgeErr && edgeErr.statusCode === 403 && edgeErr.serverDate) {
      const serverMs = Date.parse(edgeErr.serverDate)
      if (Number.isFinite(serverMs)) {
        const nextSkew = (serverMs - Date.now()) / 1000
        if (Math.abs(nextSkew - clockSkewSeconds) > 5) {
          clockSkewSeconds = nextSkew
          return attemptOnce({ ...base, skewSec: clockSkewSeconds })
        }
      }
    }
    throw err
  }
}

/**
 * Synthesizes MP3 audio from Edge-TTS.
 * - Non-empty `proxyUrl`: routes via that explicit HTTP(S) proxy.
 * - Empty `proxyUrl`: connects directly first (compatible with Mihomo TUN), and only if direct
 *   fails falls back to env proxy (`HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`) and Windows WinINET proxy.
 */
export async function synthesizeEdgeMp3(
  input: EdgeTtsSynthesisInput
): Promise<EdgeTtsSynthesisOutput> {
  const voice = input.voice?.trim() || DEFAULT_EDGE_VOICE
  const rate = typeof input.rate === 'number' && Number.isFinite(input.rate) ? input.rate : 1
  const pitch = input.pitch?.trim() || '+0Hz'
  const attemptOnce = input.attemptOnce ?? synthesizeEdgeMp3Once
  const env = input.env ?? process.env
  const readSystemProxy = input.readSystemProxy ?? readWindowsSystemProxyUrl

  const configuredRaw = (input.proxyUrl ?? '').trim()
  if (configuredRaw) {
    const normalized = normalizeHttpProxyUrl(configuredRaw)
    if (!normalized) {
      throw Object.assign(new Error(`invalid_proxy_url: ${configuredRaw}`), { statusCode: 500 })
    }
    const audio = await runWithClockSkewRetry(attemptOnce, {
      text: input.text,
      voice,
      rate,
      pitch,
      proxyUrl: normalized,
      signal: input.signal,
      timeoutMs: input.timeoutMs
    })
    return { audio, route: formatProxyRouteLabel(normalized) }
  }

  // Empty proxyUrl: try sticky working fallback proxy first if active (<120s), else direct first
  // (fast 4.5s connect timeout) with smooth fallback to env & Windows WinINET system proxy.
  const now = Date.now()
  const useCustomMocks = Boolean(input.attemptOnce || input.env || input.readSystemProxy)
  const activeSticky =
    !useCustomMocks &&
    stickyFallbackProxy &&
    now - stickyFallbackProxy.at < STICKY_FALLBACK_PROXY_TTL_MS
      ? stickyFallbackProxy.proxyUrl
      : null

  if (activeSticky) {
    try {
      const audio = await runWithClockSkewRetry(attemptOnce, {
        text: input.text,
        voice,
        rate,
        pitch,
        proxyUrl: activeSticky,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        connectTimeoutMs: input.connectTimeoutMs ?? PROXY_CONNECT_TIMEOUT_MS
      })
      stickyFallbackProxy = { at: Date.now(), proxyUrl: activeSticky }
      return { audio, route: formatProxyRouteLabel(activeSticky) }
    } catch (stickyErr) {
      stickyFallbackProxy = null
      if (input.signal?.aborted) {
        throw stickyErr
      }
      input.onLog?.(
        `sticky ${formatProxyRouteLabel(activeSticky)} failed (${stickyErr instanceof Error ? stickyErr.message : String(stickyErr)}), retrying direct`
      )
    }
  }

  try {
    const audio = await runWithClockSkewRetry(attemptOnce, {
      text: input.text,
      voice,
      rate,
      pitch,
      proxyUrl: null,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      connectTimeoutMs: input.connectTimeoutMs ?? DIRECT_CONNECT_TIMEOUT_MS
    })
    return { audio, route: 'direct' }
  } catch (directError) {
    if (input.signal?.aborted) {
      throw directError
    }
    const fallbacks = collectEnvProxyCandidates(env)
    const systemProxy = await readSystemProxy().catch(() => null)
    if (systemProxy && !fallbacks.includes(systemProxy)) {
      fallbacks.push(systemProxy)
    }
    const directMsg = directError instanceof Error ? directError.message : String(directError)
    if (fallbacks.length === 0) {
      // Transient direct TLS timeout with no system/env proxy: retry direct once quickly before failing.
      if (/edge_tls_timeout|ECONNRESET|ETIMEDOUT/i.test(directMsg)) {
        input.onLog?.(`direct failed (${directMsg}) with no proxy configured, retrying direct once`)
        const audio = await runWithClockSkewRetry(attemptOnce, {
          text: input.text,
          voice,
          rate,
          pitch,
          proxyUrl: null,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
          connectTimeoutMs: input.connectTimeoutMs ?? DIRECT_CONNECT_TIMEOUT_MS
        })
        return { audio, route: 'direct' }
      }
      throw directError
    }
    input.onLog?.(
      `direct failed (${directMsg}), falling back to ${fallbacks.map((p) => formatProxyRouteLabel(p)).join(', ')}`
    )
    let lastError: unknown = directError
    for (const proxyUrl of fallbacks) {
      if (input.signal?.aborted) {
        throw lastError
      }
      try {
        const audio = await runWithClockSkewRetry(attemptOnce, {
          text: input.text,
          voice,
          rate,
          pitch,
          proxyUrl,
          signal: input.signal,
          timeoutMs: input.timeoutMs,
          connectTimeoutMs: input.connectTimeoutMs ?? PROXY_CONNECT_TIMEOUT_MS
        })
        if (!useCustomMocks) {
          stickyFallbackProxy = { at: Date.now(), proxyUrl }
        }
        return { audio, route: formatProxyRouteLabel(proxyUrl) }
      } catch (proxyError) {
        lastError = proxyError
      }
    }
    throw lastError
  }
}
