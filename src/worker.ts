// Resident Orca plugin worker (keepWarm: true via contributes.statusBarItems).
// Hosts 0.0.0.0:1235 LAN Edge-TTS bridge + desktop voice chat (tap-to-record, hands-free VAD,
// real-time speaker playback, and cross-device echo guard).
// activate() resolves fast (<10s) by probing devices/pipe asynchronously; deactivate() kills all
// child processes and releases sockets within <2s.
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { clampSpeechRate } from './desktop-audio-player'
import { DEFAULT_EDGE_VOICE } from './edge-tts-protocol'
import { DEFAULT_BRIDGE_PORT, LanTtsBridgeServer, type BridgeConfig } from './http-bridge'
import type {
  BridgeStatusSnapshot,
  CaptureMode,
  PlaybackRoute,
  PluginFullSnapshot,
  VadSensitivity,
  VoiceStatusSnapshot,
  VoiceUpdateSettingsInput
} from './protocol'
import { DEFAULT_VOICE_CONFIG, VoiceOrchestrator, type VoiceConfig } from './voice-orchestrator'

const STATUS_BAR_TTS_ID = 'tts-status'
const STATUS_BAR_MIC_ID = 'voice-mic'
const STATUS_BAR_ROUTE_ID = 'voice-route'

let activeBridge: LanTtsBridgeServer | null = null
let activeOrchestrator: VoiceOrchestrator | null = null
let activeDisposables: Disposable[] = []
let lastPanelPushAt = 0
let pendingPanelPushTimer: ReturnType<typeof setTimeout> | null = null

type FullSettings = BridgeConfig & VoiceConfig

function parsePlaybackRoute(value: unknown): PlaybackRoute {
  return value === 'desktop' || value === 'phone' || value === 'both' ? value : 'both'
}

function parseCaptureMode(value: unknown): CaptureMode {
  return value === 'hands-free' || value === 'tap' ? value : 'tap'
}

function parseVadSensitivity(value: unknown): VadSensitivity {
  return value === 'high' || value === 'low' || value === 'medium' ? value : 'medium'
}

async function readPluginSettings(orca: OrcaWorkerApi): Promise<FullSettings> {
  try {
    const raw = await orca.settings.get()
    const record =
      raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
    const portNum = Number(record.port)
    const port =
      Number.isInteger(portNum) && portNum >= 0 && portNum <= 65535
        ? portNum
        : DEFAULT_BRIDGE_PORT
    const defaultVoice =
      typeof record.defaultVoice === 'string' && record.defaultVoice.trim()
        ? record.defaultVoice.trim()
        : DEFAULT_EDGE_VOICE
    const proxyUrl = typeof record.proxyUrl === 'string' ? record.proxyUrl.trim() : ''
    const speechRate = clampSpeechRate(record.speechRate)
    const playbackRoute = parsePlaybackRoute(record.playbackRoute)
    const captureMode = parseCaptureMode(record.captureMode)
    const vadSensitivity = parseVadSensitivity(record.vadSensitivity)
    const silenceNum = Number(record.silenceTimeoutMs)
    const silenceTimeoutMs =
      Number.isFinite(silenceNum) && silenceNum >= 500 && silenceNum <= 4000
        ? Math.round(silenceNum)
        : DEFAULT_VOICE_CONFIG.silenceTimeoutMs
    const micDevice = typeof record.micDevice === 'string' ? record.micDevice.trim() : ''
    const autoSpeak = typeof record.autoSpeak === 'boolean' ? record.autoSpeak : true
    return {
      port,
      defaultVoice,
      proxyUrl,
      speechRate,
      playbackRoute,
      captureMode,
      vadSensitivity,
      silenceTimeoutMs,
      micDevice,
      autoSpeak
    }
  } catch {
    return {
      port: DEFAULT_BRIDGE_PORT,
      ...DEFAULT_VOICE_CONFIG
    }
  }
}

type StatusBarPatch = {
  id: string
  text: string
  icon: 'activity' | 'stop' | 'warning' | 'error' | 'play' | 'pause' | 'bell' | 'upload'
  tone: 'success' | 'neutral' | 'warning' | 'danger' | 'accent'
  tooltip: string
}

function ttsStatusBarPatch(snapshot: BridgeStatusSnapshot): StatusBarPatch {
  if (snapshot.state === 'running') {
    const primaryUrl = snapshot.lanUrls[0] ?? `http://127.0.0.1:${snapshot.port}/tts`
    return {
      id: STATUS_BAR_TTS_ID,
      text: `TTS :${snapshot.port}`,
      icon: 'activity',
      tone: 'success',
      tooltip: `LAN TTS listening: ${primaryUrl} (ok ${snapshot.successCount}, err ${snapshot.errorCount})`.slice(
        0,
        256
      )
    }
  }
  if (snapshot.state === 'conflict') {
    return {
      id: STATUS_BAR_TTS_ID,
      text: `TTS :${snapshot.port} 冲突`,
      icon: 'warning',
      tone: 'warning',
      tooltip: (snapshot.lastError ?? `Port ${snapshot.port} already in use`).slice(0, 256)
    }
  }
  if (snapshot.state === 'error') {
    return {
      id: STATUS_BAR_TTS_ID,
      text: `TTS :${snapshot.port} 异常`,
      icon: 'error',
      tone: 'danger',
      tooltip: (snapshot.lastError ?? 'LAN TTS listener error').slice(0, 256)
    }
  }
  return {
    id: STATUS_BAR_TTS_ID,
    text: 'TTS 已停',
    icon: 'stop',
    tone: 'neutral',
    tooltip: `LAN TTS Bridge stopped (port ${snapshot.port})`
  }
}

function micStatusBarPatch(voice: VoiceStatusSnapshot): StatusBarPatch {
  switch (voice.phase) {
    case 'starting':
      return {
        id: STATUS_BAR_MIC_ID,
        text: '打开麦克风...',
        icon: 'activity',
        tone: 'warning',
        tooltip: '正在冷启动麦克风（约 0.8~1.5s），请待状态变为「录音中」后再停止发送'
      }
    case 'recording':
      return {
        id: STATUS_BAR_MIC_ID,
        text: `录音中 ${voice.recordingElapsedSec}s`,
        icon: 'stop',
        tone: 'danger',
        tooltip: '再次点击或按 Ctrl+Shift+V 停止并发送原声；Ctrl+Shift+X 取消'.slice(0, 256)
      }
    case 'uploading':
      return {
        id: STATUS_BAR_MIC_ID,
        text: '发送原声...',
        icon: 'upload',
        tone: 'accent',
        tooltip: '正在上传并投递原声附件到目标会话'
      }
    case 'speaking':
      return {
        id: STATUS_BAR_MIC_ID,
        text: '电脑播报中',
        icon: 'activity',
        tone: 'success',
        tooltip: '点击开始录音打断播报 (Ctrl+Shift+V)，或按 Ctrl+Shift+X 停止播报'
      }
    case 'cooldown': {
      const remainMs = Math.max(voice.echoCooldownRemainingMs, voice.crossDeviceMuteRemainingMs)
      const label = voice.crossDeviceMuteRemainingMs > 0 ? '手机播报避让' : '防回声冷却'
      return {
        id: STATUS_BAR_MIC_ID,
        text: label,
        icon: 'pause',
        tone: 'warning',
        tooltip: `${label} (${Math.ceil(remainMs / 100) / 10}s)，点按可立即开始录音 (Ctrl+Shift+V)`.slice(
          0,
          256
        )
      }
    }
    case 'armed':
      return {
        id: STATUS_BAR_MIC_ID,
        text: '免提监听',
        icon: 'activity',
        tone: 'accent',
        tooltip: `免提自动 VAD 已就绪 (${voice.activeSessionLabel ?? '等待目标会话'})，点击或按 Ctrl+Shift+V 手动录音`.slice(
          0,
          256
        )
      }
    case 'error':
      return {
        id: STATUS_BAR_MIC_ID,
        text: '语音异常',
        icon: 'warning',
        tone: 'danger',
        tooltip: (voice.lastError ?? '桌面语音异常，请打开面板查看详情').slice(0, 256)
      }
    default:
      return {
        id: STATUS_BAR_MIC_ID,
        text: '语音 点按',
        icon: 'play',
        tone: 'neutral',
        tooltip: `点一下开始录音、再点一下发送原声 (Ctrl+Shift+V) · 目标: ${voice.activeSessionLabel ?? '未选定'}`.slice(
          0,
          256
        )
      }
  }
}

function routeStatusBarPatch(route: PlaybackRoute, autoSpeak: boolean): StatusBarPatch {
  if (route === 'phone') {
    return {
      id: STATUS_BAR_ROUTE_ID,
      text: '仅手机播报',
      icon: 'bell',
      tone: 'neutral',
      tooltip: '当前路由: 仅手机播报（电脑端静音）。点击切换路由'
    }
  }
  if (route === 'desktop') {
    return {
      id: STATUS_BAR_ROUTE_ID,
      text: autoSpeak ? '仅电脑播报' : '电脑静音',
      icon: 'bell',
      tone: autoSpeak ? 'success' : 'neutral',
      tooltip: '当前路由: 仅电脑外放。点击切换路由'
    }
  }
  return {
    id: STATUS_BAR_ROUTE_ID,
    text: autoSpeak ? '双端播报' : '仅手机(静音)',
    icon: 'bell',
    tone: autoSpeak ? 'accent' : 'neutral',
    tooltip: '当前路由: 手机+电脑双端同时（带跨设备防回声）。点击切换路由'
  }
}

async function updateStatusBarItem(orca: OrcaWorkerApi, patch: StatusBarPatch): Promise<void> {
  if (!orca.host.has('statusBar.update')) {
    return
  }
  try {
    await orca.host.call('statusBar.update', patch)
  } catch {
    // statusBar.update may be unavailable in headless tests; never crash worker.
  }
}

function makeFullSnapshot(): PluginFullSnapshot | null {
  if (!activeBridge || !activeOrchestrator) {
    return null
  }
  return {
    bridge: activeBridge.snapshot(),
    voice: activeOrchestrator.snapshot()
  }
}

function pushPanelSnapshot(orca: OrcaWorkerApi, immediate = false): void {
  const sendNow = () => {
    const full = makeFullSnapshot()
    if (!full) {
      return
    }
    lastPanelPushAt = Date.now()
    try {
      orca.panels.post('voice.snapshotChanged', full)
    } catch {
      // ignore fire-and-forget post errors
    }
  }

  if (immediate || Date.now() - lastPanelPushAt >= 120) {
    if (pendingPanelPushTimer) {
      clearTimeout(pendingPanelPushTimer)
      pendingPanelPushTimer = null
    }
    sendNow()
    return
  }

  if (!pendingPanelPushTimer) {
    pendingPanelPushTimer = setTimeout(() => {
      pendingPanelPushTimer = null
      sendNow()
    }, 120)
    pendingPanelPushTimer.unref?.()
  }
}

async function persistSettingsPatch(
  orca: OrcaWorkerApi,
  patch: VoiceUpdateSettingsInput
): Promise<void> {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
  for (const [key, value] of entries) {
    try {
      await orca.settings.set(key, value as string | number | boolean)
    } catch (err) {
      orca.log(
        `settings.set(${key}) failed: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  // Defensive cleanup if activated twice in a test harness.
  await deactivate()

  const initial = await readPluginSettings(orca)

  const orchestrator = new VoiceOrchestrator({
    config: {
      defaultVoice: initial.defaultVoice,
      speechRate: initial.speechRate,
      proxyUrl: initial.proxyUrl,
      playbackRoute: initial.playbackRoute,
      captureMode: initial.captureMode,
      vadSensitivity: initial.vadSensitivity,
      silenceTimeoutMs: initial.silenceTimeoutMs,
      micDevice: initial.micDevice,
      autoSpeak: initial.autoSpeak
    },
    readFocusedWorkspaceId: async () => {
      if (!orca.host.has('workspace.readContext')) {
        return null
      }
      try {
        const ctx = await orca.host.call('workspace.readContext')
        return ctx?.workspaceId ?? null
      } catch {
        return null
      }
    },
    log: (message) => orca.log(message),
    onSnapshotChange: (voiceSnap) => {
      void updateStatusBarItem(orca, micStatusBarPatch(voiceSnap))
      void updateStatusBarItem(
        orca,
        routeStatusBarPatch(voiceSnap.playbackRoute, voiceSnap.autoSpeak)
      )
      pushPanelSnapshot(
        orca,
        voiceSnap.phase === 'starting' ||
          voiceSnap.phase === 'recording' ||
          voiceSnap.phase === 'uploading'
      )
    }
  })

  const bridge = new LanTtsBridgeServer({
    config: {
      port: initial.port,
      defaultVoice: initial.defaultVoice,
      proxyUrl: initial.proxyUrl
    },
    log: (message) => orca.log(message),
    getPlaybackRoute: () => orchestrator.snapshot().playbackRoute,
    getHealthExtras: () => {
      const v = orchestrator.snapshot()
      return {
        desktopAutoSpeak: v.autoSpeak,
        captureMode: v.captureMode,
        voicePhase: v.phase,
        activeSessionId: v.activeSessionId
      }
    },
    onPhoneTtsServed: ({ bytes }) => {
      orchestrator.notifyPhoneTtsServed(bytes)
    },
    onStateChange: (bridgeSnap) => {
      void updateStatusBarItem(orca, ttsStatusBarPatch(bridgeSnap))
      try {
        orca.panels.post('tts.statusChanged', bridgeSnap)
      } catch {
        // ignore
      }
      pushPanelSnapshot(orca, true)
    }
  })

  activeBridge = bridge
  activeOrchestrator = orchestrator

  activeDisposables = [
    orca.commands.register('voice.toggleCapture', async () => {
      const snap = await orchestrator.toggleCapture()
      if (snap.phase === 'starting') {
        return '正在打开麦克风（待变为录音中后再按一次发送）'
      }
      return snap.phase === 'recording' ? '已开始录音（再按一次停止并发送）' : '已停止录音'
    }),
    orca.commands.register('voice.cancelOrStop', async () => {
      await orchestrator.cancelOrStop()
      return '已取消录音或停止播报'
    }),
    orca.commands.register('voice.cycleRoute', async () => {
      const next = orchestrator.cyclePlaybackRoute()
      await persistSettingsPatch(orca, { playbackRoute: next })
      const labels: Record<PlaybackRoute, string> = {
        both: '双端同时',
        desktop: '仅电脑',
        phone: '仅手机'
      }
      return `播报路由已切换为：${labels[next]}`
    }),
    orca.events.on('workspace.changed', (payload) => {
      orchestrator.onWorkspaceChanged(payload?.context?.workspaceId ?? null)
    }),
    orca.panels.handle('tts.getStatus', () => bridge.snapshot()),
    orca.panels.handle('tts.start', () => bridge.start()),
    orca.panels.handle('tts.stop', () => bridge.stop()),
    orca.panels.handle('tts.testSynthesis', (input, { signal }) =>
      bridge.testSynthesis({
        text: input?.text,
        voice: input?.voice,
        signal,
        onAudioReady: input?.playOnDesktop
          ? async (audio) => {
              await orchestrator.playTestMp3(audio)
            }
          : undefined
      })
    ),
    orca.panels.handle('voice.getSnapshot', () => ({
      bridge: bridge.snapshot(),
      voice: orchestrator.snapshot()
    })),
    orca.panels.handle('voice.toggleCapture', async () => {
      await orchestrator.toggleCapture()
      return { bridge: bridge.snapshot(), voice: orchestrator.snapshot() }
    }),
    orca.panels.handle('voice.cancelOrStop', async () => {
      await orchestrator.cancelOrStop()
      return { bridge: bridge.snapshot(), voice: orchestrator.snapshot() }
    }),
    orca.panels.handle('voice.replayLast', () => {
      orchestrator.replayLast()
      return { bridge: bridge.snapshot(), voice: orchestrator.snapshot() }
    }),
    orca.panels.handle('voice.setTarget', async (input) => {
      await orchestrator.setTarget(input.targetMode, input.sessionId ?? null)
      return { bridge: bridge.snapshot(), voice: orchestrator.snapshot() }
    }),
    orca.panels.handle('voice.refreshTargets', async () => {
      await orchestrator.refreshTargets()
      return { bridge: bridge.snapshot(), voice: orchestrator.snapshot() }
    }),
    orca.panels.handle('voice.updateSettings', async (input) => {
      await persistSettingsPatch(orca, input)
      await orchestrator.updateConfig(input)
      if (input.defaultVoice !== undefined) {
        await bridge.updateConfig({ defaultVoice: input.defaultVoice })
      }
      return { bridge: bridge.snapshot(), voice: orchestrator.snapshot() }
    }),
    orca.panels.handle('voice.testMic', (input) =>
      orchestrator.testMicrophone(input?.durationMs ?? 1_800)
    ),
    orca.panels.handle('voice.clearLogs', () => {
      orchestrator.clearLogs()
      return { bridge: bridge.snapshot(), voice: orchestrator.snapshot() }
    }),
    orca.settings.onDidChange(() => {
      void readPluginSettings(orca)
        .then(async (nextConfig) => {
          await bridge.updateConfig({
            port: nextConfig.port,
            defaultVoice: nextConfig.defaultVoice,
            proxyUrl: nextConfig.proxyUrl
          })
          await orchestrator.updateConfig({
            defaultVoice: nextConfig.defaultVoice,
            speechRate: nextConfig.speechRate,
            proxyUrl: nextConfig.proxyUrl,
            playbackRoute: nextConfig.playbackRoute,
            captureMode: nextConfig.captureMode,
            vadSensitivity: nextConfig.vadSensitivity,
            silenceTimeoutMs: nextConfig.silenceTimeoutMs,
            micDevice: nextConfig.micDevice,
            autoSpeak: nextConfig.autoSpeak
          })
        })
        .catch((err: unknown) => {
          orca.log(`settings reload error: ${err instanceof Error ? err.message : String(err)}`)
        })
    })
  ]

  // Never throw on EADDRINUSE: start() records conflict state and updates statusBar to warning.
  const initialBridge = await bridge.start()
  const initialVoice = orchestrator.snapshot()
  await Promise.all([
    updateStatusBarItem(orca, ttsStatusBarPatch(initialBridge)),
    updateStatusBarItem(orca, micStatusBarPatch(initialVoice)),
    updateStatusBarItem(
      orca,
      routeStatusBarPatch(initialVoice.playbackRoute, initialVoice.autoSpeak)
    )
  ])

  // Async background init (ffmpeg/ffplay/DirectShow mic discovery + named pipe RPC) so activate() resolves well within 10s.
  void orchestrator.initializeAsync().catch((err: unknown) => {
    orca.log(`async voice init error: ${err instanceof Error ? err.message : String(err)}`)
  })
}

export async function deactivate(): Promise<void> {
  if (pendingPanelPushTimer) {
    clearTimeout(pendingPanelPushTimer)
    pendingPanelPushTimer = null
  }
  const disposables = activeDisposables
  activeDisposables = []
  for (const disposable of disposables) {
    try {
      disposable.dispose()
    } catch {
      // ignore dispose errors
    }
  }
  const orchestrator = activeOrchestrator
  activeOrchestrator = null
  if (orchestrator) {
    try {
      orchestrator.dispose()
    } catch {
      // ignore orchestrator dispose errors
    }
  }
  const bridge = activeBridge
  activeBridge = null
  if (bridge) {
    await bridge.stop()
  }
}
