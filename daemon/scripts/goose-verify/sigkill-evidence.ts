import { strict as assert } from 'node:assert'
import { waitFor } from '../shared/goose-verifier-process'
import type { ProviderRequest } from './sigkill-provider'

interface MessageRecord {
  kind: string
  contentType: string
  content: unknown
}

export interface SigkillMessageEvidence {
  toolCallId: string
  updateStatus: string
  hasToolCall: boolean
  hasToolCallUpdate: boolean
}

export async function waitForToolCallUpdate(
  readMessages: () => MessageRecord[],
  toolCallId: string,
  expectedStatus: string,
  timeoutMs: number,
): Promise<void> {
  await waitFor(
    () =>
      readMessages().some((message) => {
        if (message.kind !== 'raw') return false
        const content = message.content as Record<string, unknown>
        return (
          content.sessionUpdate === 'tool_call_update' &&
          content.toolCallId === toolCallId &&
          content.status === expectedStatus
        )
      }),
    timeoutMs,
    `tool_call_update(${toolCallId}) status=${expectedStatus}`,
  )
}

export function assertSigkillMessageEvidence(
  messages: MessageRecord[],
  providerToolUseId: string,
  expectedStatus: string,
): SigkillMessageEvidence {
  const toolCall = messages.find((message) => {
    if (message.kind !== 'raw') return false
    return (message.content as Record<string, unknown>).sessionUpdate === 'tool_call'
  })
  const toolCallId = toolCall
    ? String((toolCall.content as Record<string, unknown>).toolCallId)
    : ''
  assert(toolCallId, 'No tool_call found in Message Store')

  const toolCallUpdate = messages.find((message) => {
    if (message.kind !== 'raw') return false
    const content = message.content as Record<string, unknown>
    return (
      content.sessionUpdate === 'tool_call_update' &&
      content.toolCallId === toolCallId &&
      content.status === expectedStatus
    )
  })
  assert(toolCallUpdate, 'Missing matching tool_call_update in Message Store')
  const updateStatus = String(
    (toolCallUpdate.content as Record<string, unknown>).status ?? 'unknown',
  )
  assert.equal(updateStatus, expectedStatus, 'Unexpected tool_call_update status')
  assert.equal(providerToolUseId, toolCallId, 'Provider tool_use.id and Message Store ID differ')

  return {
    toolCallId,
    updateStatus,
    hasToolCall: true,
    hasToolCallUpdate: true,
  }
}

export async function assertProviderToolResult(options: {
  requests: ProviderRequest[]
  killAt: number
  toolUseId: string
  uniqueOutput: string
  timeoutMs: number
}): Promise<void> {
  let resultContent = ''
  await waitFor(
    () => {
      for (const request of options.requests) {
        if (request.timestamp < options.killAt || !request.body) continue
        const messages = (request.body.messages ?? []) as Array<Record<string, unknown>>
        for (const message of messages) {
          if (!Array.isArray(message.content)) continue
          for (const block of message.content) {
            if (block.type !== 'tool_result' || block.tool_use_id !== options.toolUseId) continue
            resultContent =
              typeof block.content === 'string'
                ? block.content
                : JSON.stringify(block.content ?? '')
            if (resultContent.includes(options.uniqueOutput)) return true
          }
        }
      }
      return false
    },
    options.timeoutMs,
    `provider tool_result(${options.toolUseId})`,
    100,
  )
  assert(resultContent.includes(options.uniqueOutput), 'Provider tool_result lost shell output')
}
