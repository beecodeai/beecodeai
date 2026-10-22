import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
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
 *
 * 失败时（仅本地源码模式）把该 session 最后一条 SessionTerminated 之后的 raw 事实
 * dump 进 error，让报告自己回答「续跑提示注入了吗 / turn 起了吗」。
 */
function truncate(value, size = 160) {
  return typeof value === 'string' && value.length > size ? value.slice(0, size) + '…' : value
}

/** 读 session Message Store：最后一条 SessionTerminated 之后的 raw control_fact / user_prompt。 */
export function readContinuationFacts(daemonDataDir, taskId, sessionId) {
  if (typeof daemonDataDir !== 'string' || daemonDataDir.length === 0) return []
  if (!Number.isSafeInteger(taskId) || !Number.isSafeInteger(sessionId)) return []
  const storePath = join(daemonDataDir, 'tasks', String(taskId), 'sessions', sessionId + '.sqlite')
  let db
  try {
    db = new DatabaseSync(storePath, { readOnly: true })
    const rows = db
      .prepare(
        "SELECT seq, kind, contentType, content FROM messages WHERE kind = 'raw' ORDER BY seq ASC",
      )
      .all()
    let lastTerminalSeq = -1
    const parsed = []
    for (const row of rows) {
      if (row.contentType !== 'control_fact') continue
      try {
        const fact = JSON.parse(row.content)
        if (fact?.type === 'SessionTerminated') lastTerminalSeq = row.seq
        parsed.push({ seq: row.seq, contentType: row.contentType, fact })
      } catch {
        // 忽略无法解析的 raw 行
      }
    }
    const lines = []
    for (const row of rows) {
      if (row.seq <= lastTerminalSeq) continue
      if (row.contentType === 'control_fact') {
        const entry = parsed.find((item) => item.seq === row.seq)
        lines.push(row.seq + ' control_fact ' + truncate(JSON.stringify(entry?.fact ?? {})))
      } else if (row.contentType === 'user_prompt') {
        lines.push(row.seq + ' user_prompt ' + truncate(String(row.content)))
      }
    }
    return lines
  } catch {
    return []
  } finally {
    db?.close()
  }
}

function withFacts(error, context, state) {
  const message = error instanceof Error ? error.message : String(error)
  const facts = readContinuationFacts(context.daemonDataDir, state.taskId, state.sessionId)
  if (facts.length === 0) return error instanceof Error ? error : new Error(message)
  return new Error(
    message + '\nDaemon facts after last SessionTerminated:\n' + facts.join('\n'),
    { cause: error },
  )
}

export async function runDaemonContinuation(context, prompts, mode) {
  const state = await createCaseTask(context)
  let observer
  try {
    await postPrompt(context, state, prompts.daemonRemember)
    await waitForSession(context, state)
    observer = await openSessionObserver(context, state.sessionId)
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Daemon continuation memory comment',
    )
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Daemon continuation memory turn')

    // 新 turn：记住数字 + sleep 8；崩溃后这一轮应自动续跑并回复数字。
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
    const restartRequestedAt = Date.now()
    const fault =
      mode === 'graceful'
        ? await context.client.restartDaemonGracefully(params)
        : await context.client.terminateDaemon(params)
    if (fault.status !== 'scheduled') throw new Error('Daemon restart was not scheduled')
    observer.close()

    const newDaemon = await waitForNewDaemonGeneration(context, oldDaemon.instanceId)
    const newDaemonReadyAt = Date.now()
    observer = await openSessionObserver(context, state.sessionId)
    const recoveryFromIndex = observer.frames.length
    // 关键：这里不再调用 postPrompt；被中断的 turn 必须自己续跑并产出回复。
    await waitForAgentComment(
      context,
      state,
      (content) => content.includes(String(context.first)),
      'Daemon auto-continuation comment',
    )
    const continuationCommentAt = Date.now()
    await waitForSessionEvent(observer, state.sessionId, completedTurn, 'Daemon auto-continuation turn', {
      fromIndex: recoveryFromIndex,
    })
    // Daemon 可用性与模型续跑分开：前者卡 10s，后者只记录（模型耗时不可控）。
    const daemonUnavailableMs = newDaemonReadyAt - restartRequestedAt
    if (mode === 'graceful' && daemonUnavailableMs >= 10_000) {
      throw new Error(`Daemon did not become available within 10s: ${daemonUnavailableMs}ms`)
    }
    return {
      mode,
      taskId: state.taskId,
      sessionId: state.sessionId,
      fault,
      oldDaemon,
      newDaemon,
      restartRequestedAt,
      newDaemonReadyAt,
      continuationCommentAt,
      daemonUnavailableMs,
      continuationMs: continuationCommentAt - newDaemonReadyAt,
    }
  } catch (error) {
    throw withFacts(error, context, state)
  } finally {
    observer?.close()
  }
}
