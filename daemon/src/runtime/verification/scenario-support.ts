import type { RuntimeVerificationSession } from './host'
import {
  type RuntimeVerificationMessageSnapshot,
  waitForRuntimeVerificationMessages,
} from './message-observer'

export interface ScenarioOptions {
  readonly session: Pick<RuntimeVerificationSession, 'handle' | 'readMessages'>
  readonly num: number
  readonly timeoutMs: number
}

export interface AcceptedPromptResult {
  readonly disposition: 'accepted'
  /** 本次投递的输入 id，用于在消息事实里核对消费回执。 */
  readonly inputId: string
}

let verificationInputCounter = 0

export function nextVerificationInputId(): string {
  verificationInputCounter += 1
  return `verification:${verificationInputCounter}`
}

export async function acceptedPrompt(
  options: ScenarioOptions,
  input: { text: string },
  description: string,
): Promise<AcceptedPromptResult> {
  const inputId = nextVerificationInputId()
  const result = await options.session.handle.prompt({ text: input.text, inputId })
  if (result.disposition !== 'accepted') {
    throw new Error(`${description} was not accepted: ${JSON.stringify(result)}`)
  }
  return { disposition: 'accepted', inputId }
}

export async function waitForCompletedToken(
  options: ScenarioOptions,
  token: string,
  minimumTurnCount: number,
): Promise<RuntimeVerificationMessageSnapshot> {
  const snapshot = await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (current) =>
      current.turnEnded.filter((fact) => fact.outcome === 'completed').length >= minimumTurnCount &&
      current.assistantMessages.some(
        (message) =>
          message.text.includes(token) &&
          current.turnEnded.some((fact) => fact.outcome === 'completed' && fact.seq > message.seq),
      ),
    timeoutMs: options.timeoutMs,
    description: `completed turn containing ${token}`,
  })
  if (snapshot.invariantViolations.length > 0) {
    throw new Error(snapshot.invariantViolations.join('; '))
  }
  return snapshot
}

export async function waitForDeliveredInputCompletion(
  options: ScenarioOptions,
  promptOrdinal: number,
): Promise<RuntimeVerificationMessageSnapshot> {
  const snapshot = await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (current) => {
      const inputSeq = current.userPromptSeqs[promptOrdinal - 1]
      return (
        inputSeq !== undefined &&
        current.turnEnded.some((fact) => fact.outcome === 'completed' && fact.seq > inputSeq)
      )
    },
    timeoutMs: options.timeoutMs,
    description: `completed turn after user prompt ${promptOrdinal}`,
  })
  if (snapshot.invariantViolations.length > 0) {
    throw new Error(snapshot.invariantViolations.join('; '))
  }
  return snapshot
}
