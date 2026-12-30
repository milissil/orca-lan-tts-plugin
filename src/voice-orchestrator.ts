/**
 * Desktop Voice Chat orchestrator:
 * - Target session discovery: Follow active workspace tab (`session.tabs.list`) OR lock Bot chat (`bots.roster`/`bots.chats`, excluding `bot-group-*`).
 * - Adaptive `agentSession.history` poller (300ms active / 1.5s idle) -> speech-text-cleaner -> DesktopAudioPlayer.
 * - Cross-device echo guard: pause hands-free VAD during playback + 700ms cooldown + 500ms fast noise recalibration;
 *   in `both` mode, mute desktop hands-free VAD for `Math.ceil(bytes / 6000) * 1000 + 800` ms whenever a phone calls `/tts`.
 * - Tap-to-record (default, no hold-to-talk) + Hands-free auto VAD -> 48k .m4a (fallback .wav) -> attachment upload + 200ms settle + `agentSession.send`.
 */
import {
  clampSpeechRate,
  DesktopAudioPlayer,
  resolveMediaBinary,
  type PlaybackTransition
} from './desktop-audio-player'
import {
  DesktopMicRecorder,
  listDirectShowMicrophones,
  pickPreferredMicrophone,
  type MicRecorderDriver
} from './desktop-mic-recorder'
import { DEFAULT_EDGE_VOICE } from './edge-tts-protocol'
import {
  extractRootAssistantMessages,
  isGroupBotSessionId,
  OrcaPipeRpcClient,
  type AgentJournalCursor,
  type AgentSessionHistoryPage,
  type OrcaPipeRpcTransport
} from './orca-pipe-rpc'
import type {
  CaptureMode,
  DiagLogEntry,
  MicDeviceInfo,
  MicTestResult,
  PlaybackRoute,
  RpcConnectionState,
  SessionTargetOption,
  TargetMode,
  VadSensitivity,
  VoicePhase,
  VoiceStatusSnapshot
} from './protocol'
import { StreamingSentenceSplitter } from './speech-text-cleaner'
import {
  MicSilenceWatchdog,
  normalizeRecorderDbToMeterRatio,
  VoiceActivityDetector,
  type PcmFrameFeatures
} from './voice-vad'

export const POLL_ACTIVE_MS = 300
export const POLL_IDLE_MS = 1_500
export const POST_PLAYBACK_COOLDOWN_MS = 700
export const POST_COOLDOWN_CALIBRATION_MS = 500
const ACTIVE_BOOST_WINDOW_MS = 20_000
const ACTIVE_TAB_SYNC_INTERVAL_MS = 3_000
const MAX_DIAG_ENTRIES = 80
const METER_PUSH_INTERVAL_MS = 220

export function computeCrossDeviceMuteMs(audioBytes: number): number {
  const bytes = Math.max(0, Number.isFinite(audioBytes) ? audioBytes : 0)
  return Math.ceil(bytes / 6000) * 1000 + 800
}

export type VoiceConfig = {
  defaultVoice: string
  speechRate: number
  proxyUrl: string
  playbackRoute: PlaybackRoute
  captureMode: CaptureMode
  vadSensitivity: VadSensitivity
  silenceTimeoutMs: number
  micDevice: string
  autoSpeak: boolean
}

export const DEFAULT_VOICE_CONFIG: VoiceConfig = {
  defaultVoice: DEFAULT_EDGE_VOICE,
  speechRate: 1,
  proxyUrl: '',
  playbackRoute: 'both',
  captureMode: 'tap',
  vadSensitivity: 'medium',
  silenceTimeoutMs: 1_300,
  micDevice: '',
  autoSpeak: true
}

export type VoiceOrchestratorOptions = {
  config?: Partial<VoiceConfig>
  rpc?: OrcaPipeRpcTransport
  player?: DesktopAudioPlayer
  recorder?: MicRecorderDriver
  discoverMicrophones?: (
    ffmpegPath?: string | null
  ) => Promise<{ ffmpegPath: string | null; devices: MicDeviceInfo[]; error: string | null }>
  resolveBinary?: (name: 'ffmpeg' | 'ffplay') => string | null
  readFocusedWorkspaceId?: () => Promise<string | null>
  now?: () => number
  log?: (message: string) => void
  onSnapshotChange?: (snapshot: VoiceStatusSnapshot) => void
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export class VoiceOrchestrator {
  private config: VoiceConfig
  private readonly rpc: OrcaPipeRpcTransport
  private readonly player: DesktopAudioPlayer
  private readonly recorder: MicRecorderDriver
  private readonly discoverMicrophones: NonNullable<VoiceOrchestratorOptions['discoverMicrophones']>
  private readonly resolveBinary: NonNullable<VoiceOrchestratorOptions['resolveBinary']>
  private readonly readFocusedWorkspaceId?: () => Promise<string | null>
  private readonly now: () => number
  private readonly logFn: (message: string) => void
  private readonly onSnapshotChange?: (snapshot: VoiceStatusSnapshot) => void

  private readonly vad: VoiceActivityDetector
  private readonly silenceWatchdog = new MicSilenceWatchdog()
  private readonly splitter = new StreamingSentenceSplitter()

  private disposed = false
  private phase: VoicePhase = 'idle'
  private targetMode: TargetMode = 'follow-active'
  private lockedSessionId: string | null = null
  private focusedWorkspaceId: string | null = null
  private activeSessionId: string | null = null
  private activeSessionLabel: string | null = null
  private availableTargets: SessionTargetOption[] = []

  private rpcState: RpcConnectionState = 'disconnected'
  private rpcError: string | null = null
  private ffmpegPath: string | null = null
  private ffplayPath: string | null = null
  private micDevices: MicDeviceInfo[] = []
  private detectedMic: MicDeviceInfo | null = null

  private micLevelRatio = 0.04
  private micRmsDb = -60
  private noiseFloorDb = -52
  private micOpeningStartedAt: number | null = null
  private micFirstFrameLatencyMs: number | null = null
  private recordingStartedAt: number | null = null
  private isManualTapRecording = false
  private lastSentSummary: string | null = null
  private micWarning: string | null = null
  private lastError: string | null = null
  private echoCooldownUntil = 0
  private crossDeviceMuteUntil = 0
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null
  private crossMuteTimer: ReturnType<typeof setTimeout> | null = null
  private recordingTickTimer: ReturnType<typeof setInterval> | null = null
  private lastMeterPushAt = 0
  private lastActiveTabSyncAt = 0

  // History polling state
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private pollInFlight = false
  private historySessionId: string | null = null
  private historyCursor: AgentJournalCursor | null = null
  private historyFence: number | null = null
  private activePollBoostUntil = 0
  private currentAssistantItemId: string | null = null
  private sentenceIndexByItem = new Map<string, number>()
  private baselineItemText = new Map<string, string>()

  private readonly diagnostics: DiagLogEntry[] = []

  constructor(options: VoiceOrchestratorOptions = {}) {
    this.config = { ...DEFAULT_VOICE_CONFIG, ...options.config }
    this.now = options.now ?? (() => Date.now())
    this.logFn = options.log ?? (() => {})
    this.onSnapshotChange = options.onSnapshotChange
    this.readFocusedWorkspaceId = options.readFocusedWorkspaceId
    this.discoverMicrophones = options.discoverMicrophones ?? listDirectShowMicrophones
    this.resolveBinary = options.resolveBinary ?? resolveMediaBinary

    this.rpc = options.rpc ?? new OrcaPipeRpcClient({ log: (m) => this.recordLog('info', 'rpc', m) })
    this.player =
      options.player ??
      new DesktopAudioPlayer({
        log: (m) => this.recordLog('info', 'player', m),
        onStateChange: ({ playing, transition, reason }) =>
          this.handlePlaybackStateChange(playing, reason, transition),
        onError: (msg) => this.surfaceError('player', msg)
      })
    this.recorder =
      options.recorder ??
      new DesktopMicRecorder({
        log: (m) => this.recordLog('info', 'mic', m)
      })

    this.vad = new VoiceActivityDetector({
      sensitivity: this.config.vadSensitivity,
      silenceTimeoutMs: this.config.silenceTimeoutMs
    })
  }

  private recordLog(level: DiagLogEntry['level'], scope: string, message: string): void {
    const entry: DiagLogEntry = {
      at: this.now(),
      level,
      scope,
      message: message.slice(0, 400)
    }
    this.diagnostics.push(entry)
    while (this.diagnostics.length > MAX_DIAG_ENTRIES) {
      this.diagnostics.shift()
    }
    this.logFn(`[${scope}] ${message}`)
  }

  private surfaceError(scope: string, message: string): void {
    this.lastError = message
    this.recordLog('error', scope, message)
    this.emitSnapshot()
  }

  clearLogs(): VoiceStatusSnapshot {
    this.diagnostics.length = 0
    this.lastError = null
    this.emitSnapshot()
    return this.snapshot()
  }

  snapshot(): VoiceStatusSnapshot {
    const currentNow = this.now()
    const echoCooldownRemainingMs = Math.max(0, this.echoCooldownUntil - currentNow)
    const crossDeviceMuteRemainingMs = Math.max(0, this.crossDeviceMuteUntil - currentNow)
    const recordingElapsedSec =
      this.recordingStartedAt !== null
        ? Math.max(0, Math.floor((currentNow - this.recordingStartedAt) / 1000))
        : 0

    return {
      phase: this.computeEffectivePhase(currentNow),
      playbackRoute: this.config.playbackRoute,
      captureMode: this.config.captureMode,
      vadSensitivity: this.config.vadSensitivity,
      silenceTimeoutMs: this.config.silenceTimeoutMs,
      autoSpeak: this.config.autoSpeak,
      defaultVoice: this.config.defaultVoice,
      speechRate: this.config.speechRate,
      micDeviceSetting: this.config.micDevice,
      targetMode: this.targetMode,
      lockedSessionId: this.lockedSessionId,
      activeSessionId: this.activeSessionId,
      activeSessionLabel: this.activeSessionLabel,
      availableTargets: [...this.availableTargets],
      rpcState: this.rpcState,
      rpcEndpoint: this.rpc.getEndpoint(),
      rpcError: this.rpcError,
      ffmpegPath: this.ffmpegPath,
      ffplayPath: this.ffplayPath,
      detectedMic: this.detectedMic,
      micDevices: [...this.micDevices],
      micLevelRatio: Math.round(this.micLevelRatio * 1000) / 1000,
      micRmsDb: Math.round(this.micRmsDb * 10) / 10,
      noiseFloorDb: Math.round(this.noiseFloorDb * 10) / 10,
      recordingStartedAt: this.recordingStartedAt,
      recordingElapsedSec,
      micFirstFrameLatencyMs: this.micFirstFrameLatencyMs ?? this.recorder.getFirstFrameLatencyMs(),
      lastMicStderr: this.recorder.getLastStderr(),
      speakingQueueLength: this.player.getQueueLength(),
      speakingBackend: this.player.getActiveBackend(),
      canReplayLast: this.player.getLastReplyText() !== null,
      lastSpokenPreview: this.player.getLastSpokenPreview(),
      lastSentSummary: this.lastSentSummary,
      micWarning: this.micWarning,
      lastError: this.lastError,
      echoCooldownRemainingMs,
      crossDeviceMuteRemainingMs,
      diagnostics: [...this.diagnostics]
    }
  }

  private computeEffectivePhase(nowMs: number): VoicePhase {
    if (this.phase === 'starting' || this.phase === 'recording' || this.phase === 'uploading') {
      return this.phase
    }
    if (this.player.isPlaying()) {
      return 'speaking'
    }
    if (nowMs < this.echoCooldownUntil || nowMs < this.crossDeviceMuteUntil) {
      return 'cooldown'
    }
    return this.phase
  }

  private emitSnapshot(): void {
    if (this.disposed) {
      return
    }
    try {
      this.onSnapshotChange?.(this.snapshot())
    } catch {
      // ignore listener errors
    }
  }

  /** Runs asynchronously after activate() resolves so plugin startup stays well under 10s. */
  async initializeAsync(): Promise<void> {
    if (this.disposed) {
      return
    }
    try {
      this.ffmpegPath = this.resolveBinary('ffmpeg')
      this.ffplayPath = this.resolveBinary('ffplay')
      this.player.setFfplayPath(this.ffplayPath)
      if (this.recorder instanceof DesktopMicRecorder) {
        this.recorder.setFfmpegPath(this.ffmpegPath)
      }
      this.recordLog(
        'info',
        'init',
        `binaries ffmpeg=${this.ffmpegPath ?? 'missing'} ffplay=${this.ffplayPath ?? 'missing'}`
      )

      const probe = await this.discoverMicrophones(this.ffmpegPath)
      if (this.disposed) {
        return
      }
      if (probe.ffmpegPath && !this.ffmpegPath) {
        this.ffmpegPath = probe.ffmpegPath
        if (this.recorder instanceof DesktopMicRecorder) {
          this.recorder.setFfmpegPath(probe.ffmpegPath)
        }
      }
      this.micDevices = probe.devices
      this.detectedMic = pickPreferredMicrophone(probe.devices, this.config.micDevice)
      if (this.detectedMic) {
        this.recordLog(
          'info',
          'mic',
          `selected mic="${this.detectedMic.friendlyName}" spec="${this.detectedMic.captureSpecifier}" ascii=${this.detectedMic.isAsciiAlternative}`
        )
      } else if (probe.error) {
        this.recordLog('warn', 'mic', probe.error)
      }

      if (this.readFocusedWorkspaceId) {
        const wsId = await this.readFocusedWorkspaceId().catch(() => null)
        if (wsId) {
          this.focusedWorkspaceId = wsId
        }
      }

      await this.refreshTargets()
      if (this.disposed) {
        return
      }

      if (this.config.captureMode === 'hands-free') {
        await this.ensureHandsFreeMonitoring()
      }

      this.scheduleNextPoll(250)
      this.emitSnapshot()
    } catch (err) {
      this.surfaceError('init', `初始化失败: ${errorMessage(err)}`)
    }
  }

  shouldSpeakOnDesktop(): boolean {
    return (
      this.config.autoSpeak &&
      (this.config.playbackRoute === 'desktop' || this.config.playbackRoute === 'both')
    )
  }

  isHandsFreeMuted(nowMs = this.now()): boolean {
    return (
      this.player.isPlaying() ||
      nowMs < this.echoCooldownUntil ||
      nowMs < this.crossDeviceMuteUntil
    )
  }

  /** Called by HTTP bridge whenever a LAN phone receives synthesized audio from `/tts`. */
  notifyPhoneTtsServed(audioBytes: number): void {
    if (this.disposed || this.config.playbackRoute !== 'both') {
      return
    }
    const muteMs = computeCrossDeviceMuteMs(audioBytes)
    const nowMs = this.now()
    this.crossDeviceMuteUntil = Math.max(this.crossDeviceMuteUntil, nowMs + muteMs)
    this.recordLog(
      'info',
      'echo-guard',
      `phone /tts served ${audioBytes}B -> muting desktop hands-free VAD for ${muteMs}ms`
    )

    // Discard in-progress hands-free capture (never interrupt manual tap recording!).
    if (this.phase === 'recording' && !this.isManualTapRecording) {
      this.recorder.discardCapture()
      this.vad.reset(false)
      this.stopRecordingTimer()
      this.recordingStartedAt = null
      this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'idle'
    } else if (!this.isManualTapRecording) {
      this.vad.reset(false)
    }

    if (this.crossMuteTimer) {
      clearTimeout(this.crossMuteTimer)
    }
    const delay = Math.max(20, this.crossDeviceMuteUntil - nowMs)
    this.crossMuteTimer = setTimeout(() => {
      this.crossMuteTimer = null
      if (!this.disposed) {
        this.vad.beginFastNoiseCalibration(POST_COOLDOWN_CALIBRATION_MS)
        this.emitSnapshot()
      }
    }, delay)
    this.crossMuteTimer.unref?.()
    this.emitSnapshot()
  }

  handlePlaybackStateChange(
    playing: boolean,
    reason: string,
    transition: PlaybackTransition = playing ? 'started' : 'ended'
  ): void {
    if (this.disposed) {
      return
    }
    if (transition === 'queue_updated') {
      // Enqueueing sentences only updates queue length; never treat it as playback ending!
      this.emitSnapshot()
      return
    }
    if (playing || transition === 'started') {
      // Pause hands-free VAD during desktop speaker playback (never cancel manual tap recording).
      if (this.phase === 'recording' && !this.isManualTapRecording) {
        this.recorder.discardCapture()
        this.stopRecordingTimer()
        this.recordingStartedAt = null
        this.phase = 'armed'
      }
      this.vad.reset(false)
      this.emitSnapshot()
      return
    }

    // Genuine playback end (playing transitioned true -> false): apply 700ms cooldown + 500ms noise recalibration.
    const nowMs = this.now()
    this.echoCooldownUntil = Math.max(this.echoCooldownUntil, nowMs + POST_PLAYBACK_COOLDOWN_MS)
    this.recordLog(
      'info',
      'echo-guard',
      `desktop playback ended (${reason}) -> ${POST_PLAYBACK_COOLDOWN_MS}ms cooldown + ${POST_COOLDOWN_CALIBRATION_MS}ms noise calibration`
    )
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer)
    }
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null
      if (!this.disposed) {
        this.vad.beginFastNoiseCalibration(POST_COOLDOWN_CALIBRATION_MS)
        this.emitSnapshot()
      }
    }, POST_PLAYBACK_COOLDOWN_MS)
    this.cooldownTimer.unref?.()
    this.emitSnapshot()
  }

  async updateConfig(patch: Partial<VoiceConfig>): Promise<VoiceStatusSnapshot> {
    const prevMode = this.config.captureMode
    const prevMic = this.config.micDevice
    const prevRoute = this.config.playbackRoute

    this.config = {
      defaultVoice:
        patch.defaultVoice !== undefined
          ? patch.defaultVoice.trim() || DEFAULT_EDGE_VOICE
          : this.config.defaultVoice,
      speechRate:
        patch.speechRate !== undefined ? clampSpeechRate(patch.speechRate) : this.config.speechRate,
      proxyUrl: patch.proxyUrl !== undefined ? patch.proxyUrl.trim() : this.config.proxyUrl,
      playbackRoute: patch.playbackRoute ?? this.config.playbackRoute,
      captureMode: patch.captureMode ?? this.config.captureMode,
      vadSensitivity: patch.vadSensitivity ?? this.config.vadSensitivity,
      silenceTimeoutMs:
        patch.silenceTimeoutMs !== undefined
          ? Math.min(4000, Math.max(500, Math.round(patch.silenceTimeoutMs)))
          : this.config.silenceTimeoutMs,
      micDevice: patch.micDevice !== undefined ? patch.micDevice.trim() : this.config.micDevice,
      autoSpeak: patch.autoSpeak ?? this.config.autoSpeak
    }

    this.vad.updateConfig({
      sensitivity: this.config.vadSensitivity,
      silenceTimeoutMs: this.config.silenceTimeoutMs
    })

    if (this.config.micDevice !== prevMic) {
      this.detectedMic = pickPreferredMicrophone(this.micDevices, this.config.micDevice)
      if (this.recorder.isMonitoring() && !this.isManualTapRecording) {
        this.recorder.stopMonitoring()
      }
    }

    if (this.config.playbackRoute !== prevRoute) {
      this.recordLog('info', 'route', `playbackRoute changed: ${prevRoute} -> ${this.config.playbackRoute}`)
      if (!this.shouldSpeakOnDesktop()) {
        this.player.stopAll('route_phone_only')
      }
    }

    if (this.config.captureMode !== prevMode) {
      this.recordLog('info', 'mode', `captureMode changed: ${prevMode} -> ${this.config.captureMode}`)
      if (this.config.captureMode === 'hands-free') {
        await this.ensureHandsFreeMonitoring()
      } else {
        // Switching back to tap mode stops idle continuous monitoring if not actively recording.
        if (!this.isManualTapRecording) {
          this.recorder.stopMonitoring()
          this.vad.reset(false)
          this.stopRecordingTimer()
          this.recordingStartedAt = null
          this.phase = 'idle'
        }
      }
    } else if (this.config.captureMode === 'hands-free' && !this.recorder.isMonitoring()) {
      await this.ensureHandsFreeMonitoring()
    }

    this.emitSnapshot()
    return this.snapshot()
  }

  cyclePlaybackRoute(): PlaybackRoute {
    const order: PlaybackRoute[] = ['both', 'desktop', 'phone']
    const idx = order.indexOf(this.config.playbackRoute)
    const next = order[(idx + 1) % order.length]!
    void this.updateConfig({ playbackRoute: next })
    return next
  }

  onWorkspaceChanged(workspaceId: string | null): void {
    this.focusedWorkspaceId = workspaceId
    if (this.targetMode === 'follow-active') {
      void this.refreshTargets()
    }
  }

  async setTarget(targetMode: TargetMode, sessionId?: string | null): Promise<VoiceStatusSnapshot> {
    this.targetMode = targetMode
    this.lockedSessionId =
      targetMode === 'locked-bot' && sessionId && !isGroupBotSessionId(sessionId) ? sessionId : null
    await this.refreshTargets()
    this.emitSnapshot()
    return this.snapshot()
  }

  async refreshTargets(): Promise<VoiceStatusSnapshot> {
    if (this.disposed) {
      return this.snapshot()
    }
    const targets: SessionTargetOption[] = []
    let activeTabTarget: SessionTargetOption | null = null
    let rpcReached = false
    let latestRpcError: string | null = null

    // 1. Discover focused workspace active agent-session tab.
    if (this.focusedWorkspaceId) {
      try {
        const tabs = await this.rpc.listSessionTabs(this.focusedWorkspaceId)
        rpcReached = true
        const chatTabs = tabs.filter(
          (t) =>
            t.type === 'agent-session' &&
            typeof t.sessionId === 'string' &&
            t.sessionId.length > 0 &&
            !isGroupBotSessionId(t.sessionId)
        )
        const picked = chatTabs.find((t) => t.isActive) ?? chatTabs[0] ?? null
        if (picked && picked.sessionId) {
          activeTabTarget = {
            sessionId: picked.sessionId,
            label: `当前标签: ${picked.title || picked.agent || picked.sessionId.slice(0, 12)}`,
            kind: 'active-tab'
          }
          targets.push(activeTabTarget)
        }
      } catch (err) {
        latestRpcError = errorMessage(err)
      }
    }

    // 2. Discover Bot chats via bots.roster + bots.chats (filtering out bot-group-*).
    try {
      const bots = await this.rpc.listBotsRoster()
      rpcReached = true
      for (const bot of bots.slice(0, 12)) {
        try {
          const { chats } = await this.rpc.listBotChats(bot.id)
          for (const chat of chats.slice(0, 6)) {
            if (!chat.id || isGroupBotSessionId(chat.id)) {
              continue
            }
            if (targets.some((t) => t.sessionId === chat.id)) {
              continue
            }
            const titlePart = chat.title?.trim() || (chat.home ? '主会话' : chat.id.slice(0, 10))
            targets.push({
              sessionId: chat.id,
              label: `${bot.name} · ${titlePart}`,
              kind: 'bot-chat',
              botId: bot.id,
              botName: bot.name,
              isHome: chat.home
            })
          }
        } catch (err) {
          this.recordLog('warn', 'targets', `bots.chats(${bot.name}) failed: ${errorMessage(err)}`)
        }
      }
    } catch (err) {
      latestRpcError = latestRpcError ?? errorMessage(err)
    }

    if (rpcReached) {
      this.rpcState = 'connected'
      this.rpcError = null
    } else if (latestRpcError) {
      this.rpcState = latestRpcError.includes('ORCA_USER_DATA_PATH') ? 'unavailable' : 'disconnected'
      this.rpcError = latestRpcError
    }

    this.availableTargets = targets

    let resolvedId: string | null = null
    let resolvedLabel: string | null = null
    if (this.targetMode === 'locked-bot' && this.lockedSessionId) {
      const found = targets.find((t) => t.sessionId === this.lockedSessionId)
      resolvedId = this.lockedSessionId
      resolvedLabel = found?.label ?? `锁定会话 ${this.lockedSessionId.slice(0, 12)}`
    } else if (activeTabTarget) {
      resolvedId = activeTabTarget.sessionId
      resolvedLabel = activeTabTarget.label
    } else if (targets.length > 0) {
      const homeBot = targets.find((t) => t.isHome) ?? targets[0]!
      resolvedId = homeBot.sessionId
      resolvedLabel = `${homeBot.label} (自动回退)`
    }

    if (resolvedId !== this.activeSessionId) {
      this.activeSessionId = resolvedId
      this.activeSessionLabel = resolvedLabel
      this.resetHistoryTracking()
      if (resolvedId) {
        this.recordLog('info', 'target', `target session -> ${resolvedLabel} (${resolvedId})`)
        this.scheduleNextPoll(50)
      }
    } else {
      this.activeSessionLabel = resolvedLabel
    }

    this.emitSnapshot()
    return this.snapshot()
  }

  private resetHistoryTracking(): void {
    this.historySessionId = null
    this.historyCursor = null
    this.historyFence = null
    this.currentAssistantItemId = null
    this.sentenceIndexByItem.clear()
    this.baselineItemText.clear()
    this.splitter.reset()
  }

  /**
   * Tap-to-record primary action (NEVER hold-to-talk):
   * - If idle/armed/speaking/cooldown: immediately interrupts playback (barge-in), clears cross-device mute for manual capture, starts recording.
   * - If already recording: stops capture, encodes .m4a/.wav, uploads attachment, sends `听原声：\n<path>`.
   */
  async toggleCapture(): Promise<VoiceStatusSnapshot> {
    if (this.disposed) {
      return this.snapshot()
    }
    if (this.phase === 'uploading') {
      return this.snapshot()
    }

    if (this.phase === 'starting') {
      const waitedMs =
        this.micOpeningStartedAt !== null ? Math.max(0, this.now() - this.micOpeningStartedAt) : 0
      const stderr = this.recorder.getLastStderr()
      this.recorder.discardCapture()
      if (this.config.captureMode === 'tap') {
        this.recorder.stopMonitoring()
      }
      this.micOpeningStartedAt = null
      this.recordingStartedAt = null
      this.isManualTapRecording = false
      this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'idle'
      const msg = stderr
        ? `麦克风采集异常（等待 ${waitedMs}ms）：${stderr}`
        : `麦克风启动中未采集到音频（已等待 ${waitedMs}ms，设备冷启动约需 1 秒），请等待状态变为「录音中」后再停止`
      this.surfaceError('capture', msg)
      return this.snapshot()
    }

    if (this.phase === 'recording') {
      await this.commitCurrentCapture(0)
      return this.snapshot()
    }

    // Manual tap immediately interrupts playback and bypasses cross-device mute!
    if (this.player.isPlaying()) {
      this.player.stopAll('manual_barge_in')
    }
    this.echoCooldownUntil = 0
    this.crossDeviceMuteUntil = 0
    this.lastError = null
    this.micWarning = null

    const device = await this.ensureDetectedMic()
    if (!device) {
      this.surfaceError('mic', '未检测到可用麦克风设备，请在设置中指定设备或安装 ffmpeg')
      return this.snapshot()
    }

    try {
      const alreadyStreaming = this.recorder.isMonitoring() && this.recorder.hasFirstFrame()
      if (!this.recorder.isMonitoring()) {
        await this.recorder.startMonitoring(device, {
          onFrame: (features, dur) => this.handleMicFrame(features, dur),
          onError: (msg) => this.handleMicError(msg)
        })
      }
      this.silenceWatchdog.reset()
      this.vad.forceBeginSpeaking()
      this.isManualTapRecording = true
      this.recorder.beginCapture(alreadyStreaming && this.config.captureMode === 'hands-free')
      if (alreadyStreaming) {
        this.micOpeningStartedAt = null
        this.micFirstFrameLatencyMs = 0
        this.recordingStartedAt = this.now()
        this.phase = 'recording'
        this.startRecordingTimer()
        this.recordLog('info', 'capture', `manual tap recording started on "${device.friendlyName}" (warm)`)
      } else {
        this.micOpeningStartedAt = this.now()
        this.recordingStartedAt = null
        this.phase = 'starting'
        this.recordLog('info', 'capture', `opening mic "${device.friendlyName}" (waiting for first PCM frame)`)
      }
      this.emitSnapshot()
    } catch (err) {
      this.isManualTapRecording = false
      this.micOpeningStartedAt = null
      this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'error'
      this.surfaceError('capture', `启动录音失败: ${errorMessage(err)}`)
    }
    return this.snapshot()
  }

  /** Cancel active recording without sending, OR interrupt desktop speaker playback. */
  async cancelOrStop(): Promise<VoiceStatusSnapshot> {
    if (this.disposed) {
      return this.snapshot()
    }
    let acted = false
    if (this.phase === 'starting' || this.phase === 'recording') {
      this.recorder.discardCapture()
      this.vad.reset(false)
      this.stopRecordingTimer()
      this.micOpeningStartedAt = null
      this.recordingStartedAt = null
      this.isManualTapRecording = false
      if (this.config.captureMode === 'tap') {
        this.recorder.stopMonitoring()
        this.phase = 'idle'
      } else {
        this.phase = 'armed'
      }
      this.recordLog('info', 'capture', 'recording cancelled by user')
      acted = true
    }
    if (this.player.isPlaying() || this.player.getQueueLength() > 0) {
      this.player.stopAll('user_cancelled')
      this.recordLog('info', 'player', 'desktop playback interrupted by user')
      acted = true
    }
    if (acted) {
      this.emitSnapshot()
    }
    return this.snapshot()
  }

  replayLast(): VoiceStatusSnapshot {
    const ok = this.player.replayLast({
      voice: this.config.defaultVoice,
      rate: this.config.speechRate,
      proxyUrl: this.config.proxyUrl
    })
    if (!ok) {
      this.surfaceError('player', '暂无可重播的上一条助手回复')
    } else {
      this.lastError = null
      this.recordLog('info', 'player', 'replaying last assistant reply')
      this.emitSnapshot()
    }
    return this.snapshot()
  }

  async playTestMp3(mp3: Buffer): Promise<void> {
    await this.player.playPreSynthesizedMp3(mp3, this.config.speechRate)
  }

  async testMicrophone(durationMs = 1_800): Promise<MicTestResult> {
    const device = await this.ensureDetectedMic()
    if (!device) {
      return {
        ok: false,
        deviceName: null,
        captureSpecifier: null,
        durationMs: 0,
        frames: 0,
        peakDb: -60,
        avgRmsDb: -60,
        avgVoiceBandDb: -60,
        allZero: true,
        error: '未检测到可用麦克风设备'
      }
    }
    const wasHandsFree = this.config.captureMode === 'hands-free' && this.recorder.isMonitoring()
    if (wasHandsFree) {
      this.recorder.stopMonitoring()
    }
    try {
      const res = await this.recorder.testMicrophone(device, durationMs)
      this.recordLog(
        res.ok ? 'info' : 'warn',
        'mic-test',
        res.ok
          ? `mic OK frames=${res.frames} peak=${res.peakDb}dB avg=${res.avgRmsDb}dB voice=${res.avgVoiceBandDb}dB allZero=${res.allZero}`
          : `mic test failed: ${res.error ?? 'unknown'}`
      )
      if (!res.ok && res.error) {
        this.lastError = `测麦失败: ${res.error}`
      } else if (res.allZero) {
        this.micWarning = '测麦采集到全静音数据，请检查系统麦克风静音开关或权限。'
      } else {
        this.micWarning = null
      }
      this.emitSnapshot()
      return res
    } finally {
      if (wasHandsFree && !this.disposed) {
        await this.ensureHandsFreeMonitoring()
      }
    }
  }

  private async ensureDetectedMic(): Promise<MicDeviceInfo | null> {
    if (this.detectedMic) {
      return this.detectedMic
    }
    const probe = await this.discoverMicrophones(this.ffmpegPath)
    if (probe.ffmpegPath && !this.ffmpegPath) {
      this.ffmpegPath = probe.ffmpegPath
      if (this.recorder instanceof DesktopMicRecorder) {
        this.recorder.setFfmpegPath(probe.ffmpegPath)
      }
    }
    this.micDevices = probe.devices
    this.detectedMic = pickPreferredMicrophone(probe.devices, this.config.micDevice)
    return this.detectedMic
  }

  private async ensureHandsFreeMonitoring(): Promise<void> {
    if (this.disposed || this.config.captureMode !== 'hands-free') {
      return
    }
    if (this.recorder.isMonitoring()) {
      if (this.phase === 'idle') {
        this.phase = 'armed'
      }
      return
    }
    const device = await this.ensureDetectedMic()
    if (!device) {
      this.surfaceError('mic', '免提模式无法开启：未检测到可用麦克风')
      return
    }
    try {
      this.silenceWatchdog.reset()
      this.vad.reset(true)
      await this.recorder.startMonitoring(device, {
        onFrame: (features, dur) => this.handleMicFrame(features, dur),
        onError: (msg) => this.handleMicError(msg)
      })
      this.phase = 'armed'
      this.recordLog('info', 'hands-free', `monitoring armed on "${device.friendlyName}"`)
      this.emitSnapshot()
    } catch (err) {
      this.surfaceError('hands-free', `免提监听启动失败: ${errorMessage(err)}`)
    }
  }

  private handleMicError(message: string): void {
    this.stopRecordingTimer()
    this.recordingStartedAt = null
    this.isManualTapRecording = false
    this.phase = 'error'
    this.surfaceError('mic', message)
  }

  /** Exposed cleanly for unit tests feeding synthetic PCM frames. */
  handleMicFrame(features: PcmFrameFeatures, captureDurationMs = 0): void {
    if (this.disposed) {
      return
    }
    this.micRmsDb = features.rmsDb
    this.micLevelRatio = normalizeRecorderDbToMeterRatio(features.rmsDb)

    const watchdog = this.silenceWatchdog.feed({
      rmsDb: features.rmsDb,
      peakNorm: features.peakNorm,
      allZero: features.allZero,
      frameMs: features.frameMs
    })
    if (watchdog.newlyTriggered && watchdog.warning) {
      this.micWarning = watchdog.warning
      this.recordLog('warn', 'mic', watchdog.warning)
      this.emitSnapshot()
    } else if (!watchdog.warning && this.micWarning) {
      this.micWarning = null
      this.emitSnapshot()
    }

    // Transition 'starting' -> 'recording' on the very first real PCM frame from the microphone.
    if (this.isManualTapRecording && this.phase === 'starting') {
      const nowMs = this.now()
      const latencyMs =
        this.micOpeningStartedAt !== null ? Math.max(0, nowMs - this.micOpeningStartedAt) : 0
      this.micFirstFrameLatencyMs = latencyMs
      this.micOpeningStartedAt = null
      this.recordingStartedAt = nowMs
      this.phase = 'recording'
      this.startRecordingTimer()
      this.recordLog('info', 'capture', `mic ready (first PCM frame in ${latencyMs}ms), recording started`)
      this.emitSnapshot()
      return
    }

    // Manual tap mode never auto-commits or auto-discards on silence; user taps again to send.
    if (this.isManualTapRecording) {
      const t = this.now()
      if (t - this.lastMeterPushAt >= METER_PUSH_INTERVAL_MS) {
        this.lastMeterPushAt = t
        this.emitSnapshot()
      }
      return
    }

    // Hands-free VAD gating.
    if (this.config.captureMode === 'hands-free' && this.phase !== 'uploading') {
      const nowMs = this.now()
      if (this.isHandsFreeMuted(nowMs)) {
        return
      }
      const decision = this.vad.feed({
        rmsDb: features.rmsDb,
        voiceBandDb: features.voiceBandDb,
        voiceBandRatio: features.voiceBandRatio,
        zcr: features.zcr,
        crestFactor: features.crestFactor,
        frameMs: features.frameMs,
        captureDurationMs
      })
      if ('noiseFloorDb' in decision) {
        this.noiseFloorDb = decision.noiseFloorDb
      }
      if (decision.action === 'begin_capture') {
        this.recorder.beginCapture(true)
        this.recordingStartedAt = nowMs
        this.phase = 'recording'
        this.startRecordingTimer()
        this.recordLog('info', 'vad', `speech detected (threshold=${decision.thresholdDb.toFixed(1)}dB)`)
        this.emitSnapshot()
        return
      }
      if (decision.action === 'discard') {
        this.recorder.discardCapture()
        this.stopRecordingTimer()
        this.recordingStartedAt = null
        this.phase = 'armed'
        this.recordLog('info', 'vad', `discarded utterance (${decision.reason})`)
        this.emitSnapshot()
        return
      }
      if (decision.action === 'commit') {
        this.recordLog(
          'info',
          'vad',
          `committing utterance (${decision.reason}, dur=${decision.durationMs}ms, trim=${decision.trimTrailingSilenceMs}ms)`
        )
        void this.commitCurrentCapture(decision.trimTrailingSilenceMs)
        return
      }
    }

    const t = this.now()
    if (t - this.lastMeterPushAt >= METER_PUSH_INTERVAL_MS) {
      this.lastMeterPushAt = t
      this.emitSnapshot()
    }
  }

  private async commitCurrentCapture(trimTrailingSilenceMs: number): Promise<void> {
    this.stopRecordingTimer()
    const wasManual = this.isManualTapRecording
    this.isManualTapRecording = false
    this.recordingStartedAt = null
    this.phase = 'uploading'
    this.emitSnapshot()

    try {
      const captured = await this.recorder.finishCapture({ trimTrailingSilenceMs })
      if (this.config.captureMode === 'tap') {
        this.recorder.stopMonitoring()
      }
      if (!captured.ok) {
        if (captured.error === 'empty_capture') {
          const stderr = captured.detailStderr || this.recorder.getLastStderr()
          const waitedMs = captured.waitedMs ?? 0
          const msg = stderr
            ? `麦克风采集异常（未收到音频）：${stderr}`
            : `麦克风启动中未采集到音频（首包等待 ${waitedMs}ms），请等待状态变为「录音中」后再停止`
          this.recordLog('warn', 'capture', `recording skipped: empty_capture (waited=${waitedMs}ms stderr=${stderr ?? 'none'})`)
          if (wasManual) {
            this.lastError = msg
          }
        } else if (captured.error === 'too_short') {
          this.recordLog('warn', 'capture', 'recording skipped: too_short')
          if (wasManual) {
            this.lastError = '录音时间过短（不足 0.3 秒），未发送'
          }
        } else {
          this.surfaceError('capture', `录音封装失败: ${captured.error}`)
        }
        this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'idle'
        this.emitSnapshot()
        return
      }

      if (!this.activeSessionId) {
        await this.refreshTargets()
      }
      const targetSessionId = this.activeSessionId
      if (!targetSessionId) {
        this.surfaceError('send', '未找到可发送的目标会话，请在面板选择或打开一个 Orca 对话标签')
        this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'idle'
        this.emitSnapshot()
        return
      }
      if (isGroupBotSessionId(targetSessionId)) {
        this.surfaceError('send', '群聊会话 (bot-group-*) 不支持 agentSession.send，请切换到单聊会话')
        this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'idle'
        this.emitSnapshot()
        return
      }

      this.recordLog(
        'info',
        'upload',
        `uploading ${captured.fileName} (${captured.buffer.length}B, ${(captured.durationMs / 1000).toFixed(1)}s ${captured.format.toUpperCase()})`
      )
      const committed = await this.rpc.uploadAttachment(
        targetSessionId,
        captured.fileName,
        captured.buffer
      )
      await this.rpc.sendAudioPrompt({
        sessionId: targetSessionId,
        committedPath: committed.path,
        durationMs: captured.durationMs,
        byteLength: committed.byteLength ?? captured.buffer.length,
        expectedRuntimeFence: this.historyFence
      })
      this.activePollBoostUntil = this.now() + ACTIVE_BOOST_WINDOW_MS
      this.lastSentSummary = `${(captured.durationMs / 1000).toFixed(1)}s ${captured.format.toUpperCase()} (${Math.round(captured.buffer.length / 1024)} KiB)`
      this.lastError = null
      this.recordLog('info', 'send', `delivered raw audio to ${targetSessionId}: ${committed.path}`)
      this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'idle'
      this.emitSnapshot()
      this.scheduleNextPoll(POLL_ACTIVE_MS)
    } catch (err) {
      this.phase = this.config.captureMode === 'hands-free' ? 'armed' : 'idle'
      this.surfaceError('send', `发送原声失败: ${errorMessage(err)}`)
    }
  }

  private startRecordingTimer(): void {
    this.stopRecordingTimer()
    this.recordingTickTimer = setInterval(() => {
      if (!this.disposed && this.phase === 'recording') {
        this.emitSnapshot()
      }
    }, 1_000)
    this.recordingTickTimer.unref?.()
  }

  private stopRecordingTimer(): void {
    if (this.recordingTickTimer) {
      clearInterval(this.recordingTickTimer)
      this.recordingTickTimer = null
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.disposed) {
      return
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      void this.pollHistoryOnce()
    }, delayMs)
    this.pollTimer.unref?.()
  }

  /** Exposed for deterministic unit testing of tail->after baseline & streaming playback. */
  async pollHistoryOnce(): Promise<void> {
    if (this.disposed || this.pollInFlight) {
      return
    }
    this.pollInFlight = true
    let nextDelay = POLL_IDLE_MS
    try {
      // Periodically sync active tab within the same workspace when following active tab.
      if (
        this.targetMode === 'follow-active' &&
        this.focusedWorkspaceId &&
        this.now() - this.lastActiveTabSyncAt >= ACTIVE_TAB_SYNC_INTERVAL_MS
      ) {
        this.lastActiveTabSyncAt = this.now()
        try {
          const tabs = await this.rpc.listSessionTabs(this.focusedWorkspaceId)
          const chatTabs = tabs.filter(
            (t) =>
              t.type === 'agent-session' &&
              typeof t.sessionId === 'string' &&
              t.sessionId.length > 0 &&
              !isGroupBotSessionId(t.sessionId)
          )
          const picked = chatTabs.find((t) => t.isActive) ?? chatTabs[0] ?? null
          if (picked?.sessionId && picked.sessionId !== this.activeSessionId) {
            this.activeSessionId = picked.sessionId
            this.activeSessionLabel = `当前标签: ${picked.title || picked.agent || picked.sessionId.slice(0, 12)}`
            this.resetHistoryTracking()
            this.recordLog(
              'info',
              'target',
              `active tab switched -> ${this.activeSessionLabel} (${picked.sessionId})`
            )
            this.emitSnapshot()
          }
        } catch {
          // ignore transient tab sync failures; history poll handles RPC status
        }
      }

      const sessionId = this.activeSessionId
      if (!sessionId || this.rpcState === 'unavailable') {
        nextDelay = POLL_IDLE_MS
        return
      }

      if (this.historySessionId !== sessionId || !this.historyCursor) {
        const tailRes = await this.rpc.readSessionHistory({
          sessionId,
          direction: 'tail',
          limit: 20
        })
        const page = tailRes.page
        this.historySessionId = sessionId
        this.historyCursor = page.liveCursor ?? page.window.newest ?? page.window.nextCursor
        if (typeof page.fence === 'number') {
          this.historyFence = page.fence
        }
        // Baseline existing assistant messages so switching chats does not replay old history.
        this.baselineItemText.clear()
        const existing = extractRootAssistantMessages(page.items)
        for (const msg of existing) {
          this.baselineItemText.set(msg.itemId, msg.text)
        }
        if (existing.length > 0) {
          this.player.rememberReplyText(existing[existing.length - 1]!.text)
        }
        this.rpcState = 'connected'
        this.rpcError = null
        this.recordLog(
          'info',
          'poll',
          `baseline ready session=${sessionId.slice(0, 8)} seq=${this.historyCursor?.sequence ?? 0} existingMsgs=${existing.length}`
        )
        nextDelay = this.isSessionActive(page) ? POLL_ACTIVE_MS : POLL_IDLE_MS
        return
      }

      const afterRes = await this.rpc.readSessionHistory({
        sessionId,
        direction: 'after',
        cursor: this.historyCursor,
        limit: 40
      })
      const page = afterRes.page
      if (typeof page.fence === 'number') {
        this.historyFence = page.fence
      }
      if (!afterRes.ok) {
        // Journal reset returns a tail/hydrate page: re-baseline from its head cursor safely.
        this.historyCursor = page.liveCursor ?? page.window.newest ?? page.window.nextCursor
        this.baselineItemText.clear()
        const existing = extractRootAssistantMessages(page.items)
        for (const msg of existing) {
          this.baselineItemText.set(msg.itemId, msg.text)
        }
        if (existing.length > 0) {
          this.player.rememberReplyText(existing[existing.length - 1]!.text)
        }
        this.splitter.reset()
        this.currentAssistantItemId = null
        nextDelay = POLL_IDLE_MS
        return
      }

      // Advance `after` cursor via window.nextCursor (NOT liveCursor) so bounded pages with hasNewer never skip items!
      this.historyCursor = page.window.nextCursor ?? page.liveCursor ?? this.historyCursor
      this.rpcState = 'connected'
      this.rpcError = null

      const assistantMsgs = extractRootAssistantMessages(page.items)
      const turnRunning = page.latestTurn?.turn?.state === 'running'
      let sawNewText = false

      for (const msg of assistantMsgs) {
        const baseline = this.baselineItemText.get(msg.itemId)
        if (baseline !== undefined && msg.text === baseline) {
          continue
        }
        sawNewText = true
        this.activePollBoostUntil = this.now() + ACTIVE_BOOST_WINDOW_MS
        this.player.rememberReplyText(msg.text)

        if (this.currentAssistantItemId !== msg.itemId) {
          // Flush any trailing clause from the previous assistant item before switching.
          if (this.currentAssistantItemId) {
            const prevTrailing = this.splitter.flush()
            this.enqueueSpokenSentences(sessionId, this.currentAssistantItemId, prevTrailing)
          }
          this.currentAssistantItemId = msg.itemId
          this.splitter.reset()
          if (baseline !== undefined && msg.text.startsWith(baseline)) {
            // Advance splitter past already-baseline prefix without re-speaking it.
            this.splitter.pushFullText(baseline)
          }
        }
        this.baselineItemText.set(msg.itemId, msg.text)

        const sentences = turnRunning
          ? this.splitter.pushFullText(msg.text)
          : this.splitter.flush(msg.text)
        this.enqueueSpokenSentences(sessionId, msg.itemId, sentences)
      }

      // If a previously streaming turn just finished with no new text delta in this poll, flush trailing clause.
      if (!turnRunning && this.currentAssistantItemId) {
        const trailing = this.splitter.flush()
        this.enqueueSpokenSentences(sessionId, this.currentAssistantItemId, trailing)
        this.currentAssistantItemId = null
      }

      nextDelay = page.hasNewer
        ? 50
        : sawNewText || turnRunning || this.now() < this.activePollBoostUntil
          ? POLL_ACTIVE_MS
          : POLL_IDLE_MS
    } catch (err) {
      const msg = errorMessage(err)
      if (this.rpcError !== msg) {
        this.rpcError = msg
        this.rpcState = msg.includes('ORCA_USER_DATA_PATH') ? 'unavailable' : 'disconnected'
        this.recordLog('warn', 'poll', `history poll warning: ${msg}`)
        this.emitSnapshot()
      }
      nextDelay = POLL_IDLE_MS
    } finally {
      this.pollInFlight = false
      if (!this.disposed) {
        this.scheduleNextPoll(nextDelay)
      }
    }
  }

  private enqueueSpokenSentences(
    sessionId: string,
    itemId: string,
    sentences: readonly string[]
  ): void {
    if (sentences.length === 0) {
      return
    }
    const baseIdx = this.sentenceIndexByItem.get(itemId) ?? 0
    const speak = this.shouldSpeakOnDesktop()
    let added = 0
    if (speak) {
      for (let i = 0; i < sentences.length; i++) {
        const enqueued = this.player.enqueueSentence({
          sessionId,
          itemId,
          sentenceIndex: baseIdx + i,
          text: sentences[i]!,
          voice: this.config.defaultVoice,
          rate: this.config.speechRate,
          proxyUrl: this.config.proxyUrl
        })
        if (enqueued) {
          added += 1
        }
      }
    }
    const totalChars = sentences.reduce((sum, s) => sum + s.length, 0)
    this.recordLog(
      'info',
      'auto-speak',
      `session=${sessionId.slice(0, 8)} item=${itemId.slice(-12)} sentences=${sentences.length} enqueued=${added} chars=${totalChars} route=${this.config.playbackRoute} autoSpeak=${this.config.autoSpeak}`
    )
    this.sentenceIndexByItem.set(itemId, baseIdx + sentences.length)
  }

  private isSessionActive(page: AgentSessionHistoryPage): boolean {
    return (
      page.latestTurn?.turn?.state === 'running' || this.now() < this.activePollBoostUntil
    )
  }

  dispose(): void {
    this.disposed = true
    if (this.pollTimer) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer)
      this.cooldownTimer = null
    }
    if (this.crossMuteTimer) {
      clearTimeout(this.crossMuteTimer)
      this.crossMuteTimer = null
    }
    this.stopRecordingTimer()
    this.player.dispose()
    this.recorder.dispose()
    this.rpc.close()
  }
}
