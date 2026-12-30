// Component panel tests run by `orca plugin test`.
import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import type { PluginFullSnapshot } from './protocol'

function makeFull(overrides?: {
  bridge?: Partial<PluginFullSnapshot['bridge']>
  voice?: Partial<PluginFullSnapshot['voice']>
}): PluginFullSnapshot {
  return {
    bridge: {
      state: 'running',
      port: 1235,
      defaultVoice: 'zh-CN-XiaoyiNeural',
      proxyUrl: '',
      lanUrls: ['http://192.168.1.100:1235/tts'],
      totalRequests: 3,
      successCount: 3,
      errorCount: 0,
      lastError: null,
      lastRoute: 'direct',
      lastLatencyMs: 520,
      lastSuccessAt: 1700000000000,
      ...overrides?.bridge
    },
    voice: {
      phase: 'idle',
      playbackRoute: 'both',
      captureMode: 'tap',
      vadSensitivity: 'medium',
      silenceTimeoutMs: 1300,
      autoSpeak: true,
      defaultVoice: 'zh-CN-XiaoyiNeural',
      speechRate: 1,
      micDeviceSetting: '',
      targetMode: 'follow-active',
      lockedSessionId: null,
      activeSessionId: 'session-1',
      activeSessionLabel: '当前标签: 默认会话',
      availableTargets: [
        { sessionId: 'session-1', label: '当前标签: 默认会话', kind: 'active-tab' },
        {
          sessionId: 'session-bot-1',
          label: '小助 · 主会话',
          kind: 'bot-chat',
          botId: 'bot-1',
          botName: '小助',
          isHome: true
        }
      ],
      rpcState: 'connected',
      rpcEndpoint: '\\\\.\\pipe\\orca-test',
      rpcError: null,
      ffmpegPath: 'C:\\ffmpeg\\bin\\ffmpeg.exe',
      ffplayPath: 'C:\\ffmpeg\\bin\\ffplay.exe',
      detectedMic: {
        friendlyName: 'Intel 麦克风阵列',
        alternativeName: '@device_cm_{demo}\\wave_{demo}',
        captureSpecifier: '@device_cm_{demo}\\wave_{demo}',
        isAsciiAlternative: true
      },
      micDevices: [],
      micLevelRatio: 0.1,
      micRmsDb: -50,
      noiseFloorDb: -52,
      recordingStartedAt: null,
      recordingElapsedSec: 0,
      micFirstFrameLatencyMs: 840,
      lastMicStderr: null,
      speakingQueueLength: 0,
      speakingBackend: null,
      canReplayLast: true,
      lastSpokenPreview: '上一条助手回复',
      lastSentSummary: '3.2s M4A (20 KiB)',
      micWarning: null,
      lastError: null,
      echoCooldownRemainingMs: 0,
      crossDeviceMuteRemainingMs: 0,
      diagnostics: [{ at: 1700000000000, level: 'info', scope: 'init', message: 'ready' }],
      ...overrides?.voice
    }
  }
}

test('panel supports tap-to-record, route/mode switches, mic test, TTS test, and surfaces real errors', async () => {
  let current = makeFull()
  const host = mockHost({
    requests: {
      'voice.getSnapshot': () => current,
      'voice.toggleCapture': () => {
        if (current.voice.phase === 'recording') {
          current = makeFull({
            voice: { phase: 'idle', recordingElapsedSec: 0, lastSentSummary: '5.1s M4A (31 KiB)' }
          })
        } else {
          current = makeFull({
            voice: { phase: 'recording', recordingStartedAt: 1700000000000, recordingElapsedSec: 5 }
          })
        }
        return current
      },
      'voice.cancelOrStop': () => {
        current = makeFull({ voice: { phase: 'idle', recordingElapsedSec: 0 } })
        return current
      },
      'voice.updateSettings': (input) => {
        current = makeFull({
          voice: {
            ...current.voice,
            ...(input.playbackRoute ? { playbackRoute: input.playbackRoute } : {}),
            ...(input.captureMode ? { captureMode: input.captureMode } : {}),
            ...(input.autoSpeak !== undefined ? { autoSpeak: input.autoSpeak } : {})
          }
        })
        return current
      },
      'voice.setTarget': (input) => {
        current = makeFull({
          voice: {
            ...current.voice,
            targetMode: input.targetMode,
            lockedSessionId: input.sessionId ?? null,
            activeSessionId: input.sessionId ?? 'session-1',
            activeSessionLabel: input.sessionId ? '小助 · 主会话' : '当前标签: 默认会话'
          }
        })
        return current
      },
      'voice.testMic': () => ({
        ok: true,
        deviceName: 'Intel 麦克风阵列',
        captureSpecifier: '@device_cm_{demo}\\wave_{demo}',
        durationMs: 1800,
        frames: 30,
        peakDb: -16.5,
        avgRmsDb: -28.4,
        avgVoiceBandDb: -29.1,
        allZero: false,
        error: null
      }),
      'tts.testSynthesis': (input) => ({
        ok: true,
        bytes: 8640,
        latencyMs: 410,
        voice: 'zh-CN-XiaoyiNeural',
        route: 'direct',
        mp3HeaderHex: 'fff348c400000000',
        playedOnDesktop: Boolean(input?.playOnDesktop),
        error: null
      }),
      'tts.stop': () => {
        current = makeFull({ bridge: { state: 'stopped' } })
        return current.bridge
      },
      'tts.start': () => {
        current = makeFull({ bridge: { state: 'running' } })
        return current.bridge
      }
    }
  })

  const view = await mount(panel, { host })
  assert.ok(view.find({ text: /LAN 运行中/ }))
  assert.ok(view.find({ text: /http:\/\/192\.168\.1\.100:1235\/tts/ }))

  // Tap once -> recording with seconds; tap again -> sent.
  await view.press({ text: '点按开始录音' })
  assert.ok(view.find({ text: /停止并发送 \(5s\)/ }))
  await view.press({ text: /停止并发送/ })
  assert.ok(view.find({ text: /5\.1s M4A/ }))

  // Switch playback route & capture mode.
  await view.select({ label: '播报路由' }, 'desktop')
  assert.equal(view.valueOf({ label: '播报路由' }), 'desktop')
  await view.select({ label: '电脑收音模式' }, 'hands-free')
  assert.equal(view.valueOf({ label: '电脑收音模式' }), 'hands-free')

  // Lock onto Bot chat target.
  await view.select({ label: '目标会话' }, 'locked:session-bot-1')
  assert.ok(view.find({ text: /当前绑定：小助 · 主会话/ }))

  // Mic test & TTS test.
  await view.press({ text: '一键测麦' })
  assert.ok(view.find({ text: /峰值 -16\.5 dB/ }))
  await view.press({ text: '测音并外放' })
  assert.ok(view.find({ text: /8640 字节 MP3/ }))
  assert.ok(view.find({ text: /已外放/ }))

  // Worker push surfaces starting phase and real errors without swallowing.
  await view.post('voice.snapshotChanged', makeFull({ voice: { phase: 'starting' } }))
  assert.ok(view.find({ text: /正在打开麦克风/ }))

  await view.post(
    'voice.snapshotChanged',
    makeFull({
      bridge: { state: 'conflict', lastError: 'Port 1235 is already in use (EADDRINUSE)' },
      voice: { phase: 'error', lastError: '发送原声失败: pipe disconnected' }
    })
  )
  assert.ok(view.find({ text: /EADDRINUSE/ }))
  assert.ok(view.find({ text: /pipe disconnected/ }))

  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.warnings, [])
  assert.deepEqual(view.refusals, [])
  await view.unmount()
})
