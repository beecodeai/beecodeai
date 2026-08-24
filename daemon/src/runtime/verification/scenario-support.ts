import type { PromptResult, RuntimeInput } from '../interface'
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

export type AcceptedPromptResult = Extract<
  PromptResult,
  { disposition: 'started-turn' | 'steered-turn' }
>

export async function acceptedPrompt(
  options: ScenarioOptions,
  input: RuntimeInput,
  description: string,
): Promise<AcceptedPromptResult> {
  const result = await options.session.handle.prompt(input)
  if (result.disposition !== 'started-turn' && result.disposition !== 'steered-turn') {
    throw new Error(`${description} was not accepted: ${JSON.stringify(result)}`)
  }
  return result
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

export async function waitForCompletedExactText(
  options: ScenarioOptions,
  text: string,
  minimumTurnCount: number,
): Promise<RuntimeVerificationMessageSnapshot> {
  const snapshot = await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (current) =>
      current.turnEnded.filter((fact) => fact.outcome === 'completed').length >= minimumTurnCount &&
      current.assistantMessages.some(
        (message) =>
          message.text.trim() === text &&
          current.turnEnded.some((fact) => fact.outcome === 'completed' && fact.seq > message.seq),
      ),
    timeoutMs: options.timeoutMs,
    description: `completed turn replying exactly ${text}`,
  })
  if (snapshot.invariantViolations.length > 0) {
    throw new Error(snapshot.invariantViolations.join('; '))
  }
  return snapshot
}

export async function waitForDeliveredInputCompletion(
  options: ScenarioOptions,
  promptOrdinal: number,
  minimumTurnCount = 1,
): Promise<RuntimeVerificationMessageSnapshot> {
  const snapshot = await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (current) => {
      const inputSeq = current.userPromptSeqs[promptOrdinal - 1]
      return (
        inputSeq !== undefined &&
        current.turnEnded.filter((fact) => fact.outcome === 'completed').length >= minimumTurnCount &&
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
