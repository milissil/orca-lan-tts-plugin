// Scenarios for `orca plugin check`. Uses high temporary ports so host port 1235 is never touched.
import { defineCheck } from 'orca/testing'
import type { PluginFullSnapshot } from './protocol'

function sampleFull(overrides?: {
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
      totalRequests: 12,
      successCount: 11,
      errorCount: 1,
      lastError: null,
      lastRoute: 'direct',
      lastLatencyMs: 540,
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
      activeSessionId: 'session-demo-1',
      activeSessionLabel: '当前标签: 助手主会话',
      availableTargets: [
        {
          sessionId: 'session-demo-1',
          label: '当前标签: 助手主会话',
          kind: 'active-tab'
        },
        {
          sessionId: 'session-bot-home',
          label: '小助 · 主会话',
          kind: 'bot-chat',
          botId: 'bot-1',
          botName: '小助',
          isHome: true
        }
      ],
      rpcState: 'connected',
      rpcEndpoint: '\\\\.\\pipe\\orca-demo',
      rpcError: null,
      ffmpegPath: 'C:\\ffmpeg\\bin\\ffmpeg.exe',
      ffplayPath: 'C:\\ffmpeg\\bin\\ffplay.exe',
      detectedMic: {
        friendlyName: '麦克风阵列',
        alternativeName: '@device_cm_{demo}\\wave_{demo}',
        captureSpecifier: '@device_cm_{demo}\\wave_{demo}',
        isAsciiAlternative: true
      },
      micDevices: [],
      micLevelRatio: 0.12,
      micRmsDb: -48.5,
      noiseFloorDb: -52,
      recordingStartedAt: null,
      recordingElapsedSec: 0,
      micFirstFrameLatencyMs: 850,
      lastMicStderr: null,
      speakingQueueLength: 0,
      speakingBackend: null,
      canReplayLast: true,
      lastSpokenPreview: '你好，桌面端语音播报和原声发送已就绪。',
      lastSentSummary: '4.2s M4A (26 KiB)',
      micWarning: null,
      lastError: null,
      echoCooldownRemainingMs: 0,
      crossDeviceMuteRemainingMs: 0,
      diagnostics: [
        {
          at: 1700000000000,
          level: 'info',
          scope: 'init',
          message: 'plugin worker v0.2.0 ready'
        }
      ],
      ...overrides?.voice
    }
  }
}

export default defineCheck({
  running: {
    settings: {
      port: 19236,
      defaultVoice: 'zh-CN-XiaoyiNeural',
      proxyUrl: ''
    }
  },
  recording: {
    settings: {
      port: 19237,
      defaultVoice: 'zh-CN-XiaoyiNeural',
      proxyUrl: ''
    },
    requests: {
      'voice.getSnapshot': sampleFull({
        voice: {
          phase: 'recording',
          recordingStartedAt: 1700000000000,
          recordingElapsedSec: 6,
          micLevelRatio: 0.68,
          micRmsDb: -24.2
        }
      })
    }
  },
  conflict: {
    settings: {
      port: 19238,
      defaultVoice: 'zh-CN-XiaoyiNeural',
      proxyUrl: ''
    },
    requests: {
      'voice.getSnapshot': sampleFull({
        bridge: {
          state: 'conflict',
          totalRequests: 0,
          successCount: 0,
          errorCount: 0,
          lastError: 'Port 1235 is already in use (EADDRINUSE)',
          lastRoute: null,
          lastLatencyMs: null,
          lastSuccessAt: null
        }
      })
    }
  },
  stopped: {
    settings: {
      port: 19239,
      defaultVoice: 'zh-CN-XiaoyiNeural',
      proxyUrl: 'http://127.0.0.1:7890'
    },
    requests: {
      'voice.getSnapshot': sampleFull({
        bridge: {
          state: 'stopped',
          proxyUrl: 'http://127.0.0.1:7890'
        },
        voice: {
          playbackRoute: 'phone',
          captureMode: 'hands-free',
          phase: 'armed',
          crossDeviceMuteRemainingMs: 2400
        }
      })
    }
  }
})
