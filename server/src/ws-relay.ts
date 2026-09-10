import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { IdSchema } from './business-shared.js'
import { computers, sessions } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'

const streamIdentity = z
  .object({
    sessionId: IdSchema,
    seq: z.number().int().safe().positive(),
    type: z.string().min(1),
    data: z.unknown(),
  })
  .passthrough()
const knownStreamData = {
  SDKMessage: z.unknown(),
  SessionTerminated: z
    .object({
      reason: z.enum(['dead', 'closed']),
      closeCause: z.string().optional(),
      error: z.object({ code: z.string(), message: z.string() }).passthrough().optional(),
    })
    .passthrough(),
  UserPrompt: z.object({ text: z.string() }).passthrough(),
} satisfies Record<string, z.ZodType>
function parseStreamEvent(value: unknown) {
  const identity = streamIdentity.safeParse(value)
  if (!identity.success) throw new RelayProtocolError('InvalidSseEvent', {})
  const schema = knownStreamData[identity.data.type as keyof typeof knownStreamData]
  if (schema && !schema.safeParse(identity.data.data).success)
    throw new RelayProtocolError('InvalidSseEvent', {})
  return identity.data
}
function isSessionTerminal(event: ReturnType<typeof parseStreamEvent>): boolean {
  return event.type === 'session-terminal' || event.type === 'SessionTerminated'
}
const errorFrame = (type: string, requestId: string, code: string, message: string) => ({
  type,
  requestId,
  ok: false,
  error: { code, message },
})
export class RelayProtocolError extends Error {
  constructor(
    public readonly code: string,
    public readonly metadata: Record<string, string | number>,
  ) {
    super(code)
  }
}
export class RelayTransportError extends Error {
  constructor(
    public readonly lastSeq: number,
    cause: unknown,
  ) {
    super('DaemonRelayInterrupted', { cause })
  }
}
export function logRelayError(input: {
  requestId: string
  sessionId: number
  endpoint: string
  phase: 'connect' | 'stream'
  error: unknown
}) {
  const protocol = input.error instanceof RelayProtocolError ? input.error : undefined
  console.error(
    JSON.stringify({
      level: 'error',
      relay: 'session-message',
      requestId: input.requestId,
      sessionId: input.sessionId,
      endpoint: new URL(input.endpoint).origin,
      phase: input.phase,
      error_code:
        protocol?.code ?? (input.error instanceof Error ? input.error.name : 'UnknownError'),
      ...(protocol?.metadata ?? {}),
    }),
  )
}
class SseParser {
  private decoder = new TextDecoder('utf-8', { fatal: true })
  private text = ''
  push(chunk: Uint8Array, final = false) {
    try {
      this.text += this.decoder.decode(chunk, { stream: !final })
    } catch {
      throw new RelayProtocolError('InvalidUtf8', {})
    }
    const out: string[] = []
    while (true) {
      const match = /\r?\n\r?\n/.exec(this.text)
      if (!match || match.index === undefined) break
      out.push(this.text.slice(0, match.index))
      this.text = this.text.slice(match.index + match[0].length)
    }
    if (final && this.text.trim()) throw new RelayProtocolError('IncompleteSseEvent', {})
    return out
  }
}
function parseBlock(block: string) {
  let id: string | undefined, event: string | undefined
  const data: string[] = []
  for (const line of block.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue
    const separator = line.indexOf(':')
    const field = separator < 0 ? line : line.slice(0, separator)
    let value = separator < 0 ? '' : line.slice(separator + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') id = value
    else if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  if (!id || event !== 'session-message' || data.length === 0)
    throw new RelayProtocolError('InvalidSseEvent', {})
  return { id, data: data.join('\n') }
}
function daemonError(error: unknown) {
  if (error instanceof DOMException && error.name === 'TimeoutError')
    return ['DaemonTimeout', 'Daemon request timed out'] as const
  return ['ComputerOffline', 'Daemon is unreachable'] as const
}
export async function openRelay(
  deps: ServerDependencies,
  sessionId: number,
  lastSeq: number,
  requestId: string,
  controller: AbortController,
  sendFrame: (value: unknown) => Promise<void>,
  announce = true,
): Promise<{ lastSeq: number; subscribed: boolean; terminal: boolean }> {
  const [row] = await deps.db.orm
    .select({
      lastStatus: sessions.lastStatus,
      daemonEndpoint: computers.daemonEndpoint,
      computerToken: computers.computerToken,
    })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(eq(sessions.id, sessionId))
  if (!row) {
    await sendFrame(
      errorFrame('subscribe-response', requestId, 'SessionNotFound', 'Session not found'),
    )
    return { lastSeq, subscribed: false, terminal: false }
  }
  if (!row.daemonEndpoint || !row.computerToken) {
    await sendFrame(
      errorFrame('subscribe-response', requestId, 'ComputerOffline', 'Computer is offline'),
    )
    return { lastSeq, subscribed: false, terminal: false }
  }
  let response: Response
  try {
    response = await fetch(
      `${row.daemonEndpoint.replace(/\/+$/, '')}/api/daemon/session/messagesStream`,
      {
        method: 'POST',
        headers: {
          authorization: `Computer ${row.computerToken}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
          'x-request-id': requestId,
        },
        body: JSON.stringify({ sessionId: sessionId, afterSeq: lastSeq }),
        signal: controller.signal,
      },
    )
  } catch (error) {
    if (controller.signal.aborted) return { lastSeq, subscribed: false, terminal: false }
    if (!announce) throw new RelayTransportError(lastSeq, error)
    const [code, message] = daemonError(error)
    await sendFrame(errorFrame('subscribe-response', requestId, code, message))
    return { lastSeq, subscribed: false, terminal: false }
  }
  if (controller.signal.aborted) return { lastSeq, subscribed: false, terminal: false }
  if (!response.ok) {
    let body: unknown
    try {
      body = await response.json()
    } catch {
      body = null
    }
    const parsed = z.object({ code: z.string(), message: z.string() }).safeParse(body)
    if (!announce) throw new RelayTransportError(lastSeq, new Error('DaemonRelayUnavailable'))
    await sendFrame(
      errorFrame(
        'subscribe-response',
        requestId,
        parsed.success ? parsed.data.code : 'InvalidDaemonResponse',
        parsed.success ? parsed.data.message : 'Daemon returned an invalid error',
      ),
    )
    return { lastSeq, subscribed: false, terminal: false }
  }
  if (controller.signal.aborted) return { lastSeq, subscribed: false, terminal: false }
  if (
    !response.headers.get('content-type')?.toLowerCase().startsWith('text/event-stream') ||
    !response.body
  ) {
    await sendFrame(
      errorFrame(
        'subscribe-response',
        requestId,
        'InvalidDaemonResponse',
        'Daemon returned an invalid SSE response',
      ),
    )
    return { lastSeq, subscribed: false, terminal: false }
  }
  const status =
    (
      {
        preparing: 'preparing',
        idle: 'idle',
        turn_running: 'turn-running',
        turn_error: 'turn-error',
        ended: 'ended',
        failed: 'failed',
        not_running: 'idle',
      } as Record<string, string>
    )[row.lastStatus ?? 'not_running'] ?? 'idle'
  if (announce)
    await sendFrame({ type: 'subscribe-response', requestId, ok: true, result: { status } })
  const parser = new SseParser(),
    reader = response.body.getReader()
  let last = lastSeq
  let terminalCandidate = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      const blocks = parser.push(value ?? new Uint8Array(), done)
      for (const block of blocks) {
        const parsed = parseBlock(block)
        const id = Number(parsed.id)
        let json: unknown
        try {
          json = JSON.parse(parsed.data)
        } catch {
          throw new RelayProtocolError('InvalidSseJson', {})
        }
        const event = parseStreamEvent(json)
        if (
          !Number.isSafeInteger(id) ||
          id !== event.seq ||
          event.sessionId !== sessionId ||
          event.seq <= last
        )
          throw new RelayProtocolError('InvalidSseSequence', {
            expected_afterSeq: last,
            actual_seq: event.seq,
          })
        await sendFrame({ type: 'session-event', event })
        last = event.seq
        if (isSessionTerminal(event)) terminalCandidate = true
      }
      if (done) break
    }
  } catch (error) {
    if (controller.signal.aborted) return { lastSeq: last, subscribed: true, terminal: false }
    if (error instanceof RelayProtocolError) throw error
    throw new RelayTransportError(last, error)
  } finally {
    reader.releaseLock()
  }
  if (!terminalCandidate) return { lastSeq: last, subscribed: true, terminal: false }
  const [current] = await deps.db.orm
    .select({ desiredState: sessions.desiredState })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
  return {
    lastSeq: last,
    subscribed: true,
    terminal: current?.desiredState !== 'active',
  }
}
