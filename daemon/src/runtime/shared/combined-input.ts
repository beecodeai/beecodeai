/**
 * Combined source for backward-compatible input draining.
 *
 * Drains legacy input (old `input` constructor parameter) first,
 * then closes the inbox. This signals messages() that all legacy
 * messages have been consumed and the loop should exit.
 */

import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { InputInbox } from './input-inbox'

export async function* combinedInputSource(
  legacyInput: AsyncIterable<SDKUserMessage> | undefined,
  inbox: InputInbox<SDKUserMessage>,
): AsyncGenerator<SDKUserMessage> {
  if (legacyInput) {
    for await (const msg of legacyInput) {
      yield msg
    }
    // Legacy input drained → close inbox to signal end
    inbox.close()
    return
  }
  // Normal path: drain from inbox (for prompt() calls)
  for await (const msg of inbox) {
    yield msg
  }
}
