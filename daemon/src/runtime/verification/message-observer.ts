import type { SessionMessage } from '../../session/message-store/types'

export interface RuntimeVerificationMessageSnapshot {
  readonly userPromptCount: number
  readonly userPromptSeqs: readonly number[]
  readonly assistantMessages: ReadonlyArray<{
    readonly id: string | null
    readonly seq: number
    readonly text: string
  }>
  readonly toolUses: ReadonlyArray<{ readonly id: string; readonly seq: number }>
  readonly toolResults: ReadonlyArray<{
    readonly toolUseId: string
    readonly seq: number
    readonly isError: boolean
  }>
  readonly interruptedResultSeqs: readonly number[]
  readonly turnStartedCount: number
  readonly consumedInputIds: readonly string[]
  readonly turnEnded: ReadonlyArray<{
    readonly seq: number
    readonly outcome: 'completed' | 'turn-error'
  }>
  readonly terminals: ReadonlyArray<{
    readonly seq: number
    readonly reason: 'closed' | 'dead'
    readonly workerInstanceId?: string
  }>
  readonly invariantViolations: readonly string[]
}

interface ContentBlock {
  readonly type?: unknown
  readonly id?: unknown
  readonly tool_use_id?: unknown
  readonly text?: unknown
  readonly is_error?: unknown
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : undefined
}

function contentBlocks(message: Record<string, unknown>): ContentBlock[] {
  const envelope = record(message.message)
  const content = envelope?.content
  return Array.isArray(content) ? (content as ContentBlock[]) : []
}

export function inspectRuntimeVerificationMessages(
  messages: readonly SessionMessage[],
): RuntimeVerificationMessageSnapshot {
  let userPromptCount = 0
  const userPromptSeqs: number[] = []
  const assistantMessages: Array<{ id: string | null; seq: number; text: string }> = []
  const toolUses: Array<{ id: string; seq: number }> = []
  const toolResults: Array<{ toolUseId: string; seq: number; isError: boolean }> = []
  const interruptedResultSeqs: number[] = []
  const turnEnded: Array<{ seq: number; outcome: 'completed' | 'turn-error' }> = []
  let turnStartedCount = 0
  const consumedInputIds: string[] = []
  const terminals: Array<{
    seq: number
    reason: 'closed' | 'dead'
    workerInstanceId?: string
  }> = []
  const assistantIdCounts = new Map<string, number>()

  for (const row of messages) {
    const value = record(row.content)
    if (!value) continue
    if (row.kind === 'normalized' && row.contentType === 'user_prompt') {
      userPromptCount++
      userPromptSeqs.push(row.seq)
    }
    if (row.kind === 'raw' && row.contentType === 'control_fact') {
      if (value.type === 'TurnStarted') {
        turnStartedCount += 1
      }
      if (value.type === 'InputConsumed' && typeof value.inputId === 'string') {
        consumedInputIds.push(value.inputId)
      }
      if (
        value.type === 'TurnEnded' &&
        (value.outcome === 'completed' || value.outcome === 'turn-error')
      ) {
        turnEnded.push({ seq: row.seq, outcome: value.outcome })
      }
      if (
        value.type === 'SessionTerminated' &&
        (value.reason === 'closed' || value.reason === 'dead')
      ) {
        terminals.push({
          seq: row.seq,
          reason: value.reason,
          ...(typeof value.workerInstanceId === 'string'
            ? { workerInstanceId: value.workerInstanceId }
            : {}),
        })
      }
    }
    if (row.kind !== 'normalized' || row.contentType !== 'sdk_message') continue
    if (
      value.type === 'result' &&
      (value.terminal_reason === 'aborted_streaming' || value.terminal_reason === 'aborted_tools')
    ) {
      interruptedResultSeqs.push(row.seq)
    }

    const blocks = contentBlocks(value)
    if (value.type === 'assistant') {
      const envelope = record(value.message)
      const id = typeof envelope?.id === 'string' ? envelope.id : null
      if (id) assistantIdCounts.set(id, (assistantIdCounts.get(id) ?? 0) + 1)
      assistantMessages.push({
        id,
        seq: row.seq,
        text: blocks
          .filter((block) => block.type === 'text' && typeof block.text === 'string')
          .map((block) => block.text as string)
          .join(''),
      })
    }
    for (const block of blocks) {
      if (block.type === 'tool_use' && typeof block.id === 'string') {
        toolUses.push({ id: block.id, seq: row.seq })
      }
      if (block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        toolResults.push({
          toolUseId: block.tool_use_id,
          seq: row.seq,
          isError: block.is_error === true,
        })
      }
    }
  }

  const invariantViolations = [...assistantIdCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id, count]) => `normalized assistant message id ${id} was committed ${count} times`)

  return {
    userPromptCount,
    userPromptSeqs,
    assistantMessages,
    toolUses,
    toolResults,
    interruptedResultSeqs,
    turnStartedCount,
    consumedInputIds,
    turnEnded,
    terminals,
    invariantViolations,
  }
}

export async function waitForRuntimeVerificationMessages(options: {
  readonly read: () => readonly SessionMessage[]
  readonly accept: (snapshot: RuntimeVerificationMessageSnapshot) => boolean
  readonly timeoutMs: number
  readonly pollIntervalMs?: number
  readonly description: string
}): Promise<RuntimeVerificationMessageSnapshot> {
  const deadline = Date.now() + options.timeoutMs
  let snapshot = inspectRuntimeVerificationMessages(options.read())
  while (!options.accept(snapshot) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollIntervalMs ?? 100))
    snapshot = inspectRuntimeVerificationMessages(options.read())
  }
  if (!options.accept(snapshot)) {
    throw new Error(
      `Timed out waiting for ${options.description}; final snapshot=${JSON.stringify(snapshot)}`,
    )
  }
  return snapshot
}
