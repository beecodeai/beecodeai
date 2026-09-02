import {
  completedTurn,
  createCaseTask,
  openSessionObserver,
  postPrompt,
  waitForAgentComment,
  waitForEnded,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'close-and-resume'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.closeBefore)
  await waitForSession(context, state)
  let observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'before-close comment',
    )
    const firstEnded = await waitForSessionEvent(
      observer,
      state.sessionId,
      completedTurn,
      'before-close turn',
    )
    if (!Number.isSafeInteger(firstEnded.seq)) throw new Error('before-close turn has no cursor')
    const close = await context.client.closeSession(state.sessionId)
    if (close.accepted !== true) throw new Error('session/close was not accepted')
    await waitForEnded(context, state.sessionId)
    observer.close()
    await postPrompt(context, state, prompts.closeAfter)
    observer = await openSessionObserver(context, state.sessionId, firstEnded.seq)
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'after-close comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'resumed turn')
    const sessions = await context.client.sessions({
      taskId: state.taskId,
      agentId: context.agentId,
    })
    if (sessions.items?.length !== 1 || sessions.items[0]?.id !== state.sessionId) {
      throw new Error('Resume did not reuse the original Session')
    }
    return { taskId: state.taskId, sessionId: state.sessionId, close }
  } finally {
    observer.close()
  }
}
