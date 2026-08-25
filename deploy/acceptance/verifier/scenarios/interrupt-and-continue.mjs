import { waitForProductFact } from '../product-facts.mjs'
import {
  abortedResult,
  assertIdentityUnchanged,
  completedTurn,
  createCaseTask,
  hasMarkerLine,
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
    await waitForAgentComment(
      context,
      state,
      (content) => hasMarkerLine(content, `STARTED ${context.first}`),
      'interrupt started comment',
    )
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
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'interrupted turn-ended')

    const continueFromIndex = observer.frames.length
    await postPrompt(context, state, prompts.interruptContinue)
    await waitForAgentComment(
      context,
      state,
      (content) => content === `CONTINUED ${context.second}`,
      'continued comment',
    )
    await waitForSessionEvent(
      observer,
      state.sessionId,
      completedTurn,
      'continued turn-ended',
      { fromIndex: continueFromIndex },
    )
    await assertIdentityUnchanged(context, state, baseline)
    const events = await context.client.taskEvents(state.taskId, 0)
    if (
      events.items?.some(
        (event) =>
          event.type === 'comment' &&
          event.authorId === context.agentId &&
          event.content === `COMPLETED ${context.first}`,
      )
    ) {
      throw new Error('Interrupted turn published its forbidden completion marker')
    }
    return { taskId: state.taskId, sessionId: state.sessionId, interrupt }
  } finally {
    observer.close()
  }
}
