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
  // queued 也是接受：排队型 runtime 会在稍后从自己的队列取出并真正开始 turn
  // （turn 开始由 adapter 产出的 TurnStarted 事实宣告）。真正的拒绝只有 dropped/failed。
  { disposition: 'started-turn' | 'steered-turn' | 'queued' }
>

export async function acceptedPrompt(
  options: ScenarioOptions,
  input: RuntimeInput,
  description: string,
): Promise<AcceptedPromptResult> {
  const result = await options.session.handle.prompt(input)
  if (
    result.disposition !== 'started-turn' &&
    result.disposition !== 'steered-turn' &&
    result.disposition !== 'queued'
  ) {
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
