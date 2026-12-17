/**
 * Merge repeated assistant messages that share one message id.
 *
 * Some SDKs (Claude, CodeBuddy) reuse one assistant message id for either
 * cumulative snapshots or consecutive content blocks. Keep the newest snapshot
 * when it covers the prior blocks; otherwise append the newly delivered blocks
 * in their original order.
 */

interface AssistantMessageEnvelope {
  message?: {
    content?: unknown[]
    [key: string]: unknown
  }
}

function blockIdentityMatches(left: unknown, right: unknown): boolean {
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  const leftBlock = left as { type?: unknown; id?: unknown }
  const rightBlock = right as { type?: unknown; id?: unknown }
  if (leftBlock.type !== rightBlock.type) return false
  if (leftBlock.type === 'tool_use') return leftBlock.id === rightBlock.id
  return true
}

export function mergeAssistantMessage<TMessage extends object>(
  previous: TMessage,
  next: TMessage,
): TMessage {
  const previousAssistant = previous as AssistantMessageEnvelope
  const nextAssistant = next as AssistantMessageEnvelope
  const previousContent = previousAssistant.message?.content ?? []
  const nextContent = nextAssistant.message?.content ?? []

  const nextCoversPrevious =
    nextContent.length >= previousContent.length &&
    previousContent.every((block, index) => blockIdentityMatches(block, nextContent[index]))
  if (nextCoversPrevious) return next

  return {
    ...next,
    message: {
      ...nextAssistant.message,
      content: [...previousContent, ...nextContent],
    },
  } as TMessage
}
