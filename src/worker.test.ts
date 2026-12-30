// Comprehensive unit & integration tests for LAN TTS Bridge & Desktop Voice Chat (v0.2.0).
import crypto from 'node:crypto'
import fsp from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { DesktopAudioPlayer } from './desktop-audio-player'
import {
  CAPTURE_BYTES_PER_SECOND,
  parseDirectShowAudioDevices,
  pickPreferredMicrophone,
  type FinalizedAudioCapture,
  type MicRecorderDriver
} from './desktop-mic-recorder'
import {
  collectEnvProxyCandidates,
  normalizeHttpProxyUrl,
  parseWindowsProxyServer,
  resetEdgeTtsClientStateForTest,
  synthesizeEdgeMp3
} from './edge-tts-client'
import {
  escapeSsmlText,
  formatProsodyRate,
  generateSecMsGecV2,
  isValidMp3Buffer
} from './edge-tts-protocol'
import { LanTtsBridgeServer } from './http-bridge'
import {
  ATTACHMENT_CHUNK_BYTES,
  canonicalJson,
  computeSendPayloadFingerprint,
  createClientOperationId,
  extractRootAssistantMessages,
  isGroupBotSessionId,
  OrcaPipeRpcClient,
  parseNdjsonLines,
  type AgentSessionHistoryResult,
  type CommittedAttachment,
  type OrcaPipeRpcTransport
} from './orca-pipe-rpc'
import type { MicDeviceInfo, MicTestResult } from './protocol'
import {
  cleanMarkdownForSpeech,
  isSilentAssistantPlaceholder,
  StreamingSentenceSplitter
} from './speech-text-cleaner'
import {
  computeCrossDeviceMuteMs,
  POST_PLAYBACK_COOLDOWN_MS,
  VoiceOrchestrator
} from './voice-orchestrator'
import {
  encodePcm16ToWav,
  formatAudioByteSize,
  formatRawAudioVoicePrompt,
  MicSilenceWatchdog,
  Pcm16FrameAnalyzer,
  PcmPreRollRingBuffer,
  VoiceActivityDetector,
  type PcmFrameFeatures
} from './voice-vad'
import * as main from './worker'

async function reserveFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = addr && typeof addr === 'object' ? addr.port : 0
      srv.close(() => resolve(port))
    })
  })
}

async function httpRequest(
  port: number,
  method: string,
  reqPath: string,
  body?: string
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: reqPath,
        headers: body
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }
          : {}
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
        )
      }
    )
    req.once('error', reject)
    if (body) {
      req.write(body)
    }
    req.end()
  })
}

function makeFakeMicDevice(): MicDeviceInfo {
  return {
    friendlyName: '麦克风阵列 (Intel Smart Sound)',
    alternativeName: '@device_cm_{33D9A762}\\wave_{TEST}',
    captureSpecifier: '@device_cm_{33D9A762}\\wave_{TEST}',
    isAsciiAlternative: true
  }
}

class FakeMicRecorder implements MicRecorderDriver {
  monitoring = false
  capturing = false
  firstFrame = false
  firstFrameLatency: number | null = null
  lastStderr: string | null = null
  beginCaptureCalls: boolean[] = []
  discardCount = 0
  stopCount = 0
  disposed = false
  nextFinish: FinalizedAudioCapture = {
    ok: true,
    format: 'm4a',
    fileName: 'orca-voice-test.m4a',
    buffer: Buffer.alloc(72 * 1024, 0xaa),
    durationMs: 12_300,
    tempCleaned: true
  }
  callbacks: {
    onFrame: (features: PcmFrameFeatures, captureDurationMs: number) => void
    onError: (message: string) => void
  } | null = null

  isMonitoring(): boolean {
    return this.monitoring
  }
  isCapturing(): boolean {
    return this.capturing
  }
  hasFirstFrame(): boolean {
    return this.firstFrame
  }
  getFirstFrameLatencyMs(): number | null {
    return this.firstFrameLatency
  }
  getLastStderr(): string | null {
    return this.lastStderr
  }
  async startMonitoring(
    _device: MicDeviceInfo,
    callbacks: {
      onFrame: (features: PcmFrameFeatures, captureDurationMs: number) => void
      onError: (message: string) => void
    }
  ): Promise<void> {
    this.monitoring = true
    this.firstFrame = false
    this.callbacks = callbacks
  }
  emitFirstFrame(features: PcmFrameFeatures): void {
    this.firstFrame = true
    this.callbacks?.onFrame(features, 60)
  }
  beginCapture(includePreRoll = true): void {
    this.capturing = true
    this.beginCaptureCalls.push(includePreRoll)
  }
  discardCapture(): void {
    this.capturing = false
    this.discardCount += 1
  }
  async finishCapture(): Promise<FinalizedAudioCapture> {
    this.capturing = false
    return this.nextFinish
  }
  stopMonitoring(): void {
    this.monitoring = false
    this.capturing = false
    this.firstFrame = false
    this.stopCount += 1
  }
  async testMicrophone(device: MicDeviceInfo): Promise<MicTestResult> {
    return {
      ok: true,
      deviceName: device.friendlyName,
      captureSpecifier: device.captureSpecifier,
      durationMs: 1000,
      frames: 16,
      peakDb: -18,
      avgRmsDb: -26,
      avgVoiceBandDb: -27,
      allZero: false,
      error: null
    }
  }
  dispose(): void {
    this.disposed = true
    this.stopMonitoring()
  }
}

function makeFakeRpc(): OrcaPipeRpcTransport & {
  uploaded: Array<{ sessionId: string; fileName: string; bytes: number }>
  sentPrompts: Array<{
    sessionId: string
    committedPath: string
    durationMs?: number
    byteLength?: number
    expectedRuntimeFence?: number | null
  }>
  historyQueue: AgentSessionHistoryResult[]
} {
  const uploaded: Array<{ sessionId: string; fileName: string; bytes: number }> = []
  const sentPrompts: Array<{
    sessionId: string
    committedPath: string
    durationMs?: number
    byteLength?: number
    expectedRuntimeFence?: number | null
  }> = []
  const historyQueue: AgentSessionHistoryResult[] = []

  return {
    uploaded,
    sentPrompts,
    historyQueue,
    getEndpoint: () => '\\\\.\\pipe\\mock-orca',
    call: async () => ({}) as never,
    listSessionTabs: async () => [
      { type: 'terminal', id: 't1', title: 'bash', isActive: false },
      { type: 'agent-session', id: 'tab-group', title: 'Group', sessionId: 'bot-group-99', isActive: true },
      { type: 'agent-session', id: 'tab-1', title: 'Active Chat', sessionId: 'session-active-1', agent: 'codex', isActive: true }
    ],
    listBotsRoster: async () => [{ id: 'bot-1', name: '小助', agent: 'claude', paused: false }],
    listBotChats: async () => ({
      bot: '小助',
      chats: [
        { id: 'bot-group-123', title: '群聊应过滤', home: false, closed: false },
        { id: 'session-bot-home', title: '主会话', home: true, closed: false }
      ]
    }),
    readSessionHistory: async () => {
      const next = historyQueue.shift()
      if (next) {
        return next
      }
      return {
        ok: true,
        page: {
          sessionId: 'session-active-1',
          epoch: 'e1',
          fence: 7,
          direction: 'after',
          items: [],
          window: {
            oldest: null,
            newest: null,
            nextCursor: { epoch: 'e1', sequence: 10 }
          },
          liveCursor: { epoch: 'e1', sequence: 10 },
          latestTurn: null
        }
      }
    },
    uploadAttachment: async (sessionId, fileName, buffer): Promise<CommittedAttachment> => {
      uploaded.push({ sessionId, fileName, bytes: buffer.length })
      return {
        path: `C:\\Users\\demo\\AppData\\Roaming\\orca\\attachments\\${fileName}`,
        name: fileName,
        byteLength: buffer.length
      }
    },
    sendAudioPrompt: async (params) => {
      sentPrompts.push({
        sessionId: params.sessionId,
        committedPath: params.committedPath,
        durationMs: params.durationMs,
        byteLength: params.byteLength,
        expectedRuntimeFence: params.expectedRuntimeFence
      })
      return { ok: true, clientOperationId: createClientOperationId(), result: { ok: true } }
    },
    close: () => {}
  }
}

test('Edge-TTS protocol helpers produce valid Sec-MS-GEC v2, SSML, rate, and proxy parsing', () => {
  const gec = generateSecMsGecV2(1735600000)
  assert.match(gec, /^[0-9A-F]{16}-[0-9A-F]{64}$/)
  assert.equal(formatProsodyRate(1), '+0%')
  assert.equal(formatProsodyRate(1.5), '+50%')
  assert.equal(formatProsodyRate(0.2), '-50%')
  assert.equal(formatProsodyRate(5), '+100%')
  assert.equal(escapeSsmlText(`Hi <a&b> "c" 'd'\x07`), 'Hi &lt;a&amp;b&gt; &quot;c&quot; &apos;d&apos;')
  assert.equal(isValidMp3Buffer(Buffer.from([0xff, 0xf3, 0x48, 0xc4])), true)
  assert.equal(isValidMp3Buffer(Buffer.from('not-mp3')), false)
  assert.equal(normalizeHttpProxyUrl('127.0.0.1:7891'), 'http://127.0.0.1:7891')
  assert.equal(normalizeHttpProxyUrl('socks5://127.0.0.1:1080'), null)
  assert.equal(
    parseWindowsProxyServer('http=127.0.0.1:7890;https=127.0.0.1:7891'),
    'http://127.0.0.1:7891'
  )
  assert.deepEqual(
    collectEnvProxyCandidates({ HTTPS_PROXY: 'http://127.0.0.1:7891', HTTP_PROXY: 'http://127.0.0.1:7891' }),
    ['http://127.0.0.1:7891']
  )
})

test('proxy strategy tries direct first with 4500ms connect timeout, then falls back smoothly on edge_tls_timeout', async () => {
  resetEdgeTtsClientStateForTest()
  const attempted: Array<{ proxyUrl: string | null; connectTimeoutMs?: number }> = []
  const logs: string[] = []
  const fakeMp3 = Buffer.from([0xff, 0xf3, 0x48, 0xc4, 0x00, 0x01])
  const result = await synthesizeEdgeMp3({
    text: 'hello',
    proxyUrl: '',
    env: { HTTPS_PROXY: 'http://127.0.0.1:7891' },
    readSystemProxy: async () => 'http://127.0.0.1:7890',
    onLog: (m) => logs.push(m),
    attemptOnce: async ({ proxyUrl, connectTimeoutMs }) => {
      attempted.push({ proxyUrl, connectTimeoutMs })
      if (proxyUrl === null) {
        throw new Error('edge_tls_timeout(4500ms)')
      }
      if (proxyUrl === 'http://127.0.0.1:7891') {
        throw new Error('env_proxy_failed')
      }
      return fakeMp3
    }
  })
  assert.deepEqual(
    attempted.map((a) => a.proxyUrl),
    [null, 'http://127.0.0.1:7891', 'http://127.0.0.1:7890']
  )
  assert.equal(attempted[0]!.connectTimeoutMs, 4_500)
  assert.equal(result.route, 'proxy:127.0.0.1:7890')
  assert.ok(logs.some((l) => l.includes('falling back')))

  // When no proxy is configured, transient edge_tls_timeout retries direct once before failing.
  let directTries = 0
  const retryResult = await synthesizeEdgeMp3({
    text: 'retry-direct',
    proxyUrl: '',
    env: {},
    readSystemProxy: async () => null,
    attemptOnce: async () => {
      directTries += 1
      if (directTries === 1) {
        throw new Error('edge_tls_timeout(4500ms)')
      }
      return fakeMp3
    }
  })
  assert.equal(directTries, 2)
  assert.equal(retryResult.route, 'direct')
})

test('canonicalJson, clientOperationId, payloadFingerprint, and audio prompt header match Orca contract', () => {
  assert.equal(canonicalJson({ b: 2, a: 1, c: undefined }), '{"a":1,"b":2}')
  assert.equal(canonicalJson({ nested: [{ z: 1, a: 2 }, undefined] }), '{"nested":[{"a":2,"z":1},null]}')

  const opId = createClientOperationId(1735600000123)
  assert.match(opId, /^1735600000123-[0-9a-f]{32}$/)

  const body = {
    kind: 'message' as const,
    role: 'user' as const,
    blocks: [{ type: 'text' as const, text: '听原声 · 12.3s · 72 KB：\nC:\\tmp\\a.m4a' }]
  }
  const fp = computeSendPayloadFingerprint('sess-1', body)
  const expectedCanonical = canonicalJson({
    method: 'agentSession.send',
    sessionId: 'sess-1',
    fields: { body }
  })
  const expectedHash = crypto.createHash('sha256').update(expectedCanonical, 'utf8').digest('hex')
  assert.equal(fp, expectedHash)
  assert.equal(fp.length, 64)

  // Verify boss-requested prompt header formatting (KB vs >= 1 MB with 2 decimals).
  assert.equal(formatAudioByteSize(72 * 1024), '72 KB')
  assert.equal(formatAudioByteSize(1024 * 1024), '1.00 MB')
  assert.equal(formatAudioByteSize(Math.round(1.5 * 1024 * 1024)), '1.50 MB')
  assert.equal(
    formatRawAudioVoicePrompt('C:\\orca\\voice.m4a', { durationMs: 12340, byteLength: 72 * 1024 }),
    '听原声 · 12.3s · 72 KB：\nC:\\orca\\voice.m4a'
  )
  assert.equal(
    formatRawAudioVoicePrompt('/tmp/voice.m4a', { durationMs: 5000, byteLength: 1_572_864 }),
    '听原声 · 5.0s · 1.50 MB：\n/tmp/voice.m4a'
  )
})

test('NDJSON parser and OrcaPipeRpcClient handle keepalive, chunked 384KiB upload, and agentSession.send', async () => {
  const parsed = parseNdjsonLines('{"_keepalive":true}\n{"id":"1","ok":true,"result":{"x":1}}\n{"partial":')
  assert.equal(parsed.frames.length, 2)
  assert.equal(parsed.rest, '{"partial":')

  const receivedCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  const rpcPort = await reserveFreePort()
  const mockServer = net.createServer((sock) => {
    let buf = ''
    sock.setEncoding('utf8')
    sock.on('data', (chunk: string) => {
      buf += chunk
      const { frames, rest } = parseNdjsonLines(buf)
      buf = rest
      for (const frame of frames) {
        assert.equal(frame.authToken, 'secret-token-123')
        const method = String(frame.method)
        const params = (frame.params ?? {}) as Record<string, unknown>
        receivedCalls.push({ method, params })
        // Emit a keepalive line before answering to verify keepalive filtering.
        sock.write('{"_keepalive":true}\n')
        if (method === 'agentSessionAttachment.uploadStart') {
          sock.write(JSON.stringify({ id: frame.id, ok: true, result: { uploadId: 'up-1' } }) + '\n')
        } else if (method === 'agentSessionAttachment.uploadAppend') {
          sock.write(JSON.stringify({ id: frame.id, ok: true, result: { ok: true } }) + '\n')
        } else if (method === 'agentSessionAttachment.uploadCommit') {
          sock.write(
            JSON.stringify({
              id: frame.id,
              ok: true,
              result: { path: 'C:\\orca\\att\\voice.m4a', name: 'voice.m4a', byteLength: 500_000 }
            }) + '\n'
          )
        } else if (method === 'agentSession.send') {
          sock.write(JSON.stringify({ id: frame.id, ok: true, result: { accepted: true } }) + '\n')
        } else {
          sock.write(
            JSON.stringify({ id: frame.id, ok: false, error: { code: 'unknown', message: 'unknown' } }) + '\n'
          )
        }
      }
    })
  })
  await new Promise<void>((resolve) => mockServer.listen(rpcPort, '127.0.0.1', () => resolve()))

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'orca-rpc-test-'))
  const rpc = new OrcaPipeRpcClient({ userDataPath: tmpDir })
  try {
    await fsp.writeFile(
      path.join(tmpDir, 'orca-runtime.json'),
      JSON.stringify({
        runtimeId: 'rt-1',
        pid: process.pid,
        authToken: 'secret-token-123',
        transports: [{ kind: 'tcp', endpoint: `127.0.0.1:${rpcPort}` }]
      }),
      'utf8'
    )

    // 500 KiB buffer must split into exactly 2 chunks (384 KiB + 116 KiB).
    const payload = Buffer.alloc(500 * 1024, 0x42)
    const committed = await rpc.uploadAttachment('sess-abc', 'voice.m4a', payload)
    assert.equal(committed.path, 'C:\\orca\\att\\voice.m4a')

    const appendCalls = receivedCalls.filter((c) => c.method === 'agentSessionAttachment.uploadAppend')
    assert.equal(appendCalls.length, 2)
    assert.equal(appendCalls[0]!.params.offset, 0)
    assert.equal(appendCalls[1]!.params.offset, ATTACHMENT_CHUNK_BYTES)

    await rpc.sendAudioPrompt({
      sessionId: 'sess-abc',
      committedPath: committed.path,
      durationMs: 12_300,
      byteLength: 72 * 1024,
      expectedRuntimeFence: 5,
      settleMs: 10
    })

    const sendCall = receivedCalls.find((c) => c.method === 'agentSession.send')
    assert.ok(sendCall)
    const envelope = sendCall!.params.envelope as Record<string, unknown>
    const body = sendCall!.params.body as {
      kind: 'message'
      role: 'user'
      blocks: Array<{ type: 'text'; text: string }>
    }
    assert.equal(envelope.sessionId, 'sess-abc')
    assert.equal(envelope.expectedRuntimeFence, 5)
    assert.equal(body.blocks[0]!.text, '听原声 · 12.3s · 72 KB：\nC:\\orca\\att\\voice.m4a')
    assert.equal(envelope.payloadFingerprint, computeSendPayloadFingerprint('sess-abc', body))
  } finally {
    rpc.close()
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('speech-text-cleaner strips paths, URLs, UUIDs, hashes, tables, and code fences cleanly', () => {
  const raw = [
    '## 汇报总结',
    '已经修复问题，详见 https://example.com/pr/123 与 C:\\Users\\demo\\Desktop\\app\\index.ts 以及 /var/log/orca/run.log。',
    'SHA-256: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    '任务 ID 550e8400-e29b-41d4-a716-446655440000 已完成。',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '```ts',
    'console.log("skip me")',
    '```',
    '**最终结论**：测试全部通过！'
  ].join('\n')

  const cleaned = cleanMarkdownForSpeech(raw)
  assert.doesNotMatch(cleaned, /https?:\/\//)
  assert.doesNotMatch(cleaned, /C:\\Users/)
  assert.doesNotMatch(cleaned, /\/var\/log\/orca/)
  assert.doesNotMatch(cleaned, /550e8400-e29b/)
  assert.doesNotMatch(cleaned, /0123456789abcdef/)
  assert.doesNotMatch(cleaned, /console\.log/)
  assert.doesNotMatch(cleaned, /列A/)
  assert.match(cleaned, /最终结论/)
  assert.match(cleaned, /测试全部通过/)

  const splitter = new StreamingSentenceSplitter()
  const s1 = splitter.pushFullText('第一句话已经完全结束了。第二句还没')
  assert.deepEqual(s1, ['第一句话已经完全结束了。'])
  const s2 = splitter.flush('第一句话已经完全结束了。第二句还没说完就结束。')
  assert.deepEqual(s2, ['第二句还没说完就结束。'])

  // Silent assistant placeholder NO_REPLY must be filtered completely.
  assert.equal(isSilentAssistantPlaceholder('NO_REPLY'), true)
  assert.equal(isSilentAssistantPlaceholder('  no_reply \n'), true)
  assert.equal(isSilentAssistantPlaceholder('NO_REPLY 后面还有正文'), false)
  assert.equal(cleanMarkdownForSpeech('NO_REPLY'), '')
  assert.equal(cleanMarkdownForSpeech('  no_reply  '), '')
})

test('DirectShow parser prefers pure-ASCII Alternative Name and PCM/WAV/VAD helpers work', () => {
  const stderr = [
    '[dshow @ 000001] "Integrated Camera" (video)',
    '[dshow @ 000001]   Alternative name "@device_pnp_video"',
    '[dshow @ 000001] "麦克风阵列 (适用于数字麦克风的英特尔® 智音技术)" (audio)',
    '[dshow @ 000001]   Alternative name "@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{00000001}"'
  ].join('\r\n')

  const devices = parseDirectShowAudioDevices(stderr)
  assert.equal(devices.length, 1)
  assert.equal(devices[0]!.isAsciiAlternative, true)
  assert.match(devices[0]!.captureSpecifier, /^@device_cm_/)

  const preferred = pickPreferredMicrophone(devices, '')
  assert.equal(preferred?.captureSpecifier, devices[0]!.captureSpecifier)
  const overridden = pickPreferredMicrophone(devices, 'Custom USB Mic')
  assert.equal(overridden?.captureSpecifier, 'Custom USB Mic')

  // Verify 400ms pre-roll ring buffer and 44-byte WAV header encoding.
  const ring = new PcmPreRollRingBuffer(12800)
  ring.push(Buffer.alloc(8000, 1))
  ring.push(Buffer.alloc(8000, 2))
  const snap = ring.snapshot()
  assert.equal(snap.length, 12800)
  assert.equal(snap[0], 1)
  assert.equal(snap[snap.length - 1], 2)

  const wav = encodePcm16ToWav(Buffer.alloc(3200, 0), 16000, 1)
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE')
  assert.equal(wav.length, 44 + 3200)

  // Verify 1kHz sine wave sits cleanly in 300-3400Hz voice band.
  const analyzer = new Pcm16FrameAnalyzer(16000)
  const pcm = Buffer.alloc(CAPTURE_BYTES_PER_SECOND * 0.06)
  for (let i = 0; i < pcm.length / 2; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * 1000 * i) / 16000) * 12000)
    pcm.writeInt16LE(sample, i * 2)
  }
  const features = analyzer.analyze(pcm)
  assert.equal(features.allZero, false)
  assert.ok(features.rmsDb > -15)
  assert.ok(features.voiceBandRatio > 0.7)

  // Verify silence watchdog triggers after >= 3500ms of all-zero frames.
  const watchdog = new MicSilenceWatchdog()
  let warned = false
  for (let i = 0; i < 65; i++) {
    const res = watchdog.feed({ rmsDb: -60, peakNorm: 0, allZero: true, frameMs: 60 })
    if (res.newlyTriggered) {
      warned = true
    }
  }
  assert.equal(warned, true)

  // Verify VAD onset -> speaking -> silence commit.
  const vad = new VoiceActivityDetector({ sensitivity: 'medium', silenceTimeoutMs: 600 })
  let began = false
  let committed = false
  for (let i = 0; i < 10; i++) {
    const d = vad.feed({
      rmsDb: -18,
      voiceBandDb: -19,
      voiceBandRatio: 0.75,
      zcr: 0.12,
      crestFactor: 3.2,
      frameMs: 60
    })
    if (d.action === 'begin_capture') {
      began = true
    }
  }
  assert.equal(began, true)
  for (let i = 0; i < 12; i++) {
    const d = vad.feed({
      rmsDb: -56,
      voiceBandDb: -56,
      voiceBandRatio: 0.2,
      zcr: 0.05,
      crestFactor: 2.0,
      frameMs: 60
    })
    if (d.action === 'commit') {
      committed = true
    }
  }
  assert.equal(committed, true)
})

test('VoiceOrchestrator covers tap-to-record, cancel, hands-free, echo cooldown, cross-device mute, and routing', async () => {
  let fakeNow = 10_000
  const spokenTexts: string[] = []
  const playbackEvents: Array<{ playing: boolean; transition: string; reason: string }> = []
  const fakeMp3 = Buffer.from([0xff, 0xf3, 0x48, 0xc4, 0x01, 0x02])
  const rpc = makeFakeRpc()
  const mic = new FakeMicRecorder()
  let player: DesktopAudioPlayer
  const orchestrator = new VoiceOrchestrator({
    config: { playbackRoute: 'both', captureMode: 'tap', silenceTimeoutMs: 600 },
    rpc,
    recorder: mic,
    player: (player = new DesktopAudioPlayer({
      synthesize: async ({ text }) => {
        spokenTexts.push(text)
        return { audio: fakeMp3, route: 'direct' }
      },
      playMp3Buffer: async () => ({ backend: 'ffplay' }),
      onStateChange: ({ playing, transition, reason }) => {
        playbackEvents.push({ playing, transition, reason })
        orchestrator.handlePlaybackStateChange(playing, reason, transition)
      }
    })),
    discoverMicrophones: async () => ({
      ffmpegPath: 'C:\\ffmpeg\\ffmpeg.exe',
      devices: [makeFakeMicDevice()],
      error: null
    }),
    resolveBinary: (name) => `C:\\ffmpeg\\${name}.exe`,
    readFocusedWorkspaceId: async () => 'ws-1',
    now: () => fakeNow
  })

  try {
    await orchestrator.initializeAsync()

    // Filter check: bot-group-* must never be listed or selected.
    const snap0 = orchestrator.snapshot()
    assert.equal(snap0.activeSessionId, 'session-active-1')
    assert.equal(
      snap0.availableTargets.some((t) => isGroupBotSessionId(t.sessionId)),
      false
    )

    const speechFrame: PcmFrameFeatures = {
      rmsDb: -16,
      voiceBandDb: -17,
      voiceBandRatio: 0.82,
      peakNorm: 0.45,
      zcr: 0.12,
      crestFactor: 3.1,
      allZero: false,
      frameMs: 60
    }
    const quietFrame: PcmFrameFeatures = {
      rmsDb: -56,
      voiceBandDb: -56,
      voiceBandRatio: 0.18,
      peakNorm: 0.002,
      zcr: 0.04,
      crestFactor: 2.0,
      allZero: false,
      frameMs: 60
    }

    // 1a. Tap-to-record cold start enters 'starting'; stopping before first PCM frame surfaces clear waitedMs message.
    await orchestrator.toggleCapture()
    assert.equal(orchestrator.snapshot().phase, 'starting')
    fakeNow += 650
    await orchestrator.toggleCapture()
    assert.equal(orchestrator.snapshot().phase, 'idle')
    assert.match(orchestrator.snapshot().lastError ?? '', /麦克风启动中未采集到音频.*650ms/)
    assert.equal(rpc.sentPrompts.length, 0)

    // 1b. Tap-to-record cold start -> first PCM frame arrives -> enters 'recording' with latency -> stop & send!
    await orchestrator.toggleCapture()
    assert.equal(orchestrator.snapshot().phase, 'starting')
    fakeNow += 850
    mic.emitFirstFrame(speechFrame)
    assert.equal(orchestrator.snapshot().phase, 'recording')
    assert.equal(orchestrator.snapshot().micFirstFrameLatencyMs, 850)
    fakeNow += 3_000
    assert.equal(orchestrator.snapshot().recordingElapsedSec, 3)

    await orchestrator.toggleCapture()
    assert.equal(orchestrator.snapshot().phase, 'idle')
    assert.equal(rpc.uploaded.length, 1)
    assert.equal(rpc.sentPrompts.length, 1)
    assert.equal(rpc.sentPrompts[0]!.sessionId, 'session-active-1')
    assert.equal(rpc.sentPrompts[0]!.durationMs, 12_300)
    assert.equal(rpc.sentPrompts[0]!.byteLength, 72 * 1024)

    // 2. Tap-to-record cancel discards without sending (works in both 'starting' and 'recording').
    await orchestrator.toggleCapture()
    assert.equal(orchestrator.snapshot().phase, 'starting')
    mic.emitFirstFrame(speechFrame)
    assert.equal(orchestrator.snapshot().phase, 'recording')
    await orchestrator.cancelOrStop()
    assert.equal(orchestrator.snapshot().phase, 'idle')
    assert.equal(mic.discardCount, 2)
    assert.equal(rpc.sentPrompts.length, 1)

    // 3b. Hands-free VAD auto-capture -> silence auto-commit & upload/send!
    await orchestrator.updateConfig({ captureMode: 'hands-free' })
    assert.equal(orchestrator.snapshot().phase, 'armed')
    for (let i = 0; i < 10; i++) {
      orchestrator.handleMicFrame(speechFrame, (i + 1) * 60)
    }
    assert.equal(orchestrator.snapshot().phase, 'recording')
    for (let i = 0; i < 12; i++) {
      orchestrator.handleMicFrame(quietFrame, 1000 + i * 60)
    }
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(rpc.sentPrompts.length, 2)
    assert.equal(orchestrator.snapshot().phase, 'armed')

    // 3c. Cross-device echo guard in `both` mode: Math.ceil(12000/6000)*1000 + 800 = 2800ms.
    assert.equal(computeCrossDeviceMuteMs(12_000), 2_800)
    orchestrator.notifyPhoneTtsServed(12_000)
    assert.equal(orchestrator.isHandsFreeMuted(fakeNow), true)
    assert.equal(orchestrator.snapshot().crossDeviceMuteRemainingMs, 2_800)

    // Feeding loud speech during cross-device mute must NOT trigger hands-free recording.
    for (let i = 0; i < 6; i++) {
      orchestrator.handleMicFrame(speechFrame)
    }
    assert.notEqual(orchestrator.snapshot().phase, 'recording')

    // Manual tap MUST immediately override cross-device mute!
    mic.firstFrame = true
    await orchestrator.toggleCapture()
    assert.equal(orchestrator.snapshot().phase, 'recording')
    await orchestrator.cancelOrStop()
    assert.equal(orchestrator.snapshot().phase, 'armed')

    // 4. Post-playback echo cooldown (700ms).
    orchestrator.handlePlaybackStateChange(false, 'playback_end')
    assert.equal(orchestrator.snapshot().echoCooldownRemainingMs, POST_PLAYBACK_COOLDOWN_MS)
    assert.equal(orchestrator.isHandsFreeMuted(fakeNow + 400), true)
    assert.equal(orchestrator.isHandsFreeMuted(fakeNow + 800), false)

    // 5. History baseline tail does NOT speak old messages; incremental after uses window.nextCursor
    //    (not liveCursor), skips NO_REPLY without overwriting lastReplyText, and speaks new root replies.
    rpc.historyQueue.push(
      {
        ok: true,
        page: {
          sessionId: 'session-active-1',
          epoch: 'e1',
          fence: 9,
          direction: 'tail',
          items: [
            {
              itemId: 'old-1',
              body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: '旧消息不该被重新播报。' }] }
            }
          ],
          window: { oldest: null, newest: null, nextCursor: { epoch: 'e1', sequence: 10 } },
          liveCursor: { epoch: 'e1', sequence: 20 },
          latestTurn: null
        }
      },
      {
        ok: true,
        page: {
          sessionId: 'session-active-1',
          epoch: 'e1',
          fence: 9,
          direction: 'after',
          items: [
            {
              itemId: 'sub-1',
              agentId: 'subagent-x',
              body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: '子代理输出应跳过。' }] }
            },
            {
              itemId: 'new-1',
              body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: '新的主回复到了，请查收！' }] }
            }
          ],
          window: { oldest: null, newest: null, nextCursor: { epoch: 'e1', sequence: 21 } },
          liveCursor: { epoch: 'e1', sequence: 25 },
          hasNewer: true,
          latestTurn: { itemId: 't-1', observedAt: fakeNow, turn: { state: 'completed' } }
        }
      },
      {
        ok: true,
        page: {
          sessionId: 'session-active-1',
          epoch: 'e1',
          fence: 9,
          direction: 'after',
          items: [
            {
              itemId: 'silent-no-reply',
              body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'NO_REPLY' }] }
            }
          ],
          window: { oldest: null, newest: null, nextCursor: { epoch: 'e1', sequence: 25 } },
          liveCursor: { epoch: 'e1', sequence: 25 },
          hasNewer: false,
          latestTurn: { itemId: 't-2', observedAt: fakeNow + 100, turn: { state: 'completed' } }
        }
      }
    )

    playbackEvents.length = 0
    await orchestrator.pollHistoryOnce()
    assert.deepEqual(spokenTexts, [])
    await orchestrator.pollHistoryOnce()
    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(spokenTexts, ['新的主回复到了，请查收！'])

    // Enqueueing must NEVER emit 'ended' transition (no spurious cooldown on 'enqueued')!
    assert.equal(
      playbackEvents.some((e) => e.reason === 'enqueued' && e.transition === 'ended'),
      false
    )
    assert.equal(
      playbackEvents.filter((e) => e.transition === 'ended').length,
      1
    )

    // Subsequent NO_REPLY turn must NOT be spoken AND must NOT overwrite lastReplyText!
    await orchestrator.pollHistoryOnce()
    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(spokenTexts, ['新的主回复到了，请查收！'])
    assert.equal(player.getLastReplyText(), '新的主回复到了，请查收！')

    // Verify (sessionId, itemId, sentenceIndex) dedupe & replayLast() still replays previous real reply.
    const addedFirst = player.enqueueSentence({
      sessionId: 'session-active-1',
      itemId: 'new-1',
      sentenceIndex: 0,
      text: '新的主回复到了，请查收！'
    })
    assert.equal(addedFirst, false)
    playbackEvents.length = 0
    orchestrator.replayLast()
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(spokenTexts.length, 2)
    assert.equal(spokenTexts[1], '新的主回复到了，请查收！')
    // Replay must trigger exactly ONE 'ended' transition after real playback completes, never on 'enqueued'.
    assert.equal(
      playbackEvents.filter((e) => e.transition === 'ended').length,
      1
    )

    // Verify rapid back-to-back replayLast() while a previous multi-sentence drain is mid-synthesis
    // immediately starts draining the new generation without stranding sentences or spamming ended!
    let slowRelease!: () => void
    const slowStarted = new Promise<void>((r) => setTimeout(r, 1))
    const replayedItems: string[] = []
    const replayEndedReasons: string[] = []
    const stressPlayer = new DesktopAudioPlayer({
      synthesize: async ({ text }) => {
        replayedItems.push(text)
        if (replayedItems.length === 1) {
          await new Promise<void>((resolve) => {
            slowRelease = resolve
          })
        }
        return { audio: fakeMp3, route: 'direct' }
      },
      playMp3Buffer: async () => ({ backend: 'ffplay' }),
      onStateChange: ({ transition, reason }) => {
        if (transition === 'ended') {
          replayEndedReasons.push(reason)
        }
      }
    })
    stressPlayer.rememberReplyText('第一句话测试内容。第二句话测试内容。第三句话测试内容。')
    stressPlayer.replayLast({ voice: 'zh-CN-XiaoyiNeural', rate: 1 })
    await slowStarted
    // Trigger second replay while generation 1 is suspended awaiting synthesis!
    stressPlayer.replayLast({ voice: 'zh-CN-XiaoyiNeural', rate: 1 })
    slowRelease?.()
    await new Promise((r) => setTimeout(r, 60))
    assert.ok(replayedItems.length >= 4)
    assert.deepEqual(replayEndedReasons, ['playback_end'])
    stressPlayer.dispose()

    // 6. Phone-only route suppresses desktop speaking; desktop route enables it.
    await orchestrator.updateConfig({ playbackRoute: 'phone' })
    assert.equal(orchestrator.shouldSpeakOnDesktop(), false)
    await orchestrator.updateConfig({ playbackRoute: 'desktop' })
    assert.equal(orchestrator.shouldSpeakOnDesktop(), true)

    // Verify extractRootAssistantMessages ignores failure/subagent/NO_REPLY blocks.
    const extracted = extractRootAssistantMessages([
      { itemId: 'a', agentId: 'child', body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: 'ignore' }] } },
      { itemId: 'nr', body: { kind: 'message', role: 'assistant', blocks: [{ type: 'text', text: ' NO_REPLY ' }] } },
      {
        itemId: 'b',
        body: {
          kind: 'message',
          role: 'assistant',
          blocks: [
            { type: 'text', text: 'error', failure: true },
            { type: 'text', text: 'kept' }
          ]
        }
      }
    ])
    assert.deepEqual(extracted, [{ itemId: 'b', text: 'kept' }])

    // Keep reference used.
    assert.ok(player)
  } finally {
    orchestrator.dispose()
    assert.equal(mic.disposed, true)
  }
})

test('worker activates fast, serves /health with playbackRoute, updates 3 statusBar items, and cleans up on deactivate', async () => {
  const port = await reserveFreePort()
  const host = mockHost({
    settings: {
      port,
      defaultVoice: 'zh-CN-XiaoyiNeural',
      proxyUrl: '',
      playbackRoute: 'both',
      captureMode: 'tap'
    }
  })
  const started = Date.now()
  const worker = await mountWorker(main, { host })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 5_000, `activate() should resolve fast, took ${elapsed}ms`)

  try {
    const health = await httpRequest(port, 'GET', '/health')
    assert.equal(health.status, 200)
    assert.equal(health.headers['x-orca-playback-route'], 'both')
    const parsed = JSON.parse(health.body.toString('utf8')) as {
      ok: boolean
      service: string
      version: string
      port: number
      playbackRoute: string
      captureMode: string
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.service, 'orca-edge-tts-relay')
    assert.equal(parsed.version, '0.2.1')
    assert.equal(parsed.port, port)
    assert.equal(parsed.playbackRoute, 'both')
    assert.equal(parsed.captureMode, 'tap')

    // Cycling playbackRoute via worker command persists setting and updates /health.
    const cmdResult = await worker.command('voice.cycleRoute')
    assert.match(String(cmdResult), /仅电脑/)
    const health2 = await httpRequest(port, 'GET', '/health')
    const parsed2 = JSON.parse(health2.body.toString('utf8')) as { playbackRoute: string }
    assert.equal(parsed2.playbackRoute, 'desktop')

    // Verify workspace.changed event handler runs without host refusals.
    await worker.emit('workspace.changed', {
      context: { workspaceId: 'ws-test', branch: 'main', displayName: 'demo', terminals: [] }
    })

    const statusBarCalls = host.callsOf('statusBar.update') as { id: string; tone?: string }[]
    assert.ok(statusBarCalls.some((c) => c.id === 'tts-status' && c.tone === 'success'))
    assert.ok(statusBarCalls.some((c) => c.id === 'voice-mic'))
    assert.ok(statusBarCalls.some((c) => c.id === 'voice-route'))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
  }

  // Port must be immediately released after deactivate().
  const verifyBind = net.createServer()
  await new Promise<void>((resolve, reject) => {
    verifyBind.once('error', reject)
    verifyBind.listen(port, '0.0.0.0', () => resolve())
  })
  await new Promise<void>((resolve) => verifyBind.close(() => resolve()))
})

test('HTTP bridge triggers onPhoneTtsServed and handles EADDRINUSE conflict without crashing', async () => {
  const port = await reserveFreePort()
  const fakeMp3 = Buffer.from([0xff, 0xf3, 0x48, 0xc4, 0x11, 0x22, 0x33, 0x44])
  const servedSizes: number[] = []
  const bridge = new LanTtsBridgeServer({
    host: '127.0.0.1',
    config: { port, defaultVoice: 'zh-CN-XiaoyiNeural', proxyUrl: '' },
    synthesize: async () => ({ audio: fakeMp3, route: 'direct' }),
    onPhoneTtsServed: ({ bytes }) => servedSizes.push(bytes)
  })
  await bridge.start()
  try {
    const postOk = await httpRequest(port, 'POST', '/tts', JSON.stringify({ text: '测试语音' }))
    assert.equal(postOk.status, 200)
    assert.deepEqual(postOk.body, fakeMp3)
    const getOk = await httpRequest(port, 'GET', '/tts?text=hello')
    assert.equal(getOk.status, 200)
    assert.deepEqual(servedSizes, [8, 8])
  } finally {
    await bridge.stop()
  }

  // EADDRINUSE conflict must not crash activate().
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(0, '0.0.0.0', () => resolve()))
  const busyPort = (blocker.address() as net.AddressInfo).port
  const host = mockHost({ settings: { port: busyPort } })
  const worker = await mountWorker(main, { host })
  try {
    const status = (await worker.request('tts.getStatus')) as { state: string; lastError: string | null }
    assert.equal(status.state, 'conflict')
    assert.match(status.lastError ?? '', /EADDRINUSE/)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await new Promise<void>((resolve) => blocker.close(() => resolve()))
  }
})
