import { waitForProductFact } from '../product-facts.mjs'
import {
  completedTurn,
  createCaseTask,
  deadTerminal,
  openSessionObserver,
  postPrompt,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'worker-crash-recovery'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.workerRemember)
  await waitForSession(context, state)
  let observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Worker recovery memory comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Worker recovery memory turn')

    await postPrompt(context, state, prompts.workerActive)
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before Worker crash' },
    )
    const daemon = await context.client.computerStatus(context.computerId)
    if (typeof daemon.instanceId !== 'string') throw new Error('Daemon generation is unavailable')
    const fault = await context.client.terminateWorker({
      computerId: context.computerId,
      daemonInstanceId: daemon.instanceId,
      sessionId: state.sessionId,
    })
    if (fault.status !== 'terminated') {
      throw new Error('Worker termination returned invalid evidence')
    }
    observer.close()
    observer = await openSessionObserver(context, state.sessionId)
    await waitForSessionEvent(observer, state.sessionId, deadTerminal, 'Worker termination')

    const recoveryFromIndex = observer.frames.length
    await postPrompt(context, state, prompts.workerAfter)
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Worker recovery comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Worker recovery turn', {
      fromIndex: recoveryFromIndex,
    })
    return {
      taskId: state.taskId,
      sessionId: state.sessionId,
      fault,
    }
  } finally {
    observer.close()
  }
}
