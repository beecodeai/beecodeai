import { assertReplayPrefix, waitForProductFact } from '../product-facts.mjs'
import {
  assertIdentityUnchanged,
  completedTurn,
  createCaseTask,
  hasMarkerLine,
  openSessionObserver,
  postPrompt,
  readIdentity,
  sessionEvents,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'daemon-crash-and-resume'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.daemonBefore)
  await waitForSession(context, state)
  let observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => hasMarkerLine(content, `STARTED ${context.first}`),
      'Daemon crash started comment',
    )
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before Daemon crash' },
    )
    const baseline = (await readIdentity(context, state)).identity
    const oldDaemon = await context.client.computerStatus(context.computerId)
    if (typeof oldDaemon.instanceId !== 'string') throw new Error('Daemon generation is unavailable')
    const observed = await waitForProductFact(
      async () => {
        const events = sessionEvents(observer, state.sessionId)
        return events.length > 0 ? events : undefined
      },
      { label: 'Session events before Daemon crash' },
    )
    const replayFromSeq = Math.max(0, (observed[0]?.seq ?? 1) - 1)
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
    observer = await openSessionObserver(context, state.sessionId, replayFromSeq)
    const replayed = await waitForProductFact(
      async () => {
        const events = sessionEvents(observer, state.sessionId)
        return events.length >= observed.length ? events : undefined
      },
      { label: 'Daemon crash replay' },
    )
    assertReplayPrefix(replayed, observed)

    await postPrompt(context, state, prompts.daemonAfter)
    await waitForAgentComment(
      context,
      state,
      (content) =>
        content ===
        `BEFORE_DAEMON_CRASH ${context.first} AFTER_DAEMON_CRASH ${context.second}`,
      'Daemon recovery comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Daemon recovery turn')
    assertReplayPrefix(sessionEvents(observer, state.sessionId), observed)
    await assertIdentityUnchanged(context, state, baseline)
    return {
      taskId: state.taskId,
      sessionId: state.sessionId,
      replayFromSeq,
      observed,
      fault,
      oldDaemon,
      newDaemon,
    }
  } finally {
    observer.close()
  }
}
