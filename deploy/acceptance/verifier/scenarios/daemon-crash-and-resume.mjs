import { AcceptanceInvalidError } from '../acceptance-errors.mjs'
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

function nonempty(value) {
  return typeof value === 'string' && value.length > 0
}

function isExpectedRegistrationWindow(error, oldInstanceId) {
  return (
    error?.code === 'InvalidDaemonResponse' &&
    error?.data?.reason === 'endpoint_identity_mismatch' &&
    error.data.expectedInstanceId === oldInstanceId &&
    nonempty(error.data.actualInstanceId) &&
    error.data.actualInstanceId !== oldInstanceId
  )
}

function isOfflineWindow(error) {
  return error?.code === 'ComputerOffline' || /fetch failed|ECONNREFUSED/u.test(String(error))
}

export async function waitForNewDaemonGeneration(
  context,
  oldInstanceId,
  { waitFor = waitForProductFact } = {},
) {
  let lastObservation
  try {
    return await waitFor(
      async () => {
        try {
          const status = await context.client.computerStatus(context.computerId)
          if (status?.computerId !== context.computerId || !nonempty(status.instanceId)) {
            throw new AcceptanceInvalidError('New Daemon registered an invalid Computer identity')
          }
          return status.instanceId !== oldInstanceId ? status : undefined
        } catch (error) {
          if (isExpectedRegistrationWindow(error, oldInstanceId)) {
            lastObservation = 'registration-window'
            return undefined
          }
          if (isOfflineWindow(error)) {
            lastObservation = 'offline'
            return undefined
          }
          throw error
        }
      },
      { label: 'new Daemon generation' },
    )
  } catch (error) {
    if (lastObservation === 'registration-window' && /deadline exceeded/u.test(String(error))) {
      throw new AcceptanceInvalidError(
        'New Daemon is listening but Server registration did not converge',
        { cause: error },
      )
    }
    throw error
  }
}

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
    await waitForSessionEvent(
      observer,
      state.sessionId,
      completedTurn,
      'Daemon recovery memory turn',
    )

    await postPrompt(context, state, prompts.daemonActive)
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before Daemon crash' },
    )
    const oldDaemon = await context.client.computerStatus(context.computerId)
    if (!nonempty(oldDaemon.instanceId)) throw new Error('Daemon generation is unavailable')
    const fault = await context.client.terminateDaemon({
      computerId: context.computerId,
      daemonInstanceId: oldDaemon.instanceId,
    })
    if (fault.status !== 'scheduled') throw new Error('Daemon termination was not scheduled')
    observer.close()

    const newDaemon = await waitForNewDaemonGeneration(context, oldDaemon.instanceId)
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
