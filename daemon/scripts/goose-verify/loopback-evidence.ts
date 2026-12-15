import { strict as assert } from 'node:assert'
import type { RecordedRequest } from './loopback-provider'
import type { GooseLoopbackMode, GooseLoopbackTool } from './loopback-tool-fixture'

interface MessageRecord {
  kind: string
  contentType: string
  content: unknown
}

interface LoopbackEvidenceOptions {
  messages: MessageRecord[]
  normalizedTypes: string[]
  recordedRequests: RecordedRequest[]
  verifiedToolResult: string
  expectedToolEvidence: string
  uniqueError: string
  workdir: string
  mode: GooseLoopbackMode
  tool: GooseLoopbackTool
  counts: { conversation: number; title: number; toolSummary: number; models: number }
}

export interface LoopbackEvidence {
  secondConversationVerified: boolean
  hasToolCallEvent: boolean
  toolCallUpdateStatus: string
  hasToolOutputInNormalized: boolean
  turnEndedFact: boolean
  hasSdkMessage: boolean
}

export function assertLoopbackEvidence(options: LoopbackEvidenceOptions): LoopbackEvidence {
  const interrupted = options.tool === 'shell-interrupt'
  const expectedStatus =
    options.mode === 'failure' || options.tool === 'shell-timeout' ? 'failed' : 'completed'
  const hasToolCallEvent = options.messages.some((message) => {
    if (message.kind !== 'raw') return false
    return (message.content as Record<string, unknown>).sessionUpdate === 'tool_call'
  })
  const hasExpectedToolCallUpdate = options.messages.some((message) => {
    if (message.kind !== 'raw') return false
    const content = message.content as Record<string, unknown>
    return content.sessionUpdate === 'tool_call_update' && content.status === expectedStatus
  })
  const normalizedToolOutput = normalizedToolResultContent(options.messages).join('\n')
  const hasToolOutputInNormalized = normalizedToolOutput.includes(options.expectedToolEvidence)
  const normalizedMessages = options.messages
    .filter((message) => message.kind === 'normalized')
    .map((message) => JSON.stringify(message.content))
    .join('\n')
  const turnEndedFact = options.messages.some(
    (message) =>
      message.kind === 'raw' &&
      message.contentType === 'control_fact' &&
      JSON.stringify(message.content).includes('TurnEnded'),
  )
  const hasSdkMessage = options.normalizedTypes.includes('sdk_message')
  const secondConversationVerified = options.recordedRequests
    .filter((request) => request.purpose === 'conversation')
    .some((request) => request.events.includes('tool_result_received'))

  const requiresProviderToolResult = !interrupted
  assert(
    options.counts.conversation >= (requiresProviderToolResult ? 2 : 1),
    'Expected Goose conversation requests',
  )
  // 不断言 models 请求：goose 在 session/new 后以脱离的后台任务预热模型列表，并按 provider 身份
  // （含 ANTHROPIC_HOST）把结果缓存 24h（goose sessions.db 的 provider_inventory_entries）；命中缓存，
  // 或预热没在验证器进程结束前跑完，都不会发 GET /v1/models。那是 goose 的缓存行为，不是本产品链路，
  // 断言它必然偶发红（2026-12-15/16 各红一条）；counts.models 仍随成功输出打印，便于排查。
  if (requiresProviderToolResult) {
    assert(secondConversationVerified, 'Second conversation did not contain a tool_result')
    assert(
      options.verifiedToolResult.includes(options.expectedToolEvidence),
      `Provider tool result is missing expected evidence: ${options.verifiedToolResult}`,
    )
  }
  if (options.tool.startsWith('shell') && !interrupted) {
    assert(
      normalizedToolOutput.includes(options.uniqueError),
      'Shell stderr is missing from tool_result',
    )
    assert(
      normalizedToolOutput.includes(`cwd=${options.workdir}`),
      `Shell cwd does not match Session workdir: ${normalizedToolOutput}`,
    )
    assert(/path=.+/.test(normalizedToolOutput), 'Shell PATH is missing')
    assert(!normalizedToolOutput.includes('agent_session=MISSING'), 'AGENT_SESSION_ID is missing')
  }
  if (options.tool.startsWith('shell') && options.mode === 'failure') {
    assert(
      /(?:exit code:?|exited with code) 7/i.test(normalizedToolOutput),
      `Shell exit code 7 is missing from tool_result: ${normalizedToolOutput}`,
    )
  }
  assert(turnEndedFact, 'Missing TurnEnded control fact')
  assert(hasToolCallEvent, 'Missing tool_call durable event')
  if (interrupted) {
    assert(normalizedMessages.includes('Turn interrupted'), 'Missing interrupted turn result')
  } else {
    assert(hasExpectedToolCallUpdate, `Missing tool_call_update with status=${expectedStatus}`)
    assert(hasToolOutputInNormalized, 'Missing tool output in normalized messages')
  }
  assert(options.normalizedTypes.includes('SessionTerminated'), 'Missing SessionTerminated')
  assert(hasSdkMessage, 'Missing normalized sdk_message')

  return {
    secondConversationVerified,
    hasToolCallEvent,
    toolCallUpdateStatus: interrupted ? 'not-required' : expectedStatus,
    hasToolOutputInNormalized,
    turnEndedFact,
    hasSdkMessage,
  }
}

function normalizedToolResultContent(messages: MessageRecord[]): string[] {
  const results: string[] = []
  for (const record of messages) {
    if (record.kind !== 'normalized' || !record.content || typeof record.content !== 'object') {
      continue
    }
    const message = (record.content as Record<string, unknown>).message
    if (!message || typeof message !== 'object') continue
    const content = (message as Record<string, unknown>).content
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      const item = block as Record<string, unknown>
      if (item.type !== 'tool_result') continue
      results.push(typeof item.content === 'string' ? item.content : JSON.stringify(item.content))
    }
  }
  return results
}
