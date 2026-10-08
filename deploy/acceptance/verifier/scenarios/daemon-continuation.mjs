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
import { waitForNewDaemonGeneration } from './daemon-crash-and-resume.mjs'

/**
 * 共享实现：turn_running 时重启 Daemon，新实例恢复后**不再投递任何新消息**，
 * 断言被中断的那一轮 turn 自动续跑并产出回复。
 *
 * - mode=crash：硬退出（acceptance/terminateDaemon，等价 SIGKILL/OOM）；
 * - mode=graceful：优雅停机（acceptance/restartDaemonGracefully，走与 SIGTERM/systemctl restart 相同的 drainRuntimes 路径）。
 *
 * 现有 daemon-crash-and-resume 验证的是「恢复后发新消息仍能回忆」，本用例验证的是
 * 「不发新消息也自动续跑」——正是任务 43964 要解决的行为。
 */
export async function runDaemonContinuation(context, prompts, mode, name) {
  const state = await createCaseTask(context, name)
  await postPrompt(context, state, prompts.daemonRemember)
  await waitForSession(context, state)
  let observer = await openSessionObserver(context, state.sessionId)
  try {
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Daemon continuation memory comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Daemon continuation memory turn')

    // 新 turn：记住数字 + sleep 30；崩溃后这一轮应自动续跑并回复数字。
    await postPrompt(context, state, prompts.interrupt)
    await waitForProductFact(
      async () =>
        (await context.client.sessionStatus(state.sessionId)).lastStatus === 'turn_running'
          ? true
          : undefined,
      { label: 'active turn before Daemon restart' },
    )
    const oldDaemon = await context.client.computerStatus(context.computerId)
    if (!oldDaemon?.instanceId) throw new Error('Daemon generation is unavailable')
    const params = { computerId: context.computerId, daemonInstanceId: oldDaemon.instanceId }
    const fault =
      mode === 'graceful'
        ? await context.client.restartDaemonGracefully(params)
        : await context.client.terminateDaemon(params)
    if (fault.status !== 'scheduled') throw new Error('Daemon restart was not scheduled')
    observer.close()

    const newDaemon = await waitForNewDaemonGeneration(context, oldDaemon.instanceId)
    observer = await openSessionObserver(context, state.sessionId)
    const recoveryFromIndex = observer.frames.length
    // 关键：这里不再调用 postPrompt；被中断的 turn 必须自己续跑并产出回复。
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Daemon auto-continuation comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Daemon auto-continuation turn', {
      fromIndex: recoveryFromIndex,
    })
    return { mode, taskId: state.taskId, sessionId: state.sessionId, fault, oldDaemon, newDaemon }
  } finally {
    observer.close()
  }
}