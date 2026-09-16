import {
  inspectRuntimeVerificationMessages,
  waitForRuntimeVerificationMessages,
} from './message-observer'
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
  const firstToken = String(options.num)
  const secondToken = String(options.num + 1)
  await acceptedPrompt(options, { text: `Reply with ${firstToken} only.` }, 'first prompt')
  await waitForCompletedToken(options, firstToken, 1)
  await acceptedPrompt(options, { text: `Reply with ${secondToken} only.` }, 'second prompt')
  const snapshot = await waitForCompletedToken(options, secondToken, 2)
  return {
    turnEnded: snapshot.turnEnded.filter((fact) => fact.outcome === 'completed').length,
    assistantTokens: [firstToken, secondToken],
  }
}

export async function runToolCallScenario(options: ScenarioOptions): Promise<{
  readonly pairs: ReadonlyArray<{ readonly toolUseId: string; readonly resultSeq: number }>
}> {
  const token = String(options.num)
  const filename = `verification-${options.num}.txt`
  await acceptedPrompt(
    options,
    {
      text: `Create a file ./${filename} containing ${options.num}. Read the file back and reply with ${token} only.`,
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
    readonly waitStarted: () => Promise<void>
  },
): Promise<{
  readonly activeInputMode: 'steer' | 'queued'
  readonly contextNumberRemembered: true
  readonly userPromptCount: number
  readonly sessionContinued: boolean
}> {
  await acceptedPrompt(
    options,
    {
      text: 'Run the command `sleep 30` and wait for it to finish.',
    },
    'active turn prompt',
  )
  await options.waitStarted()

  const before = inspectRuntimeVerificationMessages(options.session.readMessages())
  const activeInput = await acceptedPrompt(
    options,
    {
      text: `Remember the number ${options.num}. Reply with ${options.num} only.`,
    },
    'active-turn input',
  )
  // 等该输入的消费回执；再按期间是否新增 TurnStarted 判定它是 steer 还是排队起新 turn。
  await waitForRuntimeVerificationMessages({
    read: options.session.readMessages,
    accept: (current) => current.consumedInputIds.includes(activeInput.inputId),
    timeoutMs: options.timeoutMs,
    description: `consumption of ${activeInput.inputId}`,
  })
  const after = inspectRuntimeVerificationMessages(options.session.readMessages())
  const activeInputMode: 'steer' | 'queued' =
    after.turnStartedCount > before.turnStartedCount ? 'queued' : 'steer'

  await waitForDeliveredInputCompletion(options, 2)

  await acceptedPrompt(
    options,
    {
      text: 'What number did I ask you to remember? Reply with that number plus 1 only.',
    },
    'post-steer prompt',
  )
  const continuationToken = String(options.num + 1)
  const snapshot = await waitForCompletedToken(options, continuationToken, 2)
  return {
    activeInputMode,
    contextNumberRemembered: true,
    userPromptCount: snapshot.userPromptCount,
    sessionContinued: true,
  }
}
