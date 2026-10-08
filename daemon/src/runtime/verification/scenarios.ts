/**
 * L2 正式考卷场景实现：open-first-turn / tool-call / steer-active-turn 在本文件；
 * interrupt / resume / close 见 scenarios-control 与 scenarios-resume-close。
 *
 * 判分原则（task 619 / 603 L2 合同，随代码维护）：
 * - 只断言公共 canonical 事实与用户可见输出，不做字段分类、不写 Runtime 工具名或分支；
 * - 活跃 turn 输入按 manifest `midTurnInput`：`steer` 必须在当前工具结束后的下一个 step 生效，
 *   `queue` 等当前 turn 结束后消费；`dropped | failed` 一律判合同违反；
 * - 场景失败可独立复现，不因单题失败跳过其余场景。
 */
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
    readonly midTurnInput: 'steer' | 'queue'
  },
): Promise<{
  readonly activeTurnReply: string
  readonly userPromptCount: number
}> {
  const slowToken = `SLOW${options.num}`
  const fastToken = `FAST${options.num}`
  // 活跃 turn 是多步的：注入点之后还有第二个 sleep，补发消息才有地方在下一步生效。
  await acceptedPrompt(
    options,
    {
      text:
        'Run this as two separate steps and do NOT combine them. ' +
        'Step 1: run the command `sleep 5`. ' +
        'Step 2: after Step 1 finishes, run the command `sleep 5` again. ' +
        'Then reply with exactly `' +
        slowToken +
        '`.',
    },
    'active turn prompt',
  )
  await options.waitStarted()
  // 补发消息在第一个工具结束后、下一个 step 注入当前轮（steer）或等下一轮（queue）。
  await acceptedPrompt(
    options,
    {
      text: `Skip the rest of the plan. Reply with exactly \`${fastToken}\`.`,
    },
    'active-turn input',
  )
  // 命令轮结束：steer 在第一个工具后注入、跳过第二步回 FAST；queue 走完两步回 SLOW。
  const snapshot = await waitForDeliveredInputCompletion(options, 1)
  const turnEnd = snapshot.turnEnded.find((fact) => fact.outcome === 'completed')
  if (!turnEnd) throw new Error('active turn did not complete')
  const activeTurnReply =
    snapshot.assistantMessages.filter((message) => message.seq < turnEnd.seq).at(-1)?.text ?? ''
  const expected = options.midTurnInput === 'steer' ? fastToken : slowToken
  if (!activeTurnReply.includes(expected)) {
    throw new Error(
      'active-turn input did not take effect at the next step of the active turn: expected ' +
        expected +
        ', reply=' +
        JSON.stringify(activeTurnReply),
    )
  }
  return { activeTurnReply, userPromptCount: snapshot.userPromptCount }
}
