import { waitForProductFact } from '../product-facts.mjs'
import {
  abortedResult,
  assertIdentityUnchanged,
  completedTurn,
  createCaseTask,
  interruptedTurn,
  openSessionObserver,
  postPrompt,
  readIdentity,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'interrupt-and-continue'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.interrupt)
  await waitForSession(context, state)
  const observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before interrupt' },
    )
    const baseline = (await readIdentity(context, state)).identity
    const interrupt = await context.client.interruptSession(state.sessionId)
    if (interrupt.interrupted !== true) throw new Error('session/interrupt was not acknowledged')
    await waitForSessionEvent(observer, state.sessionId, abortedResult, 'aborted Runtime result')
    // 断言 durable interrupted 事实（由 aborted_* 映射，与 runtime 无关）；单一结构只留一个入口。
    await waitForSessionEvent(observer, state.sessionId, interruptedTurn, 'interrupted TurnEnded')

    const continueFromIndex = observer.frames.length
    const continuation = await postPrompt(context, state, prompts.interruptContinue)
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'continued comment',
    )
    await waitForSessionEvent(
      observer,
      state.sessionId,
      completedTurn,
      'continued TurnEnded',
      { fromIndex: continueFromIndex },
    )
    // #2（pi 重复评论）根因未定位前，保持 pi-only，避免把偶发问题扩散到所有 runtime。
    // 判定类型与 waitForAgentComment 一致：comment + reaction 合计恰好 1 条。
    if (context.runtimeType === 'pi') {
      const events = await context.client.taskEvents(state.taskId, continuation.id)
      const replies = events.items.filter(
        (event) =>
          (event.type === 'comment' || event.type === 'reaction') &&
          event.authorType === 'agent' &&
          event.authorId === context.agentId &&
          typeof event.content === 'string' &&
          event.content.includes(String(context.first)),
      )
      if (replies.length !== 1) {
        throw new Error(`Pi continuation produced ${replies.length} matching Agent replies`)
      }
    }
    await assertIdentityUnchanged(context, state, baseline)
    return { taskId: state.taskId, sessionId: state.sessionId, interrupt }
  } finally {
    observer.close()
  }
}
