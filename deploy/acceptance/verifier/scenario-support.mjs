import { EventObserver } from './event-observer.mjs'
import {
  assertCheckpoint,
  assertSameIdentity,
  isRecord,
  waitForProductFact,
} from './product-facts.mjs'

export async function createCaseTask(context) {
  const task = await context.client.createTask({
    repoId: context.repoId,
    // 任务标题不写入场景名：Agent 会把场景名当作行为提示（见任务 44123），
    // 例如 "interrupt-and-continue" 会诱导它「继续被中断的工作」。场景名保留在报告里。
    title: 'Runtime standard test',
  })
  if (!Number.isSafeInteger(task.id)) throw new Error('task/create returned no canonical id')
  return { taskId: task.id, lastEventId: 0 }
}

export async function postPrompt(context, state, prompt) {
  const event = await context.client.createComment({
    taskId: state.taskId,
    content: prompt,
  })
  if (!Number.isSafeInteger(event.id)) throw new Error('comment/create returned no event id')
  state.lastEventId = Math.max(state.lastEventId, event.id)
  if (context.executionState) context.executionState.promptSubmitted = true
  return event
}

export async function waitForSession(context, state, waitOptions = {}) {
  const row = await waitForProductFact(
    async () => {
      const response = await context.client.sessions({
        taskId: state.taskId,
        agentId: context.agentId,
      })
      if (!Array.isArray(response.items)) throw new Error('session/list returned invalid items')
      if (response.items.length > 1) throw new Error('Runtime case created duplicate Sessions')
      return response.items.length === 1 ? response.items[0] : undefined
    },
    { label: 'Runtime Session' },
  )
  if (!Number.isSafeInteger(row.id)) throw new Error('Session has no canonical id')
  state.sessionId = row.id
  await waitForProductFact(
    async () => {
      let status
      try {
        status = await context.client.sessionStatus(row.id)
      } catch (error) {
        if (error?.code === 'MessageStoreNotFound') return undefined
        throw error
      }
      if (
        status?.runtimePresent === false &&
        (status.lastStatus === 'preparing' || status.lastStatus === 'not_running')
      ) {
        return undefined
      }
      if (status?.runtimePresent !== true || !isRecord(status.checkpoint)) {
        throw new Error(
          `Runtime Session became unavailable before readiness: ${status?.lastStatus}`,
        )
      }
      return status
    },
    { label: 'Runtime Session readiness', ...waitOptions },
  )
  if (context.executionState) context.executionState.runtimeControlEntered = true
  return row
}

export async function openSessionObserver(context, sessionId, lastSeq = 0) {
  const observer = new EventObserver({ serverUrl: context.serverUrl, token: context.client.token })
  await observer.connect()
  await observer.subscribeSession(sessionId, lastSeq)
  return observer
}

/**
 * 等待 Agent 的回复。Agent 可以用 comment 或 reaction（--reaction-to）回复，两者都算。
 * 超时时把本轮看到的 Agent 回复类型/内容摘要带进 error，便于区分「没回」与「回了但没匹配」。
 */
export async function waitForAgentComment(context, state, predicate, label, options = {}) {
  const seen = []
  const record = (event) => {
    if (seen.length >= 8) return
    seen.push(`${event.type}(${String(event.content).slice(0, 40)})`)
  }
  try {
    return await waitForProductFact(
      async () => {
        const response = await context.client.taskEvents(state.taskId, state.lastEventId)
        if (!Array.isArray(response.items)) throw new Error('task/getEvents returned invalid items')
        for (const event of response.items) {
          if (Number.isSafeInteger(event.id))
            state.lastEventId = Math.max(state.lastEventId, event.id)
          if (
            (event.type === 'comment' || event.type === 'reaction') &&
            event.authorType === 'agent' &&
            event.authorId === context.agentId &&
            typeof event.content === 'string'
          ) {
            if (predicate(event.content)) return event
            record(event)
          }
        }
        return undefined
      },
      { label, ...options },
    )
  } catch (error) {
    if (seen.length === 0) throw error
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`${message}; saw agent replies: ${seen.join(', ')}`)
  }
}

export function hasMarkerLine(content, marker) {
  if (typeof content !== 'string' || typeof marker !== 'string') return false
  return content.split(/\r?\n/u).some((line) => line.trim() === marker)
}

export async function waitForSessionEvent(observer, sessionId, predicate, label, options = {}) {
  const frame = await observer.waitFor(
    (item) =>
      item.type === 'session-event' &&
      isRecord(item.event) &&
      item.event.sessionId === sessionId &&
      predicate(item.event),
    { timeoutMs: 120_000, label, ...options },
  )
  if (!isRecord(frame.event)) throw new Error(`${label} returned an invalid frame`)
  return frame.event
}

export function completedTurn(event) {
  return event.type === 'TurnEnded' && isRecord(event.data) && event.data.outcome === 'completed'
}

/**
 * 中断 turn 的 durable 终态：completed 且带 `interrupted` 事实。
 * 该事实由 `aborted_streaming | aborted_tools` terminal_reason 统一映射（与 runtime 无关，
 * 见 worker-session/sink-factory），用于跳过 reply-reminder 等。
 */
export function interruptedTurn(event) {
  return completedTurn(event) && event.data.interrupted === true
}

export function abortedResult(event) {
  return (
    event.type === 'SDKMessage' &&
    isRecord(event.data) &&
    event.data.type === 'result' &&
    (event.data.terminal_reason === 'aborted_streaming' ||
      event.data.terminal_reason === 'aborted_tools')
  )
}

export function deadTerminal(event) {
  return event.type === 'SessionTerminated' && isRecord(event.data) && event.data.reason === 'dead'
}

export async function readIdentity(context, state) {
  const status = await context.client.sessionStatus(state.sessionId)
  return {
    status,
    identity: assertCheckpoint(status, {
      taskId: state.taskId,
      agentId: context.agentId,
      runtimeType: context.runtimeType,
      sessionId: state.sessionId,
    }),
  }
}

export async function assertIdentityUnchanged(context, state, expected) {
  const current = await readIdentity(context, state)
  assertSameIdentity(current.identity, expected)
  return current
}

export async function waitForEnded(context, sessionId) {
  return await waitForProductFact(
    async () => {
      const session = await context.client.session(sessionId)
      return session.desiredState === 'ended' && session.lastStatus === 'ended'
        ? session
        : undefined
    },
    { label: 'Session ended state' },
  )
}

export async function closeActiveSuiteSessions(context) {
  const response = await context.client.sessions({
    agentId: context.agentId,
    desiredState: 'active',
  })
  if (!Array.isArray(response.items)) throw new Error('session/list returned invalid items')
  for (const session of response.items) {
    if (!Number.isSafeInteger(session.id)) throw new Error('Session has no canonical id')
    await context.client.closeSession(session.id)
    await waitForEnded(context, session.id)
  }
}
