// Orca components sidebar panel for LAN TTS Bridge & Desktop Voice Chat (v0.2.0).
// Panel runs in a network-isolated frame; all control, RPC, mic test, and TTS run in the trusted worker.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Code,
  CodeView,
  Collapsible,
  files,
  Heading,
  KeyValue,
  plugin,
  Progress,
  RadioGroup,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type PanelContext
} from 'orca'
import type {
  BridgeState,
  CaptureMode,
  DiagLogEntry,
  MicTestResult,
  PlaybackRoute,
  PluginFullSnapshot,
  TestSynthesisResult,
  VoicePhase,
  VoiceUpdateSettingsInput
} from './protocol'

const snapshotAtom = atom<PluginFullSnapshot | null>(null)
const busyAction = atom<
  'capture' | 'cancel' | 'replay' | 'server' | 'tts' | 'mic' | 'target' | 'settings' | null
>(null)
const ttsTestResultAtom = atom<TestSynthesisResult | null>(null)
const micTestResultAtom = atom<MicTestResult | null>(null)
const uiErrorAtom = atom<string | null>(null)

const VOICE_PRESETS = [
  { value: 'zh-CN-XiaoyiNeural', label: '晓伊 (女 · 温柔自然)' },
  { value: 'zh-CN-XiaoxiaoNeural', label: '晓晓 (女 · 标准清晰)' },
  { value: 'zh-CN-YunxiNeural', label: '云希 (男 · 阳光自然)' },
  { value: 'zh-CN-YunjianNeural', label: '云健 (男 · 沉稳播报)' },
  { value: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 (东北话)' },
  { value: 'en-US-AvaNeural', label: 'Ava (English US)' }
] as const

const RATE_PRESETS = [
  { value: '0.85', label: '0.85x 慢速' },
  { value: '1', label: '1.0x 标准' },
  { value: '1.15', label: '1.15x 略快' },
  { value: '1.25', label: '1.25x 快速' },
  { value: '1.5', label: '1.5x 极速' }
] as const

function bridgeBadge(state: BridgeState): {
  label: string
  tone: 'success' | 'neutral' | 'warning' | 'danger'
} {
  switch (state) {
    case 'running':
      return { label: 'LAN 运行中', tone: 'success' }
    case 'conflict':
      return { label: '端口冲突', tone: 'warning' }
    case 'error':
      return { label: 'LAN 异常', tone: 'danger' }
    default:
      return { label: 'LAN 已停', tone: 'neutral' }
  }
}

function voiceBadge(phase: VoicePhase): {
  label: string
  tone: 'success' | 'neutral' | 'warning' | 'danger' | 'accent'
} {
  switch (phase) {
    case 'starting':
      return { label: '打开麦克风...', tone: 'warning' }
    case 'recording':
      return { label: '录音中', tone: 'danger' }
    case 'uploading':
      return { label: '发送原声中', tone: 'accent' }
    case 'speaking':
      return { label: '电脑播报中', tone: 'success' }
    case 'cooldown':
      return { label: '防回声冷却', tone: 'warning' }
    case 'armed':
      return { label: '免提监听中', tone: 'accent' }
    case 'error':
      return { label: '语音异常', tone: 'danger' }
    default:
      return { label: '待命', tone: 'neutral' }
  }
}

function formatDiagLogs(entries: readonly DiagLogEntry[]): string {
  if (entries.length === 0) {
    return '(暂无诊断日志)'
  }
  return entries
    .map((entry) => {
      const ts = new Date(entry.at).toISOString().slice(11, 23)
      return `[${ts}] [${entry.level.toUpperCase()}] [${entry.scope}] ${entry.message}`
    })
    .join('\n')
}

async function loadSnapshot(): Promise<void> {
  try {
    const full = await plugin.request('voice.getSnapshot')
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  }
}

async function handleToggleCapture(): Promise<void> {
  set(busyAction, 'capture')
  try {
    const full = await plugin.request('voice.toggleCapture', undefined, { timeoutMs: 45_000 })
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function handleCancelOrStop(): Promise<void> {
  set(busyAction, 'cancel')
  try {
    const full = await plugin.request('voice.cancelOrStop')
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function handleReplayLast(): Promise<void> {
  set(busyAction, 'replay')
  try {
    const full = await plugin.request('voice.replayLast')
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function handleUpdateSettings(patch: VoiceUpdateSettingsInput): Promise<void> {
  set(busyAction, 'settings')
  try {
    const full = await plugin.request('voice.updateSettings', patch)
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function handleTargetSelect(value: string): Promise<void> {
  set(busyAction, 'target')
  try {
    const full =
      value === 'follow-active'
        ? await plugin.request('voice.setTarget', { targetMode: 'follow-active', sessionId: null })
        : await plugin.request('voice.setTarget', {
            targetMode: 'locked-bot',
            sessionId: value.replace(/^locked:/, '')
          })
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function handleRefreshTargets(): Promise<void> {
  set(busyAction, 'target')
  try {
    const full = await plugin.request('voice.refreshTargets')
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function handleToggleServer(): Promise<void> {
  const current = read(snapshotAtom)
  const shouldStop = current?.bridge.state === 'running'
  set(busyAction, 'server')
  try {
    const nextBridge = shouldStop
      ? await plugin.request('tts.stop')
      : await plugin.request('tts.start')
    const latest = read(snapshotAtom)
    if (latest) {
      set(snapshotAtom, { ...latest, bridge: nextBridge })
    }
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyAction, null)
  }
}

async function handleTestSynthesis(playOnDesktop: boolean): Promise<void> {
  set(busyAction, 'tts')
  set(ttsTestResultAtom, null)
  try {
    const result = await plugin.request(
      'tts.testSynthesis',
      { playOnDesktop },
      { timeoutMs: 30_000 }
    )
    set(ttsTestResultAtom, result)
    set(uiErrorAtom, null)
    const full = await plugin.request('voice.getSnapshot').catch(() => null)
    if (full) {
      set(snapshotAtom, full)
    }
  } catch (err) {
    set(ttsTestResultAtom, {
      ok: false,
      bytes: 0,
      latencyMs: 0,
      voice: read(snapshotAtom)?.bridge.defaultVoice ?? 'zh-CN-XiaoyiNeural',
      route: null,
      mp3HeaderHex: null,
      playedOnDesktop: false,
      error: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyAction, null)
  }
}

async function handleTestMic(): Promise<void> {
  set(busyAction, 'mic')
  set(micTestResultAtom, null)
  try {
    const res = await plugin.request('voice.testMic', { durationMs: 1_800 }, { timeoutMs: 12_000 })
    set(micTestResultAtom, res)
    set(uiErrorAtom, null)
    const full = await plugin.request('voice.getSnapshot').catch(() => null)
    if (full) {
      set(snapshotAtom, full)
    }
  } catch (err) {
    set(micTestResultAtom, {
      ok: false,
      deviceName: null,
      captureSpecifier: null,
      durationMs: 0,
      frames: 0,
      peakDb: -60,
      avgRmsDb: -60,
      avgVoiceBandDb: -60,
      allZero: true,
      error: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busyAction, null)
  }
}

async function handleClearLogs(): Promise<void> {
  try {
    const full = await plugin.request('voice.clearLogs')
    set(snapshotAtom, full)
    set(uiErrorAtom, null)
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  }
}

async function handleExportLogs(): Promise<void> {
  const snap = read(snapshotAtom)
  if (!snap) {
    return
  }
  try {
    await files.saveAs({
      suggestedName: 'orca-lan-tts-voice-diagnostics.log',
      mimeType: 'text/plain',
      data: formatDiagLogs(snap.voice.diagnostics)
    })
  } catch (err) {
    set(uiErrorAtom, err instanceof Error ? err.message : String(err))
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('voice.snapshotChanged', (full) => {
      set(snapshotAtom, full)
    }),
    plugin.on('tts.statusChanged', (bridgeSnap) => {
      const current = read(snapshotAtom)
      if (current) {
        set(snapshotAtom, { ...current, bridge: bridgeSnap })
      }
    })
  )
  void loadSnapshot()
}

export default function Panel() {
  const full = read(snapshotAtom)
  const busy = read(busyAction)
  const ttsTest = read(ttsTestResultAtom)
  const micTest = read(micTestResultAtom)
  const uiError = read(uiErrorAtom)

  if (!full) {
    return (
      <Stack gap="sm">
        <Heading>桌面语音 & 局域网 TTS</Heading>
        {uiError ? (
          <Callout tone="danger" title="无法读取 Worker 状态" icon="error">
            <Text size="xs">{uiError}</Text>
          </Callout>
        ) : (
          <Row gap="xs" align="center">
            <Spinner label="正在加载状态" />
            <Text muted size="xs">
              正在连接常驻 Worker...
            </Text>
          </Row>
        )}
      </Stack>
    )
  }

  const { bridge, voice } = full
  const bBadge = bridgeBadge(bridge.state)
  const vBadge = voiceBadge(voice.phase)
  const isStarting = voice.phase === 'starting'
  const isRecording = voice.phase === 'recording'
  const isSpeaking = voice.phase === 'speaking'
  const isRunning = bridge.state === 'running'
  const lanText = bridge.lanUrls.join('\n')
  const healthUrl =
    bridge.lanUrls[0]?.replace(/\/tts$/, '/health') ?? `http://127.0.0.1:${bridge.port}/health`

  const targetValue =
    voice.targetMode === 'locked-bot' && voice.lockedSessionId
      ? `locked:${voice.lockedSessionId}`
      : 'follow-active'
  const targetOptions = [
    { value: 'follow-active', label: '跟随当前焦点标签 (自动)' },
    ...voice.availableTargets
      .filter((t) => t.kind === 'bot-chat')
      .map((t) => ({ value: `locked:${t.sessionId}`, label: `锁定 · ${t.label}` }))
  ]
  if (
    voice.targetMode === 'locked-bot' &&
    voice.lockedSessionId &&
    !targetOptions.some((o) => o.value === targetValue)
  ) {
    targetOptions.push({
      value: targetValue,
      label: `锁定 · ${voice.lockedSessionId.slice(0, 14)}`
    })
  }

  const voiceOptions: { value: string; label: string }[] = [...VOICE_PRESETS]
  if (!voiceOptions.some((o) => o.value === voice.defaultVoice)) {
    voiceOptions.unshift({ value: voice.defaultVoice, label: `${voice.defaultVoice} (自定义)` })
  }

  const rateStr = String(voice.speechRate)
  const rateOptions: { value: string; label: string }[] = [...RATE_PRESETS]
  if (!rateOptions.some((o) => o.value === rateStr)) {
    rateOptions.push({ value: rateStr, label: `${voice.speechRate}x` })
  }

  const meterPercent = Math.min(100, Math.max(0, Math.round(voice.micLevelRatio * 100)))
  const diagText = formatDiagLogs(voice.diagnostics)

  return (
    <Stack gap="md">
      <Row justify="between" align="center" wrap>
        <Heading>桌面语音 & 局域网 TTS</Heading>
        <Row gap="xs">
          <Badge tone={vBadge.tone}>{vBadge.label}</Badge>
          <Badge tone={bBadge.tone}>{bBadge.label}</Badge>
        </Row>
      </Row>

      {voice.lastError ? (
        <Callout tone="danger" title="语音报错" icon="error">
          <Text size="xs">{voice.lastError}</Text>
        </Callout>
      ) : null}

      {voice.micWarning ? (
        <Callout tone="warning" title="麦克风静音警告" icon="warning">
          <Text size="xs">{voice.micWarning}</Text>
        </Callout>
      ) : null}

      {bridge.lastError ? (
        <Callout
          tone={bridge.state === 'conflict' ? 'warning' : 'danger'}
          title={bridge.state === 'conflict' ? '端口被占用' : 'LAN 服务报错'}
          icon={bridge.state === 'conflict' ? 'warning' : 'error'}
        >
          <Text size="xs">{bridge.lastError}</Text>
        </Callout>
      ) : null}

      {voice.rpcError ? (
        <Callout tone="warning" title="本地会话 RPC 未连接" icon="warning">
          <Text size="xs">{voice.rpcError}</Text>
        </Callout>
      ) : null}

      {uiError ? (
        <Callout tone="danger" title="面板操作失败" icon="error">
          <Text size="xs">{uiError}</Text>
        </Callout>
      ) : null}

      <Card
        title="桌面发原声 & 外放控制"
        description="免长按：点一下开始录音，再点一下停止并发送原声 (Ctrl+Shift+V)"
      >
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              variant="solid"
              tone={isRecording ? 'danger' : isStarting ? 'warning' : 'accent'}
              icon={isRecording ? 'stop' : isStarting ? 'activity' : 'play'}
              disabled={busy === 'capture' || voice.phase === 'uploading'}
              onPress={handleToggleCapture}
            >
              {voice.phase === 'uploading'
                ? '正在发送原声...'
                : isStarting
                  ? '正在打开麦克风...'
                  : isRecording
                    ? `停止并发送 (${voice.recordingElapsedSec}s)`
                    : '点按开始录音'}
            </Button>
            <Button
              variant="outline"
              tone={isStarting || isRecording || isSpeaking ? 'warning' : 'neutral'}
              icon="close"
              disabled={busy === 'cancel' || (!isStarting && !isRecording && !isSpeaking)}
              onPress={handleCancelOrStop}
            >
              {isStarting || isRecording ? '取消录音' : '停止播报'}
            </Button>
            <Button
              variant="ghost"
              icon="play"
              disabled={busy === 'replay' || !voice.canReplayLast}
              onPress={handleReplayLast}
            >
              重播上一条
            </Button>
          </Row>

          <Progress label="麦克风实时电平" value={meterPercent} />

          <Row justify="between" wrap>
            <Text muted size="xs">
              {`电平 ${voice.micRmsDb} dB · 底噪 ${voice.noiseFloorDb} dB`}
            </Text>
            {voice.crossDeviceMuteRemainingMs > 0 ? (
              <Text tone="warning" size="xs">
                {`手机播报避让中 (${(voice.crossDeviceMuteRemainingMs / 1000).toFixed(1)}s)`}
              </Text>
            ) : voice.echoCooldownRemainingMs > 0 ? (
              <Text tone="warning" size="xs">
                {`防回声冷却中 (${(voice.echoCooldownRemainingMs / 1000).toFixed(1)}s)`}
              </Text>
            ) : null}
          </Row>

          {voice.lastSentSummary ? (
            <Text size="xs">{`最近发送原声：${voice.lastSentSummary}`}</Text>
          ) : null}
          {voice.lastSpokenPreview ? (
            <Text muted size="xs" truncate>
              {`最近播报：${voice.lastSpokenPreview}`}
            </Text>
          ) : null}
        </Stack>
      </Card>

      <Card title="目标会话与播报模式">
        <Stack gap="sm">
          <Row gap="xs" align="end">
            <Select
              label="目标会话"
              value={targetValue}
              options={targetOptions}
              disabled={busy === 'target'}
              onChange={(value) => void handleTargetSelect(value)}
            />
            <Button
              variant="ghost"
              icon="refresh"
              disabled={busy === 'target'}
              onPress={handleRefreshTargets}
            >
              刷新会话
            </Button>
          </Row>

          <Text muted size="xs">
            {voice.activeSessionLabel
              ? `当前绑定：${voice.activeSessionLabel}`
              : '尚未绑定会话（请打开一个 Orca 对话标签或刷新会话列表）'}
          </Text>

          <RadioGroup
            label="播报路由"
            orientation="horizontal"
            value={voice.playbackRoute}
            options={[
              { value: 'both', label: '双端同时' },
              { value: 'desktop', label: '仅电脑' },
              { value: 'phone', label: '仅手机' }
            ]}
            disabled={busy === 'settings'}
            onChange={(value) =>
              void handleUpdateSettings({ playbackRoute: value as PlaybackRoute })
            }
          />

          <RadioGroup
            label="电脑收音模式"
            orientation="horizontal"
            value={voice.captureMode}
            options={[
              { value: 'tap', label: '点按录音 (免长按)' },
              { value: 'hands-free', label: '免提自动 (VAD)' }
            ]}
            disabled={busy === 'settings'}
            onChange={(value) => void handleUpdateSettings({ captureMode: value as CaptureMode })}
          />

          <Switch
            label="自动外放目标会话的新回复"
            checked={voice.autoSpeak}
            disabled={busy === 'settings'}
            onChange={(checked) => void handleUpdateSettings({ autoSpeak: checked })}
          />

          <Select
            label="默认播报音色"
            value={voice.defaultVoice}
            options={voiceOptions}
            disabled={busy === 'settings'}
            onChange={(value) => void handleUpdateSettings({ defaultVoice: value })}
          />

          <Select
            label="电脑播报语速"
            value={rateStr}
            options={rateOptions}
            disabled={busy === 'settings'}
            onChange={(value) => void handleUpdateSettings({ speechRate: Number(value) })}
          />
        </Stack>
      </Card>

      <Card title="设备自检 & LAN :1235 手机中转">
        <Stack gap="sm">
          <Row gap="xs" wrap>
            <Button
              variant="outline"
              tone="accent"
              icon="activity"
              disabled={busy !== null}
              onPress={handleTestMic}
            >
              {busy === 'mic' ? '测麦中...' : '一键测麦'}
            </Button>
            <Button
              variant="outline"
              tone="accent"
              icon="play"
              disabled={busy !== null}
              onPress={() => void handleTestSynthesis(true)}
            >
              {busy === 'tts' ? '测音中...' : '测音并外放'}
            </Button>
            <Button
              variant="ghost"
              icon="activity"
              disabled={busy !== null}
              onPress={() => void handleTestSynthesis(false)}
            >
              仅测合成
            </Button>
            <Button
              variant="solid"
              tone={isRunning ? 'danger' : 'success'}
              icon={isRunning ? 'stop' : 'play'}
              disabled={busy !== null}
              onPress={handleToggleServer}
            >
              {isRunning ? '停止监听' : '开启监听'}
            </Button>
          </Row>

          {micTest ? (
            <Callout
              tone={micTest.ok && !micTest.allZero ? 'success' : 'warning'}
              title={micTest.ok ? '测麦完成' : '测麦失败'}
              icon={micTest.ok && !micTest.allZero ? 'check' : 'warning'}
            >
              <Text size="xs">
                {micTest.ok
                  ? `设备 ${micTest.deviceName ?? '-'} · ${micTest.frames} 帧 · 峰值 ${micTest.peakDb} dB / 均值 ${micTest.avgRmsDb} dB / 人声带 ${micTest.avgVoiceBandDb} dB${micTest.allZero ? '（全静音！）' : ''}`
                  : (micTest.error ?? '未知错误')}
              </Text>
            </Callout>
          ) : null}

          {ttsTest ? (
            <Callout
              tone={ttsTest.ok ? 'success' : 'danger'}
              title={ttsTest.ok ? '测音成功' : '测音失败'}
              icon={ttsTest.ok ? 'check' : 'error'}
            >
              <Text size="xs">
                {ttsTest.ok
                  ? `合成 ${ttsTest.bytes} 字节 MP3（${ttsTest.latencyMs}ms，路由 ${ttsTest.route ?? 'direct'}，帧头 ${ttsTest.mp3HeaderHex ?? '-'}${ttsTest.playedOnDesktop ? '，已外放' : ''}）`
                  : (ttsTest.error ?? '未知错误')}
              </Text>
            </Callout>
          ) : null}

          <Text muted size="xs">
            手机端局域网 TTS 接口（GET / POST JSON）
          </Text>
          <Code block>{lanText}</Code>
          <Text muted size="xs">
            健康检查（透出当前播报路由与状态）
          </Text>
          <Code block>{healthUrl}</Code>
        </Stack>
      </Card>

      <Separator />

      <KeyValue
        label="运行与硬件诊断"
        items={[
          { label: '监听端口', value: `0.0.0.0:${bridge.port}`, code: true },
          { label: '本地 RPC 管道', value: voice.rpcEndpoint ?? voice.rpcState, code: true },
          {
            label: '麦克风设备',
            value: voice.detectedMic
              ? `${voice.detectedMic.friendlyName} (${voice.detectedMic.isAsciiAlternative ? 'ASCII AltName' : 'Friendly'}${voice.micFirstFrameLatencyMs !== null ? `, 首帧 ${voice.micFirstFrameLatencyMs}ms` : ''})`
              : '未检测到'
          },
          {
            label: '采集标识',
            value: voice.detectedMic?.captureSpecifier ?? '-',
            code: true
          },
          {
            label: '音频工具',
            value: `ffmpeg: ${voice.ffmpegPath ? 'OK' : '缺失'} / ffplay: ${voice.ffplayPath ? 'OK' : '回退 PowerShell'}`
          },
          {
            label: '代理策略',
            value: bridge.proxyUrl ? bridge.proxyUrl : '直连优先（失败回退环境/系统代理）',
            code: Boolean(bridge.proxyUrl)
          },
          {
            label: 'LAN 请求统计',
            value: `总计 ${bridge.totalRequests} / 成功 ${bridge.successCount} / 失败 ${bridge.errorCount}`
          },
          {
            label: '快捷键',
            value: 'Ctrl+Shift+V 录音/发送 · Ctrl+Shift+X 取消/停播',
            code: true
          }
        ]}
      />

      <Collapsible title={`诊断日志 (${voice.diagnostics.length} 条)`} defaultOpen={false}>
        <Stack gap="xs">
          <Row gap="xs">
            <Button variant="outline" icon="download" size="xs" onPress={handleExportLogs}>
              导出日志
            </Button>
            <Button variant="ghost" icon="delete" size="xs" onPress={handleClearLogs}>
              清空日志
            </Button>
          </Row>
          <CodeView
            code={diagText}
            language="text"
            label="诊断日志（可全选复制）"
            wrap
            maxHeight="md"
          />
        </Stack>
      </Collapsible>
    </Stack>
  )
}
