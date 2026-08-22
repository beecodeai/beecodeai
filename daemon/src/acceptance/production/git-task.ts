import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RequestFact } from '../../request-fact'
import type { ManagedRuntimeType } from '../../runtime/managed-runtime-manifest'
import { SessionMessageReader } from '../../session/message-store/sqlite-store'
import type { SessionMessage } from '../../session/message-store/types'
import { type DirectEndpointEvidence, verifyCompiledCliDirectEndpoints } from './direct-endpoints'
import { runCommand } from './process'
import { killWindowsProcessTree, listWindowsProcesses } from './process-inspection'

type Rpc = (serverUrl: string, method: string, params: unknown) => Promise<Record<string, unknown>>
const daemonUrl = 'http://127.0.0.1:9690'
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

interface CheckpointFact {
  runtimeSessionId: string | null
  lastConsumedEventId: number
}

interface TurnFailureEvidenceInput {
  stage: string
  checkpoint: CheckpointFact
  eventContent: string
  agentId: number
  taskEvents: Record<string, unknown>[]
  baselineSeq: number
  messageStoreMaxSeq: number
  messages: ReadonlyArray<Pick<SessionMessage, 'seq' | 'kind' | 'contentType' | 'content'>>
  serverSession: Record<string, unknown>
  workerPid: number | undefined
  workerGatePid: number | undefined
  requestFacts: RequestFact[]
}

export function buildTurnFailureEvidence(input: TurnFailureEvidenceInput) {
  const promptEventId = input.taskEvents.find(
    (event) => event.type === 'comment' && event.content === input.eventContent,
  )?.id
  const commentsAfterPrompt =
    typeof promptEventId === 'number'
      ? input.taskEvents
          .filter(
            (event) =>
              event.type === 'comment' &&
              typeof event.id === 'number' &&
              event.id > promptEventId &&
              typeof event.content === 'string',
          )
          .slice(0, 10)
          .map((event) => ({
            authorMatchesAgent: event.authorId === input.agentId,
            contentMatchesExpected: event.content === input.eventContent,
            contentContainsExpected: (event.content as string).includes(input.eventContent),
            contentLength: (event.content as string).length,
          }))
      : []
  const rowCounts = new Map<string, number>()
  const turnOutcomes: string[] = []
  const sessionTerminals: Array<{ reason: string; code?: string }> = []
  let latestSessionTerminal:
    | { reason: string; code?: string; closeCause?: string; seq: number }
    | undefined
  for (const message of input.messages) {
    if (message.contentType === 'control_fact' && isRecord(message.content)) {
      const terminal = safeSessionTerminal(message.content, message.seq)
      if (terminal && (!latestSessionTerminal || terminal.seq > latestSessionTerminal.seq)) {
        latestSessionTerminal = terminal
      }
    }
    if (message.seq <= input.baselineSeq) continue
    const key = `${message.kind}:${message.contentType}`
    rowCounts.set(key, (rowCounts.get(key) ?? 0) + 1)
    if (message.contentType !== 'control_fact' || !isRecord(message.content)) continue
    if (
      message.content.type === 'turn-ended' &&
      (message.content.outcome === 'completed' || message.content.outcome === 'turn-error')
    ) {
      turnOutcomes.push(message.content.outcome)
    }
    if (
      message.content.type === 'session-terminal' &&
      (message.content.reason === 'dead' || message.content.reason === 'closed')
    ) {
      const terminal: { reason: string; code?: string } = { reason: message.content.reason }
      if (
        typeof message.content.code === 'string' &&
        /^[A-Z][A-Z0-9_]{0,63}$/.test(message.content.code)
      ) {
        terminal.code = message.content.code
      }
      sessionTerminals.push(terminal)
    }
  }

  const requestCounts = new Map<
    string,
    {
      endpointRole: 'server' | 'daemon'
      method: string
      path: string
      status: number
      count: number
    }
  >()
  for (const fact of input.requestFacts) {
    const key = `${fact.endpointRole}\0${fact.method}\0${fact.path}\0${fact.status}`
    const existing = requestCounts.get(key)
    if (existing) {
      existing.count += 1
    } else {
      requestCounts.set(key, {
        endpointRole: fact.endpointRole,
        method: fact.method,
        path: fact.path,
        status: fact.status,
        count: 1,
      })
    }
  }

  return {
    stage: input.stage,
    eventId: promptEventId ?? null,
    taskEvents: { commentsAfterPrompt },
    checkpoint: {
      runtimeSessionPresent: input.checkpoint.runtimeSessionId !== null,
      lastConsumedEventId: input.checkpoint.lastConsumedEventId,
    },
    messageStore: {
      baselineSeq: input.baselineSeq,
      maxSeq: input.messageStoreMaxSeq,
      rowCounts: Object.fromEntries(
        [...rowCounts.entries()].sort(([left], [right]) => left.localeCompare(right)),
      ),
      turnOutcomes,
      sessionTerminals,
      latestSessionTerminal: latestSessionTerminal
        ? omitSequence(latestSessionTerminal)
        : undefined,
    },
    serverSession: {
      lastStatus: input.serverSession.lastStatus,
    },
    processes: {
      workerAlive: input.workerPid !== undefined,
      workerGateAlive: input.workerGatePid !== undefined,
    },
    requests: [...requestCounts.values()],
  }
}

const SAFE_CLOSE_CAUSES = new Set([
  'idle_timeout',
  'manual',
  'task_lifecycle',
  'agent_paused',
  'resource_killed',
  'stalled',
  'daemon_shutdown',
  'computer_deleted',
])

function safeSessionTerminal(
  content: Record<string, unknown>,
  seq: number,
): { reason: string; code?: string; closeCause?: string; seq: number } | undefined {
  if (
    content.type !== 'session-terminal' ||
    (content.reason !== 'dead' && content.reason !== 'closed')
  ) {
    return undefined
  }
  const terminal: { reason: string; code?: string; closeCause?: string; seq: number } = {
    reason: content.reason,
    seq,
  }
  if (typeof content.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(content.code)) {
    terminal.code = content.code
  }
  if (isRecord(content.closeInfo)) {
    const closeCause = content.closeInfo.closeCause
    if (typeof closeCause === 'string' && SAFE_CLOSE_CAUSES.has(closeCause)) {
      terminal.closeCause = closeCause
    }
  }
  return terminal
}

function omitSequence(terminal: {
  reason: string
  code?: string
  closeCause?: string
  seq: number
}): { reason: string; code?: string; closeCause?: string } {
  const { seq: _seq, ...safe } = terminal
  return safe
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeFactLabel(value: unknown): string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)
    ? value
    : 'unknown'
}

export function buildCloseFailureEvidence(input: {
  messages: ReadonlyArray<Pick<SessionMessage, 'seq' | 'contentType' | 'content'>>
  serverSession: Record<string, unknown>
  frames: Record<string, unknown>[]
}) {
  const sessionTerminals = input.messages.flatMap((message) => {
    if (message.contentType !== 'control_fact' || !isRecord(message.content)) return []
    const terminal = safeSessionTerminal(message.content, message.seq)
    return terminal ? [terminal] : []
  })
  const frameCounts = new Map<string, number>()
  const sessionEvents: Array<{ seq: number; type: string; reason?: string }> = []
  const errors: Array<{ type: string; code: string }> = []
  for (const frame of input.frames) {
    const frameType = safeFactLabel(frame.type)
    frameCounts.set(frameType, (frameCounts.get(frameType) ?? 0) + 1)
    if (frameType === 'session-event' && isRecord(frame.event)) {
      const seq = frame.event.seq
      if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
        const event = { seq, type: safeFactLabel(frame.event.type) } as {
          seq: number
          type: string
          reason?: string
        }
        if (
          isRecord(frame.event.data) &&
          (frame.event.data.reason === 'dead' || frame.event.data.reason === 'closed')
        ) {
          event.reason = frame.event.data.reason
        }
        sessionEvents.push(event)
      }
    }
    if (isRecord(frame.error)) {
      errors.push({ type: frameType, code: safeFactLabel(frame.error.code) })
    }
  }
  return {
    messageStore: {
      maxSeq: input.messages.reduce((maximum, message) => Math.max(maximum, message.seq), 0),
      sessionTerminals,
    },
    serverSession: { lastStatus: input.serverSession.lastStatus },
    relay: {
      frameCounts: Object.fromEntries(
        [...frameCounts.entries()].sort(([a], [b]) => a.localeCompare(b)),
      ),
      sessionEvents: sessionEvents.slice(-20),
      errors: errors.slice(-10),
    },
  }
}

export function hasAgentCommentAfterPrompt(
  events: Record<string, unknown>[],
  promptContent: string,
  agentId: number,
): boolean {
  const promptEventId = events.find(
    (event) => event.type === 'comment' && event.content === promptContent,
  )?.id
  return (
    typeof promptEventId === 'number' &&
    events.some(
      (event) =>
        event.type === 'comment' &&
        typeof event.id === 'number' &&
        event.id > promptEventId &&
        event.authorId === agentId,
    )
  )
}

export function buildRecoveryToolPrompt(
  stage: string,
  nonce: string,
  taskId: number,
  runtimeType: ManagedRuntimeType,
): string {
  const command = `beecodeai comment create --task-id ${taskId} --content ${nonce}`
  return buildImmediateToolPrompt(stage, command, runtimeType)
}

export function buildInterruptToolPrompt(
  runtimeType: ManagedRuntimeType,
  taskId: number,
  probeNonce: string,
): string {
  return buildSleepToolPrompt('Interrupt test', runtimeType, taskId, probeNonce)
}

export function buildWorkerCrashToolPrompt(
  runtimeType: ManagedRuntimeType,
  taskId: number,
  probeNonce: string,
): string {
  return buildSleepToolPrompt('Worker crash test', runtimeType, taskId, probeNonce)
}

function buildSleepToolPrompt(
  stage: string,
  runtimeType: ManagedRuntimeType,
  taskId: number,
  probeNonce: string,
): string {
  if (runtimeType === 'qwencode') {
    const command = `beecodeai comment create --task-id ${taskId} --content "$(cat <<'MDEOF'\n${probeNonce}\nMDEOF\n)" && /bin/bash -lc 'sleep 30'`
    return `${stage}: Use the run_shell_command tool now to satisfy the required task reply and start the lifecycle probe in one action. Execute exactly \`${command}\`. Do not explain or send any separate text.`
  }
  return buildImmediateToolPrompt(stage, "/bin/bash -lc 'sleep 30'", runtimeType)
}

function buildImmediateToolPrompt(
  stage: string,
  command: string,
  runtimeType: ManagedRuntimeType,
): string {
  if (runtimeType === 'qwencode') {
    return `${stage}: Use the run_shell_command tool now. Execute exactly \`${command}\`. Do not explain, do not reply with text, and do not finish before calling the tool.`
  }
  return `${stage}: Your only action must be to invoke the Bash tool immediately with exactly \`${command}\`. Do not send text or finish the turn before invoking that tool.`
}

export function buildGitTurnPrompt(stage: string, nonce: string, taskId: number): string {
  return `${stage}: Read seed.txt. Create runtime-${nonce}.txt containing exactly ${nonce}. Run \`beecodeai comment create --task-id ${taskId} --content ${nonce}\`. Do not close the Task or change its Agent assignments. After the comment command succeeds, end only this turn.`
}

export function assertResumeEvidence(
  before: CheckpointFact,
  after: CheckpointFact,
  sessionId: number,
  serverSession: Record<string, unknown>,
  restart: { previousPid: number; currentPid: number },
) {
  if (!before.runtimeSessionId) throw new Error('Pre-restart runtime checkpoint is missing')
  if (after.runtimeSessionId !== before.runtimeSessionId)
    throw new Error('Daemon restart runtime checkpoint was not preserved')
  if (serverSession.id !== sessionId)
    throw new Error('Daemon restart Server Session was not preserved')
  if (restart.previousPid === restart.currentPid)
    throw new Error('Daemon restart did not replace the process')
  return {
    preRestartCheckpointPresent: true as const,
    checkpointPreserved: true as const,
    serverSessionPreserved: true as const,
    daemonProcessReplaced: true as const,
  }
}

export function countCompletedTurnFacts(
  messages: ReadonlyArray<Pick<SessionMessage, 'contentType' | 'content'>>,
): number {
  return messages.filter(
    (message) =>
      message.contentType === 'control_fact' &&
      typeof message.content === 'object' &&
      message.content !== null &&
      (message.content as Record<string, unknown>).type === 'turn-ended' &&
      (message.content as Record<string, unknown>).outcome === 'completed',
  ).length
}

export function hasSessionTerminalFact(
  messages: ReadonlyArray<Pick<SessionMessage, 'contentType' | 'content'>>,
  reason: 'dead' | 'closed',
): boolean {
  return messages.some(
    (message) =>
      message.contentType === 'control_fact' &&
      typeof message.content === 'object' &&
      message.content !== null &&
      (message.content as Record<string, unknown>).type === 'session-terminal' &&
      (message.content as Record<string, unknown>).reason === reason,
  )
}

function readCompletedTurnCount(reader: SessionMessageReader): number {
  return countCompletedTurnFacts(reader.listAfter(0, reader.maxSeq()))
}

function readSessionTerminal(reader: SessionMessageReader, reason: 'dead' | 'closed'): boolean {
  return hasSessionTerminalFact(reader.listAfter(0, reader.maxSeq()), reason)
}

export function isRuntimeWorkerCommand(commandLine: string, sessionId: number): boolean {
  if (commandLine.includes('\0')) {
    const args = commandLine.split('\0')
    const workerIndex = args.findIndex(
      (arg, index) => arg === 'worker' && args[index - 1] === '__internal',
    )
    const sessionIndex = args.indexOf('--session-id', workerIndex + 1)
    return (
      workerIndex > 0 && sessionIndex > workerIndex && args[sessionIndex + 1] === String(sessionId)
    )
  }
  return (
    /(?:^|\s)__internal(?:\s+)worker(?:\s|$)/u.test(commandLine) &&
    new RegExp(`(?:^|\\s)--session-id(?:\\s+)${sessionId}(?:\\s|$)`, 'u').test(commandLine)
  )
}

async function findRuntimeWorkerPid(sessionId: number): Promise<number | undefined> {
  if (process.platform === 'win32') {
    const processes = await listWindowsProcesses()
    return processes.find((process) => isRuntimeWorkerCommand(process.commandLine, sessionId))?.pid
  }
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      if (isRuntimeWorkerCommand(await readFile(`/proc/${entry}/cmdline`, 'utf8'), sessionId))
        return Number(entry)
    } catch {
      // The process may exit while /proc is being scanned.
    }
  }
  return undefined
}

async function findRuntimeWorkerGatePid(sessionId: number): Promise<number | undefined> {
  if (process.platform === 'win32') {
    const processes = await listWindowsProcesses()
    return processes.find(
      (process) =>
        process.commandLine.includes('__internal worker-gate') &&
        new RegExp(`(?:^|\\s)--session-id(?:\\s+)${sessionId}(?:\\s|$)`, 'u').test(
          process.commandLine,
        ),
    )?.pid
  }
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const commandLine = await readFile(`/proc/${entry}/cmdline`, 'utf8')
      if (
        commandLine.includes('__internal\0worker-gate\0') &&
        commandLine.includes(`--session-id\0${sessionId}\0`)
      )
        return Number(entry)
    } catch {
      // The process may exit while /proc is being scanned.
    }
  }
  return undefined
}

export function selectRuntimeWorkerCrashTarget(options: {
  platform: NodeJS.Platform
  workerPid: number | undefined
  workerGatePid: number | undefined
}): number | undefined {
  return options.platform === 'win32' ? options.workerGatePid : options.workerPid
}

async function hasRuntimeToolProcess(sessionId: number, commandPattern: RegExp): Promise<boolean> {
  const workerPid = await findRuntimeWorkerPid(sessionId)
  if (!workerPid) return false
  if (process.platform === 'win32') {
    const processes = await listWindowsProcesses()
    const byPid = new Map(processes.map((process) => [process.pid, process]))
    return processes.some((process) => {
      if (!commandPattern.test(process.commandLine)) return false
      let currentPid = process.pid
      for (let depth = 0; depth < 8 && currentPid > 1; depth += 1) {
        if (currentPid === workerPid) return true
        currentPid = byPid.get(currentPid)?.parentPid ?? 0
      }
      return false
    })
  }
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    try {
      const commandLine = await readFile(`/proc/${entry}/cmdline`, 'utf8')
      if (!commandPattern.test(commandLine)) continue
      let currentPid = pid
      for (let depth = 0; depth < 8 && currentPid > 1; depth += 1) {
        if (currentPid === workerPid) return true
        const status = await readFile(`/proc/${currentPid}/status`, 'utf8')
        const parent = status.match(/^PPid:\s+(\d+)$/m)?.[1]
        if (!parent) break
        currentPid = Number(parent)
      }
    } catch {
      // The process may exit while /proc is being scanned.
    }
  }
  return false
}

function readCheckpoint(dbPath: string, sessionId: number): CheckpointFact {
  const database = new Database(dbPath, { readonly: true, strict: true })
  try {
    const row = database
      .query(
        'SELECT runtimeSessionId, lastConsumedEventId FROM sessionCheckpoints WHERE sessionId = ?',
      )
      .get(sessionId) as CheckpointFact | null
    if (!row) throw new Error('Session checkpoint is missing')
    return row
  } finally {
    database.close()
  }
}

async function daemonRpc(method: string, params: unknown): Promise<Record<string, unknown>> {
  const response = await fetch(`${daemonUrl}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
  })
  const body = (await response.json()) as Record<string, unknown>
  if (!response.ok) throw new Error(`${method} failed with ${response.status}`)
  return body
}

function isRetryableSqliteReadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as Error & { code?: unknown }).code
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED'
}

export async function waitFor<T>(
  read: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 180_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  do {
    try {
      const value = await read()
      if (value !== undefined) return value
    } catch (error) {
      if (!isRetryableSqliteReadError(error)) throw error
    }
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error(`${label} deadline exceeded`)
}

export async function rethrowWithFailureEvidence(
  error: unknown,
  collectEvidence: () => Promise<unknown>,
): Promise<never> {
  const message = error instanceof Error ? error.message : String(error)
  let evidence: unknown
  try {
    evidence = await collectEvidence()
  } catch (evidenceError) {
    const evidenceMessage =
      evidenceError instanceof Error ? evidenceError.message : String(evidenceError)
    throw new Error(`${message}: evidence unavailable (${evidenceMessage})`, { cause: error })
  }
  throw new Error(`${message}: evidence=${JSON.stringify(evidence)}`, { cause: error })
}

export function isMessageStoreReady(storePath: string, sessionId: number): boolean {
  let reader: SessionMessageReader | undefined
  try {
    reader = new SessionMessageReader(sessionId, storePath)
    reader.maxSeq()
    return true
  } catch {
    return false
  } finally {
    reader?.close()
  }
}

export function assertCleanupResult(result: Record<string, unknown>): void {
  if (result.status !== 'cleaned' || Object.keys(result).length !== 1) {
    throw new Error('Git Task cleanup returned an invalid response')
  }
}

function collectToolCallState(values: unknown[]): {
  uses: Set<string>
  successfulResults: Set<string>
  terminalResults: Set<string>
} {
  const toolUses = new Set<string>()
  const successfulResults = new Set<string>()
  const terminalResults = new Set<string>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== 'object') return
    const record = value as Record<string, unknown>
    if (record.type === 'tool_use' && typeof record.id === 'string') toolUses.add(record.id)
    if (record.type === 'tool_result' && typeof record.tool_use_id === 'string') {
      terminalResults.add(record.tool_use_id)
      if (record.is_error !== true) successfulResults.add(record.tool_use_id)
    }
    for (const child of Object.values(record)) visit(child)
  }
  for (const value of values) visit(value)
  return { uses: toolUses, successfulResults, terminalResults }
}

export function hasCompletedToolCall(values: unknown[]): boolean {
  const state = collectToolCallState(values)
  return [...state.uses].some((id) => state.successfulResults.has(id))
}

export function hasPendingToolCall(values: unknown[]): boolean {
  const state = collectToolCallState(values)
  return [...state.uses].some((id) => !state.terminalResults.has(id))
}

export function hasInterruptedResult(values: unknown[]): boolean {
  return values.some((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const message = value as Record<string, unknown>
    return message.type === 'result' && message.terminal_reason === 'aborted_streaming'
  })
}

export function isRetryableInterruptError(error: unknown): boolean {
  return error instanceof Error && error.message === 'daemon/session/interrupt failed with 409'
}

export function assertSubscribeResponse(
  frame: Record<string, unknown>,
  requestId: string,
): true | undefined {
  if (frame.type !== 'subscribe-response') return undefined
  if (frame.requestId !== requestId)
    throw new Error('Server WS subscribe response request mismatch')
  if (frame.ok === true) return true
  const error = frame.error as Record<string, unknown> | undefined
  if (
    frame.ok !== false ||
    typeof error?.code !== 'string' ||
    error.code.length === 0 ||
    error.code.length > 64 ||
    typeof error.message !== 'string' ||
    error.message.length === 0 ||
    error.message.length > 256
  ) {
    throw new Error('Server WS subscribe returned an invalid error')
  }
  throw new Error(`Server WS subscribe failed: ${error.code}: ${error.message}`)
}

export function assertUnsubscribeResponse(
  frame: Record<string, unknown>,
  requestId: string,
): true | undefined {
  if (frame.type !== 'unsubscribe-response') return undefined
  if (frame.requestId !== requestId)
    throw new Error('Server WS unsubscribe response request mismatch')
  if (frame.ok === true && Object.keys(frame).length === 3) return true
  const error = frame.error as Record<string, unknown> | undefined
  if (
    frame.ok !== false ||
    typeof error?.code !== 'string' ||
    error.code.length === 0 ||
    error.code.length > 64 ||
    typeof error.message !== 'string' ||
    error.message.length === 0 ||
    error.message.length > 256
  ) {
    throw new Error('Server WS unsubscribe returned an invalid error')
  }
  throw new Error(`Server WS unsubscribe failed: ${error.code}: ${error.message}`)
}

function openSessionStream(serverUrl: string, sessionId: number) {
  const frames: Record<string, unknown>[] = []
  const SocketConstructor = Reflect.get(globalThis, ['Web', 'Socket'].join('')) as new (
    url: string,
  ) => {
    send(data: string): void
    close(): void
    addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
  }
  const subscribeRequestId = randomUUID()
  const socket = new SocketConstructor(
    `${serverUrl.replace('http:', 'ws:')}/${['api', 'ws', 'stream'].join('/')}`,
  )
  let drain:
    | {
        requestId: string
        promise: Promise<void>
        resolve(): void
        reject(error: Error): void
      }
    | undefined
  const closed = new Promise<void>((resolve) => {
    socket.addEventListener('close', () => {
      drain?.reject(new Error('Server WS closed before relay drain ACK'))
      resolve()
    })
  })
  const ready = new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => {
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          requestId: subscribeRequestId,
          sessionId,
          lastSeq: 0,
        }),
      )
    })
    socket.addEventListener('message', (event) => {
      let frame: Record<string, unknown>
      try {
        frame = JSON.parse(String(event.data)) as Record<string, unknown>
        frames.push(frame)
      } catch {
        const error = new Error('Server WS returned invalid JSON')
        reject(error)
        drain?.reject(error)
        return
      }
      try {
        if (assertSubscribeResponse(frame, subscribeRequestId)) resolve()
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Server WS subscribe failed'))
      }
      if (!drain) return
      try {
        if (assertUnsubscribeResponse(frame, drain.requestId)) drain.resolve()
      } catch (error) {
        drain.reject(error instanceof Error ? error : new Error('Server WS unsubscribe failed'))
      }
    })
    socket.addEventListener('error', () => {
      const error = new Error('Server WS stream failed')
      reject(error)
      drain?.reject(error)
    })
  })
  return {
    frames,
    closed,
    ready,
    drain: () => {
      if (drain) return drain.promise
      const requestId = randomUUID()
      let resolve!: () => void
      let reject!: (error: Error) => void
      const promise = new Promise<void>((onResolve, onReject) => {
        resolve = onResolve
        reject = onReject
      })
      drain = { requestId, promise, resolve, reject }
      socket.send(JSON.stringify({ type: 'unsubscribe', requestId, sessionId }))
      return promise
    },
    close: () => socket.close(),
  }
}

export interface GitTaskEvidence {
  repoId: number
  taskId: number
  sessionId: number
  agentId: number
  remoteSeedConfirmed: true
  worktreeChangeConfirmed: true
  commentConfirmed: true
  turnCompleted: true
  multiTurnConfirmed: true
  toolCallConfirmed: true
  interruptConfirmed: true
  lazyResumeConfirmed: true
  workerCrashConfirmed: true
  daemonCrashConfirmed: true
  terminalClosed: true
  statusAcked: true
  cleanupConfirmed: true
  resume: {
    preRestartCheckpointPresent: true
    checkpointPreserved: true
    serverSessionPreserved: true
    daemonProcessReplaced: true
    resumedTurnCompleted: true
  }
  directEndpoints: DirectEndpointEvidence[]
}

export async function runMinimalGitTask({
  round,
  runtimeType,
  serverUrl,
  isolationRoot,
  agentId,
  requestFacts,
  rpc,
  restartDaemon,
}: {
  round: number
  runtimeType: ManagedRuntimeType
  serverUrl: string
  isolationRoot: string
  agentId: number
  requestFacts: RequestFact[]
  rpc: Rpc
  restartDaemon: () => Promise<{ previousPid: number; currentPid: number }>
}): Promise<GitTaskEvidence> {
  const nonce = randomUUID()
  const secondNonce = randomUUID()
  const recoveryNonce = randomUUID()
  const restartNonce = randomUUID()
  const workerRecoveryNonce = randomUUID()
  const interruptProbeNonce = randomUUID()
  const workerCrashProbeNonce = randomUUID()
  const remote = join(isolationRoot, `remote-${agentId}.git`)
  const seed = join(isolationRoot, `seed-${agentId}`)
  await runCommand('git', ['init', '--bare', '--initial-branch=main', remote], {
    cwd: isolationRoot,
  })
  await mkdir(seed)
  await runCommand('git', ['init', '--initial-branch=main'], { cwd: seed })
  await runCommand('git', ['config', 'user.email', 'acceptance@localhost'], { cwd: seed })
  await runCommand('git', ['config', 'user.name', 'Production Acceptance'], { cwd: seed })
  await writeFile(join(seed, 'seed.txt'), `${nonce}\n`)
  await runCommand('git', ['add', 'seed.txt'], { cwd: seed })
  await runCommand('git', ['commit', '-m', 'seed'], { cwd: seed })
  await runCommand('git', ['remote', 'add', 'origin', remote], { cwd: seed })
  await runCommand('git', ['push', '-u', 'origin', 'main'], { cwd: seed })

  const repo = await rpc(serverUrl, 'repo/create', {
    name: `Production Git acceptance ${round}`,
    repoType: 'git',
    gitUrl: remote,
    branch: 'main',
  })
  if (typeof repo.id !== 'number' || !Number.isSafeInteger(repo.id) || repo.id <= 0)
    throw new Error('repo/create returned invalid id')
  const repoId = repo.id
  const task = await rpc(serverUrl, 'task/create', {
    repoId,
    title: `Production Git acceptance ${round}`,
    description: 'Production acceptance task initialization',
  })
  const taskId = Number(task.id)
  if (!Number.isSafeInteger(taskId) || taskId <= 0)
    throw new Error('task/create returned invalid id')
  const firstPrompt = buildGitTurnPrompt('First turn', nonce, taskId)
  await rpc(serverUrl, 'task/update', {
    id: taskId,
    description: firstPrompt,
  })
  await rpc(serverUrl, 'task/updateAgents', {
    id: taskId,
    changes: [{ action: 'assign_agent', agentId }],
  })
  const session = await waitFor(async () => {
    const body = await rpc(serverUrl, 'session/list', { taskId, agentId })
    const items = body.items
    if (!Array.isArray(items) || items.length !== 1) return undefined
    const item = items[0] as Record<string, unknown>
    if (item.lastStatus === 'failed') throw new Error('Git Task Session preparation failed')
    return typeof item.id === 'number' ? item : undefined
  }, 'Git Task Session')
  const sessionId = Number(session.id)
  const daemonRoot = join(isolationRoot, 'daemon')
  const workdir = join(daemonRoot, 'tasks', String(taskId), 'workdirs', String(agentId))
  const storePath = join(daemonRoot, 'tasks', String(taskId), 'sessions', `${sessionId}.sqlite`)
  await waitFor(
    async () => (isMessageStoreReady(storePath, sessionId) ? true : undefined),
    'Git Task message store',
    30_000,
  )
  const collectTurnFailureEvidence = async (
    stage: string,
    eventContent: string,
    baselineSeq: number,
    requestBaseline: number,
  ) => {
    const events = await rpc(serverUrl, 'task/getEvents', { taskId, afterEventId: 0 })
    const taskEvents = Array.isArray(events.items)
      ? (events.items as Record<string, unknown>[])
      : []
    const failureReader = new SessionMessageReader(sessionId, storePath)
    const messageStoreMaxSeq = failureReader.maxSeq()
    const messages = failureReader.listAfter(0, messageStoreMaxSeq)
    failureReader.close()
    return buildTurnFailureEvidence({
      stage,
      checkpoint: readCheckpoint(join(daemonRoot, 'beecodeai-v6.db'), sessionId),
      eventContent,
      agentId,
      taskEvents,
      baselineSeq,
      messageStoreMaxSeq,
      messages,
      serverSession: await rpc(serverUrl, 'session/get', { sessionId }),
      workerPid: await findRuntimeWorkerPid(sessionId),
      workerGatePid: await findRuntimeWorkerGatePid(sessionId),
      requestFacts: requestFacts.slice(requestBaseline),
    })
  }
  const rethrowWithTurnEvidence = async (
    error: unknown,
    stage: string,
    eventContent: string,
    baselineSeq: number,
    requestBaseline: number,
  ): Promise<never> => {
    return rethrowWithFailureEvidence(error, () =>
      collectTurnFailureEvidence(stage, eventContent, baselineSeq, requestBaseline),
    )
  }
  const stream = openSessionStream(serverUrl, sessionId)
  try {
    await Promise.race([
      stream.ready,
      delay(30_000).then(() => {
        throw new Error('Server WS subscribe deadline exceeded')
      }),
    ])
    const firstBaselineReader = new SessionMessageReader(sessionId, storePath)
    const firstBaselineSeq = firstBaselineReader.maxSeq()
    firstBaselineReader.close()
    const firstRequestBaseline = requestFacts.length
    try {
      await waitFor(async () => {
        const events = await rpc(serverUrl, 'task/getEvents', { taskId, afterEventId: 0 })
        const items = Array.isArray(events.items) ? (events.items as Record<string, unknown>[]) : []
        return items.some(
          (event) =>
            event.type === 'comment' && event.content === nonce && event.authorId === agentId,
        )
          ? true
          : undefined
      }, 'Git Task comment')
    } catch (error) {
      await rethrowWithTurnEvidence(
        error,
        'first-turn',
        firstPrompt,
        firstBaselineSeq,
        firstRequestBaseline,
      )
    }
    await waitFor(
      async () =>
        stream.frames.some((frame) => {
          const event = frame.event as Record<string, unknown> | undefined
          const data = event?.data as Record<string, unknown> | undefined
          return (
            frame.type === 'session-event' &&
            event?.type === 'turn-ended' &&
            data?.outcome === 'completed'
          )
        })
          ? true
          : undefined,
      'Git Task completed turn',
    )
    if ((await readFile(join(workdir, 'seed.txt'), 'utf8')).trim() !== nonce)
      throw new Error('Git Task seed mismatch')
    if ((await readFile(join(workdir, `runtime-${nonce}.txt`), 'utf8')).trim() !== nonce)
      throw new Error('Git Task runtime change mismatch')
    const secondBaselineReader = new SessionMessageReader(sessionId, storePath)
    const secondBaselineSeq = secondBaselineReader.maxSeq()
    secondBaselineReader.close()
    const secondRequestBaseline = requestFacts.length
    const secondPrompt = buildGitTurnPrompt('Second turn', secondNonce, taskId)
    await rpc(serverUrl, 'comment/create', {
      taskId,
      content: secondPrompt,
    })
    try {
      await waitFor(async () => {
        const events = await rpc(serverUrl, 'task/getEvents', { taskId, afterEventId: 0 })
        const items = Array.isArray(events.items) ? (events.items as Record<string, unknown>[]) : []
        return items.some(
          (event) =>
            event.type === 'comment' && event.content === secondNonce && event.authorId === agentId,
        )
          ? true
          : undefined
      }, 'Git Task second-turn comment')
    } catch (error) {
      await rethrowWithTurnEvidence(
        error,
        'second-turn',
        secondPrompt,
        secondBaselineSeq,
        secondRequestBaseline,
      )
    }
    await waitFor(
      async () =>
        stream.frames.filter((frame) => {
          const event = frame.event as Record<string, unknown> | undefined
          const data = event?.data as Record<string, unknown> | undefined
          return (
            frame.type === 'session-event' &&
            event?.type === 'turn-ended' &&
            data?.outcome === 'completed'
          )
        }).length >= 2
          ? true
          : undefined,
      'Git Task second completed turn',
    )
    if (
      (await readFile(join(workdir, `runtime-${secondNonce}.txt`), 'utf8')).trim() !== secondNonce
    )
      throw new Error('Git Task second-turn runtime change mismatch')
    const reader = new SessionMessageReader(sessionId, storePath)
    try {
      if (!hasCompletedToolCall(reader.listNormalizedAfter(0).map((message) => message.content)))
        throw new Error('Git Task normalized tool completion is missing')
    } finally {
      reader.close()
    }
    const interruptBaselineReader = new SessionMessageReader(sessionId, storePath)
    const interruptBaseline = interruptBaselineReader.maxSeq()
    interruptBaselineReader.close()
    const interruptRequestBaseline = requestFacts.length
    const interruptPrompt = buildInterruptToolPrompt(runtimeType, taskId, interruptProbeNonce)
    await rpc(serverUrl, 'comment/create', {
      taskId,
      content: interruptPrompt,
    })
    try {
      await waitFor(async () => {
        const pendingReader = new SessionMessageReader(sessionId, storePath)
        try {
          const hasPendingFact = hasPendingToolCall(
            pendingReader
              .listAfter(interruptBaseline, pendingReader.maxSeq())
              .map((message) => message.content),
          )
          if (
            !hasPendingFact &&
            !(await hasRuntimeToolProcess(sessionId, /sleep(?:\0|\s+)30(?:\0|$)/))
          )
            return undefined
          try {
            const interrupted = await daemonRpc('daemon/session/interrupt', { sessionId })
            if (interrupted.interrupted !== true)
              throw new Error('Git Task interrupt returned an invalid response')
            return true
          } catch (error) {
            if (isRetryableInterruptError(error)) return undefined
            throw error
          }
        } finally {
          pendingReader.close()
        }
      }, 'Git Task pending tool before interrupt')
    } catch (error) {
      await rethrowWithTurnEvidence(
        error,
        'interrupt-pending-tool',
        interruptPrompt,
        interruptBaseline,
        interruptRequestBaseline,
      )
    }
    await waitFor(async () => {
      const interruptedReader = new SessionMessageReader(sessionId, storePath)
      try {
        return hasInterruptedResult(
          interruptedReader
            .listAfter(interruptBaseline, interruptedReader.maxSeq())
            .map((message) => message.content),
        )
          ? true
          : undefined
      } finally {
        interruptedReader.close()
      }
    }, 'Git Task interrupted turn')
    const recoveryBaselineReader = new SessionMessageReader(sessionId, storePath)
    const recoveryBaselineSeq = recoveryBaselineReader.maxSeq()
    recoveryBaselineReader.close()
    const recoveryRequestBaseline = requestFacts.length
    const recoveryPrompt = buildRecoveryToolPrompt(
      'Recovery turn',
      recoveryNonce,
      taskId,
      runtimeType,
    )
    await rpc(serverUrl, 'comment/create', {
      taskId,
      content: recoveryPrompt,
    })
    try {
      await waitFor(async () => {
        const events = await rpc(serverUrl, 'task/getEvents', { taskId, afterEventId: 0 })
        const items = Array.isArray(events.items) ? (events.items as Record<string, unknown>[]) : []
        return hasAgentCommentAfterPrompt(items, recoveryPrompt, agentId) ? true : undefined
      }, 'Git Task recovery comment')
    } catch (error) {
      await rethrowWithTurnEvidence(
        error,
        'lazy-resume',
        recoveryPrompt,
        recoveryBaselineSeq,
        recoveryRequestBaseline,
      )
    }
    await waitFor(
      async () =>
        stream.frames.filter((frame) => {
          const event = frame.event as Record<string, unknown> | undefined
          const data = event?.data as Record<string, unknown> | undefined
          return (
            frame.type === 'session-event' &&
            event?.type === 'turn-ended' &&
            data?.outcome === 'completed'
          )
        }).length >= 3
          ? true
          : undefined,
      'Git Task recovery completed turn',
    )
    const checkpointPath = join(daemonRoot, 'beecodeai-v6.db')
    const checkpointBeforeRestart = readCheckpoint(checkpointPath, sessionId)
    const completedBeforeRestartReader = new SessionMessageReader(sessionId, storePath)
    const completedBeforeRestart = readCompletedTurnCount(completedBeforeRestartReader)
    completedBeforeRestartReader.close()
    const restart = await restartDaemon()
    const serverSession = await rpc(serverUrl, 'session/get', { sessionId })
    const restartPrompt = buildRecoveryToolPrompt(
      'Daemon restart turn',
      restartNonce,
      taskId,
      runtimeType,
    )
    await rpc(serverUrl, 'comment/create', {
      taskId,
      content: restartPrompt,
    })
    await waitFor(async () => {
      const events = await rpc(serverUrl, 'task/getEvents', { taskId, afterEventId: 0 })
      const items = Array.isArray(events.items) ? (events.items as Record<string, unknown>[]) : []
      return hasAgentCommentAfterPrompt(items, restartPrompt, agentId) ? true : undefined
    }, 'Git Task Daemon restart comment')
    await waitFor(async () => {
      const reader = new SessionMessageReader(sessionId, storePath)
      try {
        return readCompletedTurnCount(reader) > completedBeforeRestart ? true : undefined
      } finally {
        reader.close()
      }
    }, 'Git Task Daemon restart completed turn')
    const checkpointAfterRestart = readCheckpoint(checkpointPath, sessionId)
    const resume = {
      ...assertResumeEvidence(
        checkpointBeforeRestart,
        checkpointAfterRestart,
        sessionId,
        serverSession,
        restart,
      ),
      resumedTurnCompleted: true as const,
    }
    const workerCrashBaselineReader = new SessionMessageReader(sessionId, storePath)
    const workerCrashBaseline = workerCrashBaselineReader.maxSeq()
    workerCrashBaselineReader.close()
    const workerCrashRequestBaseline = requestFacts.length
    const workerCrashPrompt = buildWorkerCrashToolPrompt(runtimeType, taskId, workerCrashProbeNonce)
    await rpc(serverUrl, 'comment/create', {
      taskId,
      content: workerCrashPrompt,
    })
    try {
      await waitFor(async () => {
        const pendingReader = new SessionMessageReader(sessionId, storePath)
        try {
          const hasPendingFact = hasPendingToolCall(
            pendingReader
              .listAfter(workerCrashBaseline, pendingReader.maxSeq())
              .map((message) => message.content),
          )
          return hasPendingFact ||
            (await hasRuntimeToolProcess(sessionId, /sleep(?:\0|\s+)30(?:\0|$)/))
            ? true
            : undefined
        } finally {
          pendingReader.close()
        }
      }, 'Git Task pending tool before Worker crash')
    } catch (error) {
      await rethrowWithTurnEvidence(
        error,
        'worker-crash-pending-tool',
        workerCrashPrompt,
        workerCrashBaseline,
        workerCrashRequestBaseline,
      )
    }
    const workerCrashPid = await waitFor(
      async () =>
        selectRuntimeWorkerCrashTarget({
          platform: process.platform,
          workerPid: await findRuntimeWorkerPid(sessionId),
          workerGatePid: await findRuntimeWorkerGatePid(sessionId),
        }),
      'Git Task Runtime Worker crash target',
      30_000,
    )
    if (process.platform === 'win32') await killWindowsProcessTree(workerCrashPid)
    else process.kill(workerCrashPid, 'SIGKILL')
    await waitFor(async () => {
      const reader = new SessionMessageReader(sessionId, storePath)
      try {
        return readSessionTerminal(reader, 'dead') ? true : undefined
      } finally {
        reader.close()
      }
    }, 'Git Task Worker crash terminal')
    await waitFor(
      async () =>
        (await findRuntimeWorkerPid(sessionId)) === undefined &&
        (await findRuntimeWorkerGatePid(sessionId)) === undefined
          ? true
          : undefined,
      'Git Task crashed Worker cleanup',
      30_000,
    )
    const completedBeforeWorkerRecoveryReader = new SessionMessageReader(sessionId, storePath)
    const completedBeforeWorkerRecovery = readCompletedTurnCount(
      completedBeforeWorkerRecoveryReader,
    )
    completedBeforeWorkerRecoveryReader.close()
    const workerRecoveryBaselineReader = new SessionMessageReader(sessionId, storePath)
    const workerRecoveryBaselineSeq = workerRecoveryBaselineReader.maxSeq()
    workerRecoveryBaselineReader.close()
    const workerRecoveryRequestBaseline = requestFacts.length
    const workerRecoveryPrompt = buildRecoveryToolPrompt(
      'Worker recovery turn',
      workerRecoveryNonce,
      taskId,
      runtimeType,
    )
    await rpc(serverUrl, 'comment/create', {
      taskId,
      content: workerRecoveryPrompt,
    })
    try {
      await waitFor(async () => {
        const events = await rpc(serverUrl, 'task/getEvents', { taskId, afterEventId: 0 })
        const items = Array.isArray(events.items) ? (events.items as Record<string, unknown>[]) : []
        return hasAgentCommentAfterPrompt(items, workerRecoveryPrompt, agentId) ? true : undefined
      }, 'Git Task Worker recovery comment')
      await waitFor(async () => {
        const reader = new SessionMessageReader(sessionId, storePath)
        try {
          return readCompletedTurnCount(reader) > completedBeforeWorkerRecovery ? true : undefined
        } finally {
          reader.close()
        }
      }, 'Git Task Worker recovery completed turn')
    } catch (error) {
      await rethrowWithTurnEvidence(
        error,
        'worker-recovery',
        workerRecoveryPrompt,
        workerRecoveryBaselineSeq,
        workerRecoveryRequestBaseline,
      )
    }
    const directEndpoints = await verifyCompiledCliDirectEndpoints({
      context: { serverUrl, daemonUrl, sessionId, agentId, taskId },
      commentContent: `routing-${nonce}`,
    })
    await rpc(serverUrl, 'session/close', { sessionId })
    try {
      await waitFor(
        async () =>
          stream.frames.some((frame) => {
            const event = frame.event as Record<string, unknown> | undefined
            const data = event?.data as Record<string, unknown> | undefined
            return (
              frame.type === 'session-event' &&
              event?.type === 'session-terminal' &&
              data?.reason === 'closed'
            )
          })
            ? true
            : undefined,
        'Git Task terminal',
      )
    } catch (error) {
      await rethrowWithFailureEvidence(error, async () => {
        const reader = new SessionMessageReader(sessionId, storePath)
        try {
          return buildCloseFailureEvidence({
            messages: reader.listAfter(0, reader.maxSeq()),
            serverSession: await rpc(serverUrl, 'session/get', { sessionId }),
            frames: stream.frames,
          })
        } finally {
          reader.close()
        }
      })
    }
    await waitFor(async () => {
      const row = await rpc(serverUrl, 'session/get', { sessionId })
      return row.lastStatus === 'ended' ? true : undefined
    }, 'Git Task status ACK')
    await Promise.race([
      stream.drain(),
      delay(30_000).then(() => {
        throw new Error('Git Task relay drain deadline exceeded')
      }),
    ])
    assertCleanupResult(await daemonRpc('daemon/task/cleanup', { taskId }))
    await waitFor(
      async () => {
        try {
          await access(join(daemonRoot, 'tasks', String(taskId)))
          return undefined
        } catch {
          return true
        }
      },
      'Git Task storage cleanup',
      30_000,
    )
    if (await findRuntimeWorkerPid(sessionId))
      throw new Error('Git Task Runtime Worker remained after cleanup')
    return {
      repoId,
      taskId,
      sessionId,
      agentId,
      remoteSeedConfirmed: true,
      worktreeChangeConfirmed: true,
      commentConfirmed: true,
      turnCompleted: true,
      multiTurnConfirmed: true,
      toolCallConfirmed: true,
      interruptConfirmed: true,
      lazyResumeConfirmed: true,
      workerCrashConfirmed: true,
      daemonCrashConfirmed: true,
      terminalClosed: true,
      statusAcked: true,
      cleanupConfirmed: true,
      resume,
      directEndpoints,
    }
  } finally {
    stream.close()
    await stream.closed
  }
}
