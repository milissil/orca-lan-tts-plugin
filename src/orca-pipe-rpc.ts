/**
 * Zero-dependency Orca local Named Pipe / Unix Socket NDJSON RPC client.
 * Reads `orca-runtime.json` from `ORCA_USER_DATA_PATH` and implements official
 * `agentSession.history`, `agentSessionAttachment.upload*`, `agentSession.send`,
 * `session.tabs.list`, `bots.roster`, and `bots.chats` contracts.
 */
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { isSilentAssistantPlaceholder } from './speech-text-cleaner'
import { formatRawAudioVoicePrompt } from './voice-vad'

export const ATTACHMENT_CHUNK_BYTES = 384 * 1024
export const DEFAULT_SEND_SETTLE_MS = 200
const DEFAULT_RPC_TIMEOUT_MS = 15_000
const MAX_FRAME_BYTES = 4 * 1024 * 1024

export type RuntimeTransportDescriptor = {
  kind: 'named-pipe' | 'unix-socket' | 'tcp' | string
  endpoint: string
}

export type OrcaRuntimeMetadata = {
  runtimeId: string
  pid: number
  transports: RuntimeTransportDescriptor[]
  authToken: string
  startedAt?: number
}

export type AgentJournalCursor = {
  epoch: string
  sequence: number
}

export type AgentJournalTextBlock = {
  type: 'text'
  text: string
  failure?: unknown
  orcaStop?: unknown
  compaction?: unknown
  forkedFrom?: unknown
  harnessSwitch?: unknown
}

export type AgentJournalRenderItem = {
  itemId: string
  sequence?: number
  revision?: number
  agentId?: string | null
  body?: {
    kind?: string
    role?: string
    blocks?: Array<Record<string, unknown>>
  }
}

export type AgentSessionHistoryPage = {
  sessionId: string
  epoch: string
  fence?: number
  direction: 'tail' | 'before' | 'after'
  items: AgentJournalRenderItem[]
  removedItemIds?: string[]
  window: {
    oldest: AgentJournalCursor | null
    newest: AgentJournalCursor | null
    nextCursor: AgentJournalCursor
  }
  liveCursor?: AgentJournalCursor
  hasOlder?: boolean
  hasNewer?: boolean
  latestTurn?: {
    itemId: string
    observedAt: number
    turn: {
      state?: string
      outcome?: string
    }
  } | null
}

export type AgentSessionHistoryResult =
  | { ok: true; page: AgentSessionHistoryPage }
  | { ok: false; reset: string; page: AgentSessionHistoryPage; fence?: number }

export type SessionTabSummary = {
  type: string
  id: string
  title: string
  sessionId?: string
  agent?: string
  isActive?: boolean
}

export type BotRosterItem = {
  id: string
  name: string
  agent?: string
  paused?: boolean
}

export type BotChatItem = {
  id: string
  title: string | null
  lastActivityAt?: number
  home?: boolean
  closed?: boolean
}

export type CommittedAttachment = {
  path: string
  name: string
  byteLength: number
}

export class OrcaRpcError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'OrcaRpcError'
    this.code = code
  }
}

export function isGroupBotSessionId(sessionId: string | null | undefined): boolean {
  return typeof sessionId === 'string' && sessionId.startsWith('bot-group-')
}

/** Deterministic canonical JSON matching Orca's `src/shared/json/canonical-json.ts`. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? 'null' : canonicalJson(entry))).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${canonicalJson(entryValue)}`).join(',')}}`
}

/** Official Orca clientOperationId format: `<13-digit-ms>-<32-hex>`. */
export function createClientOperationId(nowMs = Date.now()): string {
  const millis = Math.max(0, Math.trunc(nowMs))
  const hex = crypto.randomUUID().replaceAll('-', '').toLowerCase()
  return `${millis}-${hex}`
}

export type AgentSessionSendBody = {
  kind: 'message'
  role: 'user'
  blocks: Array<{ type: 'text'; text: string }>
}

/** Official SHA-256 hex payload fingerprint matching `structuredAgentSessionPayloadFingerprint`. */
export function computeSendPayloadFingerprint(
  sessionId: string,
  body: AgentSessionSendBody
): string {
  const canonical = canonicalJson({
    method: 'agentSession.send',
    sessionId,
    fields: { body }
  })
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

export function parseNdjsonLines(
  buffer: string
): { frames: Array<Record<string, unknown>>; rest: string } {
  const frames: Array<Record<string, unknown>> = []
  let start = 0
  while (start < buffer.length) {
    const nl = buffer.indexOf('\n', start)
    if (nl === -1) {
      break
    }
    const line = buffer.slice(start, nl).trim()
    start = nl + 1
    if (!line) {
      continue
    }
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        frames.push(parsed as Record<string, unknown>)
      }
    } catch {
      // Ignore malformed line fragments rather than crashing the stream.
    }
  }
  return { frames, rest: buffer.slice(start) }
}

/** Extracts root (non-subagent) assistant text messages from a history page. */
export function extractRootAssistantMessages(
  items: readonly AgentJournalRenderItem[]
): Array<{ itemId: string; text: string }> {
  const out: Array<{ itemId: string; text: string }> = []
  for (const item of items) {
    if (!item || typeof item.itemId !== 'string') {
      continue
    }
    if (item.agentId !== undefined && item.agentId !== null && item.agentId !== '') {
      continue
    }
    const body = item.body
    if (!body || body.kind !== 'message' || body.role !== 'assistant' || !Array.isArray(body.blocks)) {
      continue
    }
    const parts: string[] = []
    for (const block of body.blocks) {
      if (!block || block.type !== 'text' || typeof block.text !== 'string') {
        continue
      }
      if (
        block.failure ||
        block.orcaStop ||
        block.compaction ||
        block.forkedFrom ||
        block.harnessSwitch
      ) {
        continue
      }
      if (block.text.length > 0) {
        parts.push(block.text)
      }
    }
    const combined = parts.join('\n').trim()
    if (combined.length > 0 && !isSilentAssistantPlaceholder(combined)) {
      out.push({ itemId: item.itemId, text: combined })
    }
  }
  return out
}

export function pickPreferredRuntimeTransport(
  metadata: OrcaRuntimeMetadata
): RuntimeTransportDescriptor | null {
  if (!Array.isArray(metadata.transports) || metadata.transports.length === 0) {
    return null
  }
  const preferredKinds =
    process.platform === 'win32'
      ? ['named-pipe', 'unix-socket', 'tcp']
      : ['unix-socket', 'named-pipe', 'tcp']
  for (const kind of preferredKinds) {
    const match = metadata.transports.find((t) => t.kind === kind && typeof t.endpoint === 'string' && t.endpoint)
    if (match) {
      return match
    }
  }
  return metadata.transports[0] ?? null
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve()
  }
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OrcaRpcError('cancelled', 'Operation aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new OrcaRpcError('cancelled', 'Operation aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export type OrcaPipeRpcTransport = {
  getEndpoint(): string | null
  call<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T>
  listSessionTabs(workspaceId: string, signal?: AbortSignal): Promise<SessionTabSummary[]>
  listBotsRoster(signal?: AbortSignal): Promise<BotRosterItem[]>
  listBotChats(botId: string, signal?: AbortSignal): Promise<{ bot: string; chats: BotChatItem[] }>
  readSessionHistory(params: {
    sessionId: string
    direction: 'tail' | 'before' | 'after'
    cursor?: AgentJournalCursor
    limit?: number
    signal?: AbortSignal
  }): Promise<AgentSessionHistoryResult>
  uploadAttachment(
    sessionId: string,
    fileName: string,
    buffer: Buffer,
    signal?: AbortSignal
  ): Promise<CommittedAttachment>
  sendAudioPrompt(params: {
    sessionId: string
    committedPath: string
    durationMs?: number
    byteLength?: number
    expectedRuntimeFence?: number | null
    settleMs?: number
    signal?: AbortSignal
  }): Promise<{ ok: true; clientOperationId: string; result: unknown }>
  close(): void
}

type PendingRequest = {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  cleanupAbort?: () => void
}

export type OrcaPipeRpcClientOptions = {
  userDataPath?: string | null
  log?: (message: string) => void
  defaultTimeoutMs?: number
}

export class OrcaPipeRpcClient implements OrcaPipeRpcTransport {
  private readonly explicitUserDataPath: string | null | undefined
  private readonly log: (message: string) => void
  private readonly defaultTimeoutMs: number
  private metadata: OrcaRuntimeMetadata | null = null
  private activeEndpoint: string | null = null
  private socket: net.Socket | null = null
  private connecting: Promise<net.Socket> | null = null
  private readBuffer = ''
  private nextRequestId = 1
  private readonly pending = new Map<string, PendingRequest>()
  private closed = false

  constructor(options: OrcaPipeRpcClientOptions = {}) {
    this.explicitUserDataPath = options.userDataPath
    this.log = options.log ?? (() => {})
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS
  }

  private resolveUserDataPath(): string | null {
    const raw =
      this.explicitUserDataPath !== undefined
        ? this.explicitUserDataPath
        : process.env.ORCA_USER_DATA_PATH
    if (typeof raw !== 'string') {
      return null
    }
    const trimmed = raw.trim()
    return trimmed.length > 0 ? trimmed : null
  }

  getEndpoint(): string | null {
    return this.activeEndpoint
  }

  private async loadRuntimeMetadata(): Promise<{
    metadata: OrcaRuntimeMetadata
    transport: RuntimeTransportDescriptor
  }> {
    const userDataPath = this.resolveUserDataPath()
    if (!userDataPath) {
      throw new OrcaRpcError('unavailable', 'ORCA_USER_DATA_PATH is not set')
    }
    const filePath = path.join(userDataPath, 'orca-runtime.json')
    let raw: string
    try {
      raw = await fs.readFile(filePath, 'utf8')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      throw new OrcaRpcError('unavailable', `Cannot read ${filePath}: ${msg}`)
    }
    let parsed: OrcaRuntimeMetadata
    try {
      parsed = JSON.parse(raw) as OrcaRuntimeMetadata
    } catch {
      throw new OrcaRpcError('unavailable', `Malformed JSON in ${filePath}`)
    }
    if (!parsed || typeof parsed.authToken !== 'string' || !parsed.authToken) {
      throw new OrcaRpcError('unavailable', `Missing authToken in ${filePath}`)
    }
    const transport = pickPreferredRuntimeTransport(parsed)
    if (!transport) {
      throw new OrcaRpcError('unavailable', `No usable transport in ${filePath}`)
    }
    this.metadata = parsed
    this.activeEndpoint = transport.endpoint
    return { metadata: parsed, transport }
  }

  private connectTransport(transport: RuntimeTransportDescriptor): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      let settled = false
      let sock: net.Socket
      if (transport.kind === 'tcp') {
        const idx = transport.endpoint.lastIndexOf(':')
        const host = idx > 0 ? transport.endpoint.slice(0, idx) : '127.0.0.1'
        const port = idx > 0 ? Number(transport.endpoint.slice(idx + 1)) : Number(transport.endpoint)
        if (!Number.isInteger(port) || port <= 0) {
          reject(new OrcaRpcError('unavailable', `Invalid TCP endpoint: ${transport.endpoint}`))
          return
        }
        sock = net.createConnection({ host, port })
      } else {
        sock = net.createConnection(transport.endpoint)
      }
      sock.setEncoding('utf8')

      const timer = setTimeout(() => {
        if (settled) {
          return
        }
        settled = true
        try {
          sock.destroy()
        } catch {
          // ignore
        }
        reject(new OrcaRpcError('timeout', `RPC pipe connect timeout (${transport.endpoint})`))
      }, 4_000)
      timer.unref?.()

      const onError = (err: Error) => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        try {
          sock.destroy()
        } catch {
          // ignore
        }
        reject(new OrcaRpcError('unavailable', `RPC pipe error (${transport.endpoint}): ${err.message}`))
      }

      sock.once('error', onError)
      sock.once('connect', () => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        sock.off('error', onError)
        this.attachSocketListeners(sock)
        resolve(sock)
      })
    })
  }

  private attachSocketListeners(sock: net.Socket): void {
    this.readBuffer = ''
    sock.on('data', (chunk: string) => {
      this.readBuffer += chunk
      if (this.readBuffer.length > MAX_FRAME_BYTES) {
        this.dropSocket(new OrcaRpcError('too_large', 'RPC response frame exceeded limit'))
        return
      }
      const { frames, rest } = parseNdjsonLines(this.readBuffer)
      this.readBuffer = rest
      for (const frame of frames) {
        if (frame._keepalive === true || frame.keepalive === true) {
          continue
        }
        const id = typeof frame.id === 'string' ? frame.id : null
        if (!id) {
          continue
        }
        const waiter = this.pending.get(id)
        if (!waiter) {
          continue
        }
        this.pending.delete(id)
        clearTimeout(waiter.timer)
        waiter.cleanupAbort?.()
        if (frame.ok === true) {
          waiter.resolve(frame.result)
        } else {
          const errObj =
            frame.error !== null && typeof frame.error === 'object'
              ? (frame.error as Record<string, unknown>)
              : {}
          const code = typeof errObj.code === 'string' ? errObj.code : 'rpc_error'
          const message =
            typeof errObj.message === 'string' && errObj.message
              ? errObj.message
              : `RPC ${code}`
          waiter.reject(new OrcaRpcError(code, message))
        }
      }
    })

    sock.on('error', (err) => {
      this.dropSocket(new OrcaRpcError('unavailable', `RPC socket error: ${err.message}`))
    })
    sock.on('close', () => {
      if (this.socket === sock) {
        this.dropSocket(new OrcaRpcError('unavailable', 'RPC pipe closed'))
      }
    })
  }

  private dropSocket(reason: Error): void {
    const sock = this.socket
    this.socket = null
    this.readBuffer = ''
    if (sock) {
      try {
        sock.removeAllListeners()
        sock.destroy()
      } catch {
        // ignore
      }
    }
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id)
      clearTimeout(waiter.timer)
      waiter.cleanupAbort?.()
      waiter.reject(reason)
    }
  }

  private async ensureConnected(): Promise<{ socket: net.Socket; authToken: string }> {
    if (this.closed) {
      throw new OrcaRpcError('cancelled', 'RPC client closed')
    }
    if (this.socket && !this.socket.destroyed && this.metadata) {
      return { socket: this.socket, authToken: this.metadata.authToken }
    }
    if (!this.connecting) {
      this.connecting = (async () => {
        const { transport } = await this.loadRuntimeMetadata()
        const sock = await this.connectTransport(transport)
        if (this.closed) {
          sock.destroy()
          throw new OrcaRpcError('cancelled', 'RPC client closed')
        }
        this.socket = sock
        return sock
      })().finally(() => {
        this.connecting = null
      })
    }
    const socket = await this.connecting
    if (!this.metadata) {
      throw new OrcaRpcError('unavailable', 'Missing runtime metadata')
    }
    return { socket, authToken: this.metadata.authToken }
  }

  async call<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    if (this.closed) {
      throw new OrcaRpcError('cancelled', 'RPC client closed')
    }
    if (options?.signal?.aborted) {
      throw new OrcaRpcError('cancelled', 'RPC call aborted')
    }

    const attempt = async (): Promise<T> => {
      const { socket, authToken } = await this.ensureConnected()
      const id = `v-${this.nextRequestId++}-${Date.now().toString(36)}`
      const payload =
        JSON.stringify({
          id,
          authToken,
          method,
          ...(params !== undefined ? { params } : {})
        }) + '\n'
      const timeoutMs = options?.timeoutMs ?? this.defaultTimeoutMs

      return new Promise<T>((resolve, reject) => {
        const onAbort = () => {
          const entry = this.pending.get(id)
          if (!entry) {
            return
          }
          this.pending.delete(id)
          clearTimeout(entry.timer)
          reject(new OrcaRpcError('cancelled', `RPC ${method} aborted`))
        }
        const timer = setTimeout(() => {
          const entry = this.pending.get(id)
          if (!entry) {
            return
          }
          this.pending.delete(id)
          entry.cleanupAbort?.()
          reject(new OrcaRpcError('timeout', `RPC ${method} timed out (${timeoutMs}ms)`))
        }, timeoutMs)
        timer.unref?.()

        const cleanupAbort = options?.signal
          ? () => options.signal?.removeEventListener('abort', onAbort)
          : undefined
        options?.signal?.addEventListener('abort', onAbort, { once: true })

        this.pending.set(id, {
          resolve: (val) => resolve(val as T),
          reject,
          timer,
          cleanupAbort
        })

        try {
          socket.write(payload, 'utf8', (err) => {
            if (!err) {
              return
            }
            const entry = this.pending.get(id)
            if (entry) {
              this.pending.delete(id)
              clearTimeout(entry.timer)
              entry.cleanupAbort?.()
              reject(new OrcaRpcError('unavailable', `RPC write failed: ${err.message}`))
            }
          })
        } catch (err) {
          const entry = this.pending.get(id)
          if (entry) {
            this.pending.delete(id)
            clearTimeout(entry.timer)
            entry.cleanupAbort?.()
          }
          reject(
            new OrcaRpcError(
              'unavailable',
              `RPC write threw: ${err instanceof Error ? err.message : String(err)}`
            )
          )
        }
      })
    }

    try {
      return await attempt()
    } catch (err) {
      // Retry once after dropping stale socket / reloading metadata (e.g. idle 30s timeout or restart).
      if (
        !this.closed &&
        !options?.signal?.aborted &&
        err instanceof OrcaRpcError &&
        err.code === 'unavailable'
      ) {
        this.dropSocket(err)
        this.metadata = null
        return attempt()
      }
      throw err
    }
  }

  async listSessionTabs(workspaceId: string, signal?: AbortSignal): Promise<SessionTabSummary[]> {
    const trimmed = workspaceId.trim()
    if (!trimmed) {
      return []
    }
    const selector =
      trimmed.startsWith('identity:') || trimmed.startsWith('id:') ? trimmed : `id:${trimmed}`
    const query = async (worktreeSelector: string): Promise<SessionTabSummary[]> => {
      const res = await this.call<{ tabs?: SessionTabSummary[] }>(
        'session.tabs.list',
        { worktree: worktreeSelector },
        { signal, timeoutMs: 8_000 }
      )
      return Array.isArray(res?.tabs) ? res.tabs : []
    }
    try {
      return await query(selector)
    } catch (err) {
      // Fallback: resolve canonical worktree id via worktree.show if selector format differed.
      if (selector.startsWith('identity:') || (err instanceof OrcaRpcError && err.code === 'selector_not_found')) {
        try {
          const shown = await this.call<{ worktree?: { id?: string } }>(
            'worktree.show',
            { worktree: selector, matchFolderWorkspaces: true },
            { signal, timeoutMs: 8_000 }
          )
          const resolvedId = shown?.worktree?.id
          if (resolvedId && `id:${resolvedId}` !== selector) {
            return await query(`id:${resolvedId}`)
          }
        } catch {
          // surface original error below
        }
      }
      throw err
    }
  }

  async listBotsRoster(signal?: AbortSignal): Promise<BotRosterItem[]> {
    const res = await this.call<{ bots?: BotRosterItem[] }>(
      'bots.roster',
      { withoutChats: true },
      { signal, timeoutMs: 8_000 }
    )
    return Array.isArray(res?.bots) ? res.bots : []
  }

  async listBotChats(
    botId: string,
    signal?: AbortSignal
  ): Promise<{ bot: string; chats: BotChatItem[] }> {
    const res = await this.call<{ bot?: string; chats?: BotChatItem[] }>(
      'bots.chats',
      { botId, excludeWorkers: true, all: false },
      { signal, timeoutMs: 8_000 }
    )
    const chats = Array.isArray(res?.chats)
      ? res.chats.filter((chat) => chat && typeof chat.id === 'string' && !chat.closed && !isGroupBotSessionId(chat.id))
      : []
    return { bot: typeof res?.bot === 'string' ? res.bot : botId, chats }
  }

  async readSessionHistory(params: {
    sessionId: string
    direction: 'tail' | 'before' | 'after'
    cursor?: AgentJournalCursor
    limit?: number
    signal?: AbortSignal
  }): Promise<AgentSessionHistoryResult> {
    const rpcParams: Record<string, unknown> = {
      sessionId: params.sessionId,
      direction: params.direction
    }
    if (params.cursor && params.direction !== 'tail') {
      rpcParams.cursor = params.cursor
    }
    if (params.limit !== undefined) {
      rpcParams.limit = params.limit
    }
    return this.call<AgentSessionHistoryResult>('agentSession.history', rpcParams, {
      signal: params.signal,
      timeoutMs: 10_000
    })
  }

  async uploadAttachment(
    sessionId: string,
    fileName: string,
    buffer: Buffer,
    signal?: AbortSignal
  ): Promise<CommittedAttachment> {
    const started = await this.call<{ uploadId: string }>(
      'agentSessionAttachment.uploadStart',
      {
        sessionId,
        name: fileName,
        byteLength: buffer.length
      },
      { signal, timeoutMs: 15_000 }
    )
    const uploadId = started?.uploadId
    if (!uploadId) {
      throw new OrcaRpcError('rpc_error', 'uploadStart did not return uploadId')
    }
    try {
      if (buffer.length === 0) {
        await this.call(
          'agentSessionAttachment.uploadAppend',
          { uploadId, offset: 0, contentBase64: '' },
          { signal, timeoutMs: 15_000 }
        )
      } else {
        for (let offset = 0; offset < buffer.length; offset += ATTACHMENT_CHUNK_BYTES) {
          const chunk = buffer.subarray(offset, Math.min(buffer.length, offset + ATTACHMENT_CHUNK_BYTES))
          await this.call(
            'agentSessionAttachment.uploadAppend',
            {
              uploadId,
              offset,
              contentBase64: chunk.toString('base64')
            },
            { signal, timeoutMs: 20_000 }
          )
        }
      }
      const committed = await this.call<CommittedAttachment>(
        'agentSessionAttachment.uploadCommit',
        { uploadId },
        { signal, timeoutMs: 15_000 }
      )
      if (!committed?.path) {
        throw new OrcaRpcError('rpc_error', 'uploadCommit did not return path')
      }
      return committed
    } catch (err) {
      void this.call('agentSessionAttachment.uploadAbort', { uploadId }, { timeoutMs: 3_000 }).catch(
        () => undefined
      )
      throw err
    }
  }

  async sendAudioPrompt(params: {
    sessionId: string
    committedPath: string
    durationMs?: number
    byteLength?: number
    expectedRuntimeFence?: number | null
    settleMs?: number
    signal?: AbortSignal
  }): Promise<{ ok: true; clientOperationId: string; result: unknown }> {
    const settleMs = params.settleMs ?? DEFAULT_SEND_SETTLE_MS
    await sleepAbortable(settleMs, params.signal)

    const text = formatRawAudioVoicePrompt(params.committedPath, {
      durationMs: params.durationMs,
      byteLength: params.byteLength
    }).trimEnd()
    const body: AgentSessionSendBody = {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text }]
    }
    const clientOperationId = createClientOperationId()
    const payloadFingerprint = computeSendPayloadFingerprint(params.sessionId, body)
    const result = await this.call(
      'agentSession.send',
      {
        envelope: {
          sessionId: params.sessionId,
          clientOperationId,
          expectedRuntimeFence: params.expectedRuntimeFence ?? null,
          payloadFingerprint
        },
        body
      },
      { signal: params.signal, timeoutMs: 20_000 }
    )
    this.log(`sent audio prompt to ${params.sessionId} op=${clientOperationId}`)
    return { ok: true, clientOperationId, result }
  }

  close(): void {
    this.closed = true
    this.connecting = null
    this.dropSocket(new OrcaRpcError('cancelled', 'RPC client closed'))
  }
}
