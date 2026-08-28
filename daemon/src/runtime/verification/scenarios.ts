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
  const firstToken = `FIRST_${options.num}`
  const secondToken = `SECOND_${options.num}`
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
  const token = `TOOL_${options.num}`
  const filename = `verification-${options.num}.txt`
  await acceptedPrompt(
    options,
    {
      text: `Create the relative file ./${filename} containing exactly ${options.num}, read it back, then reply with exactly ${token}. Do not use an absolute path.`,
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
  readonly contextNumberRemembered: true
  readonly userPromptCount: number
  readonly sessionContinued: boolean
}> {
  await acceptedPrompt(
    options,
    {
      text: `Execute this verification command exactly and wait for it to finish before replying. If an additional instruction arrives while it runs, remember it and follow that instruction after the command finishes: ${options.activeCommand}`,
    },
    'active turn prompt',
  )
  await options.waitStarted()

  const activeInputResult = await acceptedPrompt(
    options,
    {
      text: `Reply with exactly ${options.num}.`,
    },
    'active-turn input',
  )
  await waitForDeliveredInputCompletion(options, 2)

  await acceptedPrompt(
    options,
    {
      text: 'What exact number did I ask you to reply? Reply again with the number + 1.',
    },
    'post-steer prompt',
  )
  const continuationToken = String(options.num + 1)
  const snapshot = await waitForCompletedToken(options, continuationToken, 2)
  return {
    activeInputDisposition: activeInputResult.disposition,
    contextNumberRemembered: true,
    userPromptCount: snapshot.userPromptCount,
    sessionContinued: true,
  }
}
