// Shared panel <-> worker contract for LAN TTS Bridge & Desktop Voice Chat (v0.2.0).

export type BridgeState = 'running' | 'stopped' | 'conflict' | 'error'
export type PlaybackRoute = 'both' | 'desktop' | 'phone'
export type CaptureMode = 'tap' | 'hands-free'
export type VadSensitivity = 'high' | 'medium' | 'low'
export type TargetMode = 'follow-active' | 'locked-bot'
export type VoicePhase =
  | 'idle'
  | 'starting'
  | 'armed'
  | 'recording'
  | 'uploading'
  | 'speaking'
  | 'cooldown'
  | 'error'

export type RpcConnectionState = 'connected' | 'disconnected' | 'unavailable'

export type BridgeStatusSnapshot = {
  state: BridgeState
  port: number
  defaultVoice: string
  proxyUrl: string
  lanUrls: string[]
  totalRequests: number
  successCount: number
  errorCount: number
  lastError: string | null
  lastRoute: string | null
  lastLatencyMs: number | null
  lastSuccessAt: number | null
}

export type SessionTargetOption = {
  sessionId: string
  label: string
  kind: 'active-tab' | 'bot-chat'
  botId?: string
  botName?: string
  isHome?: boolean
}

export type MicDeviceInfo = {
  friendlyName: string
  alternativeName: string | null
  captureSpecifier: string
  isAsciiAlternative: boolean
}

export type DiagLogEntry = {
  at: number
  level: 'info' | 'warn' | 'error'
  scope: string
  message: string
}

export type VoiceStatusSnapshot = {
  phase: VoicePhase
  playbackRoute: PlaybackRoute
  captureMode: CaptureMode
  vadSensitivity: VadSensitivity
  silenceTimeoutMs: number
  autoSpeak: boolean
  defaultVoice: string
  speechRate: number
  micDeviceSetting: string
  targetMode: TargetMode
  lockedSessionId: string | null
  activeSessionId: string | null
  activeSessionLabel: string | null
  availableTargets: SessionTargetOption[]
  rpcState: RpcConnectionState
  rpcEndpoint: string | null
  rpcError: string | null
  ffmpegPath: string | null
  ffplayPath: string | null
  detectedMic: MicDeviceInfo | null
  micDevices: MicDeviceInfo[]
  micLevelRatio: number
  micRmsDb: number
  noiseFloorDb: number
  recordingStartedAt: number | null
  recordingElapsedSec: number
  micFirstFrameLatencyMs: number | null
  lastMicStderr: string | null
  speakingQueueLength: number
  speakingBackend: 'ffplay' | 'powershell' | null
  canReplayLast: boolean
  lastSpokenPreview: string | null
  lastSentSummary: string | null
  micWarning: string | null
  lastError: string | null
  echoCooldownRemainingMs: number
  crossDeviceMuteRemainingMs: number
  diagnostics: DiagLogEntry[]
}

export type PluginFullSnapshot = {
  bridge: BridgeStatusSnapshot
  voice: VoiceStatusSnapshot
}

export type TestSynthesisInput = {
  text?: string
  voice?: string
  playOnDesktop?: boolean
}

export type TestSynthesisResult = {
  ok: boolean
  bytes: number
  latencyMs: number
  voice: string
  route: string | null
  mp3HeaderHex: string | null
  playedOnDesktop?: boolean
  error: string | null
}

export type MicTestResult = {
  ok: boolean
  deviceName: string | null
  captureSpecifier: string | null
  durationMs: number
  frames: number
  peakDb: number
  avgRmsDb: number
  avgVoiceBandDb: number
  allZero: boolean
  error: string | null
}

export type VoiceUpdateSettingsInput = {
  playbackRoute?: PlaybackRoute
  captureMode?: CaptureMode
  vadSensitivity?: VadSensitivity
  silenceTimeoutMs?: number
  autoSpeak?: boolean
  defaultVoice?: string
  speechRate?: number
  micDevice?: string
}

export type VoiceSetTargetInput = {
  targetMode: TargetMode
  sessionId?: string | null
}

declare module 'orca' {
  interface PluginRequests {
    'tts.getStatus': { output: BridgeStatusSnapshot }
    'tts.start': { output: BridgeStatusSnapshot }
    'tts.stop': { output: BridgeStatusSnapshot }
    'tts.testSynthesis': { input?: TestSynthesisInput; output: TestSynthesisResult }
    'voice.getSnapshot': { output: PluginFullSnapshot }
    'voice.toggleCapture': { output: PluginFullSnapshot }
    'voice.cancelOrStop': { output: PluginFullSnapshot }
    'voice.replayLast': { output: PluginFullSnapshot }
    'voice.setTarget': { input: VoiceSetTargetInput; output: PluginFullSnapshot }
    'voice.refreshTargets': { output: PluginFullSnapshot }
    'voice.updateSettings': { input: VoiceUpdateSettingsInput; output: PluginFullSnapshot }
    'voice.testMic': { input?: { durationMs?: number }; output: MicTestResult }
    'voice.clearLogs': { output: PluginFullSnapshot }
  }
  interface PluginPanelEvents {
    'tts.statusChanged': BridgeStatusSnapshot
    'voice.snapshotChanged': PluginFullSnapshot
  }
}
