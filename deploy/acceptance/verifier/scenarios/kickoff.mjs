import {
  completedTurn,
  createCaseTask,
  openSessionObserver,
  postPrompt,
  readIdentity,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'kickoff'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.kickoff)
  await waitForSession(context, state)
  const observer = await openSessionObserver(context, state.sessionId)
  try {
    const [comment, terminal, checkpoint] = await Promise.all([
      waitForAgentComment(
        context,
        state,
        (content) => content.includes(String(context.first)),
        'kickoff comment',
      ),
      waitForSessionEvent(observer, state.sessionId, completedTurn, 'kickoff turn'),
      readIdentity(context, state),
    ])
    return {
      taskId: state.taskId,
      sessionId: state.sessionId,
      comment,
      terminal,
      checkpoint: checkpoint.status.checkpoint,
    }
  } finally {
    observer.close()
  }
}
