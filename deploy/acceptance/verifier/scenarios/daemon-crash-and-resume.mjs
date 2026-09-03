import { waitForProductFact } from '../product-facts.mjs'
import {
  completedTurn,
  createCaseTask,
  openSessionObserver,
  postPrompt,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'daemon-crash-and-resume'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.daemonRemember)
  await waitForSession(context, state)
  let observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Daemon recovery memory comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Daemon recovery memory turn')

    await postPrompt(context, state, prompts.daemonActive)
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before Daemon crash' },
    )
    const oldDaemon = await context.client.computerStatus(context.computerId)
    if (typeof oldDaemon.instanceId !== 'string') throw new Error('Daemon generation is unavailable')
    const fault = await context.client.terminateDaemon({
      computerId: context.computerId,
      daemonInstanceId: oldDaemon.instanceId,
    })
    if (fault.status !== 'scheduled') throw new Error('Daemon termination was not scheduled')
    observer.close()

    const newDaemon = await waitForProductFact(
      async () => {
        try {
          const status = await context.client.computerStatus(context.computerId)
          return status.instanceId !== oldDaemon.instanceId ? status : undefined
        } catch (error) {
          if (/ComputerOffline|fetch failed|ECONNREFUSED/u.test(String(error))) return undefined
          throw error
        }
      },
      { label: 'new Daemon generation' },
    )
    if (newDaemon.computerId !== context.computerId || typeof newDaemon.instanceId !== 'string') {
      throw new Error('New Daemon registered an invalid Computer identity')
    }
    observer = await openSessionObserver(context, state.sessionId)

    const recoveryFromIndex = observer.frames.length
    await postPrompt(context, state, prompts.daemonAfter)
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Daemon recovery comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Daemon recovery turn', {
      fromIndex: recoveryFromIndex,
    })
    return {
      taskId: state.taskId,
      sessionId: state.sessionId,
      fault,
      oldDaemon,
      newDaemon,
    }
  } finally {
    observer.close()
  }
}
