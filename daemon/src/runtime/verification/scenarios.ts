import {
  acceptedPrompt,
  type ScenarioOptions,
  waitForCompletedToken,
  waitForDeliveredInputCompletion,
} from './scenario-support'

export { runInterruptScenario } from './scenarios-control'
export {
  RuntimeVerificationResumeScenarioFailure,
  runCloseScenario,
  runResumeScenario,
} from './scenarios-resume-close'

export async function runOpenFirstTurnScenario(options: ScenarioOptions): Promise<{
  readonly turnEnded: number
  readonly assistantTokens: readonly string[]
}> {
  const firstToken = `FIRST_${options.nonce}`
  const secondToken = `SECOND_${options.nonce}`
  await acceptedPrompt(options, { text: `Reply with exactly ${firstToken}.` }, 'first prompt')
  await waitForCompletedToken(options, firstToken, 1)
  await acceptedPrompt(options, { text: `Reply with exactly ${secondToken}.` }, 'second prompt')
  const snapshot = await waitForCompletedToken(options, secondToken, 2)
  return {
    turnEnded: snapshot.turnEnded.filter((fact) => fact.outcome === 'completed').length,
    assistantTokens: [firstToken, secondToken],
  }
}

export async function runToolCallScenario(options: ScenarioOptions): Promise<{
  readonly pairs: ReadonlyArray<{ readonly toolUseId: string; readonly resultSeq: number }>
}> {
  const token = `TOOL_${options.nonce}`
  const filename = `verification-${options.nonce}.txt`
  await acceptedPrompt(
    options,
    {
      text: `In the current working directory, create ${filename} containing exactly ${options.nonce}, read it back, then reply with exactly ${token}.`,
    },
    'tool contract prompt',
  )
  const snapshot = await waitForCompletedToken(options, token, 1)
  const pairs = snapshot.toolUses.flatMap((toolUse) => {
    const results = snapshot.toolResults.filter((result) => result.toolUseId === toolUse.id)
    if (results.length !== 1 || results[0].isError) return []
    return [{ toolUseId: toolUse.id, resultSeq: results[0].seq }]
  })
  if (pairs.length === 0 || pairs.length !== snapshot.toolUses.length) {
    throw new Error('canonical tool_use messages were not paired with one successful tool_result')
  }
  return { pairs }
}

export async function runSteerActiveTurnScenario(
  options: ScenarioOptions & {
    readonly activeCommand: string
    readonly waitStarted: () => Promise<void>
  },
): Promise<{
  readonly activeInputDisposition: 'started-turn' | 'steered-turn'
  readonly activeInputTokenObserved: boolean
  readonly userPromptCount: number
  readonly sessionContinued: boolean
}> {
  await acceptedPrompt(
    options,
    {
      text: `Execute this verification command exactly and wait for it to finish before replying: ${options.activeCommand}`,
    },
    'active turn prompt',
  )
  await options.waitStarted()

  const steerToken = `STEER_${options.nonce}`
  const activeInputResult = await acceptedPrompt(
    options,
    {
      text: `After the current action, create steer-${options.nonce}.txt containing exactly ${options.nonce}, then reply with exactly ${steerToken}.`,
    },
    'active-turn input',
  )
  const deliveredSnapshot = await waitForDeliveredInputCompletion(options, 2)

  const continuationToken = `AFTER_STEER_${options.nonce}`
  await acceptedPrompt(
    options,
    { text: `Reply with exactly ${continuationToken}.` },
    'post-steer prompt',
  )
  const snapshot = await waitForCompletedToken(options, continuationToken, 2)
  return {
    activeInputDisposition: activeInputResult.disposition,
    activeInputTokenObserved: deliveredSnapshot.assistantMessages.some((message) =>
      message.text.includes(steerToken),
    ),
    userPromptCount: snapshot.userPromptCount,
    sessionContinued: true,
  }
}
