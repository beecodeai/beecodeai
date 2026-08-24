import {
  assertIdentityUnchanged,
  completedTurn,
  createCaseTask,
  openSessionObserver,
  postPrompt,
  readIdentity,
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
      (content) => content === `BEFORE_CLOSE ${context.first}`,
      'before-close comment',
    )
    const firstEnded = await waitForSessionEvent(
      observer,
      state.sessionId,
      completedTurn,
      'before-close turn',
    )
    if (!Number.isSafeInteger(firstEnded.seq)) throw new Error('before-close turn has no cursor')
    const baseline = (await readIdentity(context, state)).identity
    const close = await context.client.closeSession(state.sessionId)
    if (close.accepted !== true) throw new Error('session/close was not accepted')
    await waitForEnded(context, state.sessionId)
    observer.close()
    observer = await openSessionObserver(context, state.sessionId, firstEnded.seq)

    const resumedFromIndex = observer.frames.length
    await postPrompt(context, state, prompts.closeAfter)
    await waitForAgentComment(
      context,
      state,
      (content) => content === `BEFORE_CLOSE ${context.first} AFTER_CLOSE ${context.second}`,
      'after-close comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'resumed turn', {
      fromIndex: resumedFromIndex,
    })
    await assertIdentityUnchanged(context, state, baseline)
    const sessions = await context.client.sessions({
      taskId: state.taskId,
      agentId: context.agentId,
    })
    if (sessions.items?.length !== 1) throw new Error('Resume created a second Session')
    return { taskId: state.taskId, sessionId: state.sessionId, close }
  } finally {
    observer.close()
  }
}
