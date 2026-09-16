import { EventObserver } from './event-observer.mjs'
import {
  assertCheckpoint,
  assertSameIdentity,
  isRecord,
  waitForProductFact,
} from './product-facts.mjs'

export async function createCaseTask(context, name) {
  const task = await context.client.createTask({
    repoId: context.repoId,
    title: `Runtime standard test: ${name}`,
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

export async function waitForAgentComment(context, state, predicate, label) {
  return await waitForProductFact(
    async () => {
      const response = await context.client.taskEvents(state.taskId, state.lastEventId)
      if (!Array.isArray(response.items)) throw new Error('task/getEvents returned invalid items')
      for (const event of response.items) {
        if (Number.isSafeInteger(event.id))
          state.lastEventId = Math.max(state.lastEventId, event.id)
        if (
          event.type === 'comment' &&
          event.authorType === 'agent' &&
          event.authorId === context.agentId &&
          typeof event.content === 'string' &&
          predicate(event.content)
        ) {
          return event
        }
      }
      return undefined
    },
    { label },
  )
}

export function hasMarkerLine(content, marker) {
  if (typeof content !== 'string' || typeof marker !== 'string') return false
  return content.split(/\r?\n/u).some((line) => line.trim() === marker)
}

export function sessionEvents(observer, sessionId, fromIndex = 0) {
  return observer.frames
    .slice(fromIndex)
    .filter(
      (frame) =>
        frame.type === 'session-event' &&
        isRecord(frame.event) &&
        frame.event.sessionId === sessionId,
    )
    .map((frame) => frame.event)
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

export function abortedResult(event) {
  return (
    event.type === 'SDKMessage' &&
    isRecord(event.data) &&
    event.data.type === 'result' &&
    (event.data.terminal_reason === 'aborted_streaming' ||
      event.data.terminal_reason === 'aborted_tools')
  )
}

function sdkContentBlocks(event) {
  if (event.type !== 'SDKMessage' || !isRecord(event.data) || !isRecord(event.data.message)) {
    return []
  }
  return Array.isArray(event.data.message.content) ? event.data.message.content : []
}

export function bashSleep30ToolUseId(event) {
  for (const block of sdkContentBlocks(event)) {
    if (
      isRecord(block) &&
      block.type === 'tool_use' &&
      block.name === 'bash' &&
      typeof block.id === 'string' &&
      isRecord(block.input) &&
      typeof block.input.command === 'string' &&
      /^\s*sleep\s+30(?=\s*(?:$|&&|\|\||;))/u.test(block.input.command)
    ) {
      return block.id
    }
  }
  return null
}

export function isAbortedToolResult(event, toolUseId) {
  return sdkContentBlocks(event).some(
    (block) =>
      isRecord(block) &&
      block.type === 'tool_result' &&
      block.tool_use_id === toolUseId &&
      block.is_error === true &&
      typeof block.content === 'string' &&
      /aborted/iu.test(block.content),
  )
}

export function isUserPromptContaining(event, expected) {
  return (
    event.type === 'UserPrompt' &&
    isRecord(event.data) &&
    typeof event.data.text === 'string' &&
    event.data.text.includes(expected)
  )
}

export function interruptedTurn(event) {
  return completedTurn(event) && event.data.interrupted === true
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

export async function closeFailedCase(context, state) {
  if (!state.sessionId) return
  await context.client.closeSession(state.sessionId)
  await waitForEnded(context, state.sessionId)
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
