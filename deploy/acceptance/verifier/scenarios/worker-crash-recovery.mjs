import { assertReplayPrefix, waitForProductFact } from '../product-facts.mjs'
import {
  assertIdentityUnchanged,
  completedTurn,
  createCaseTask,
  deadTerminal,
  hasMarkerLine,
  openSessionObserver,
  postPrompt,
  readIdentity,
  sessionEvents,
  waitForAgentComment,
  waitForSession,
  waitForSessionEvent,
} from '../scenario-support.mjs'

export const name = 'worker-crash-recovery'

export async function run(context, prompts) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.workerBefore)
  await waitForSession(context, state)
  let observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => hasMarkerLine(content, `STARTED ${context.first}`),
      'worker crash started comment',
    )
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before Worker crash' },
    )
    const baseline = (await readIdentity(context, state)).identity
    const daemon = await context.client.computerStatus(context.computerId)
    if (typeof daemon.instanceId !== 'string') throw new Error('Daemon generation is unavailable')

    const observed = await waitForProductFact(
      async () => {
        const events = sessionEvents(observer, state.sessionId)
        return events.length > 0 ? events : undefined
      },
      { label: 'Session events before Worker crash' },
    )
    const replayFromSeq = Math.max(0, (observed[0]?.seq ?? 1) - 1)
    const fault = await context.client.terminateWorker({
      computerId: context.computerId,
      daemonInstanceId: daemon.instanceId,
      sessionId: state.sessionId,
    })
    if (fault.status !== 'terminated' || typeof fault.workerInstanceId !== 'string') {
      throw new Error('Worker termination returned invalid evidence')
    }
    observer.close()
    observer = await openSessionObserver(context, state.sessionId, replayFromSeq)
    const replayed = await waitForProductFact(
      async () => {
        const events = sessionEvents(observer, state.sessionId)
        return events.length >= observed.length ? events : undefined
      },
      { label: 'Worker crash replay' },
    )
    assertReplayPrefix(replayed, observed)
    const terminal = await waitForSessionEvent(
      observer,
      state.sessionId,
      deadTerminal,
      'Worker dead terminal',
    )
    if (
      terminal.data.workerInstanceId !== undefined &&
      terminal.data.workerInstanceId !== fault.workerInstanceId
    ) {
      throw new Error('Worker terminal identity does not match the terminated Worker')
    }

    await postPrompt(context, state, prompts.workerAfter)
    await waitForAgentComment(
      context,
      state,
      (content) =>
        content ===
        `BEFORE_WORKER_CRASH ${context.first} AFTER_WORKER_CRASH ${context.second}`,
      'Worker recovery comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Worker recovery turn')
    assertReplayPrefix(sessionEvents(observer, state.sessionId), observed)
    await assertIdentityUnchanged(context, state, baseline)
    return {
      taskId: state.taskId,
      sessionId: state.sessionId,
      replayFromSeq,
      observed,
      fault,
      terminal,
    }
  } finally {
    observer.close()
  }
}
