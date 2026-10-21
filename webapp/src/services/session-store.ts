/**
 * Session Store — V4 flat block 模型
 *
 * Session Message 正文经 Server relay 到达，本 store 作为前端缓存。
 * turns 概念已删除，统一为 blocks 数组。
 */

import { produce } from 'immer'
import { create } from 'zustand'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client.js'
import type { StateMachineContext } from '@/services/chat-agent-data.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { applyEvent } from '@/services/chat-state-machine/index.js'
import { useSessionStatusStore } from '@/services/session-status-store.js'
import type { StoreRefreshOptions } from '@/services/store-refresh-options.js'
import type { ContentBlock } from '@/types/chat.js'
import { fromApi, type SessionConfig, type SessionRowResponse } from './session-store-types.js'

export type { SessionConfig } from './session-store-types.js'

type SessionMessages = Record<number, unknown[]>
type SessionBlocks = Record<number, ContentBlock[]>
type SessionSMContexts = Record<number, StateMachineContext>
type NormalizedSessionEvent = Record<string, unknown>
const taskFetchTails = new Map<number, Promise<void>>()

interface SessionState {
  sessionById: Record<string, SessionConfig>
  sessionIdsByTask: Record<number, number[]>
  latestSessionIdByTaskAgent: Record<string, number>
  latestSummaryLoadedTaskIds: Record<number, boolean>
  sessionPageCursorByTask: Record<number, string | null>
  sessionHasMoreByTask: Record<number, boolean>
  sessionTotalByTask: Record<number, number>
  messages: SessionMessages
  lastSeq: Record<number, number>
  blocks: SessionBlocks
  /** 各会话累计成功压缩次数；由状态机在 context_compaction 标记处维护。 */
  compactionCounts: Record<number, number>
  smContexts: SessionSMContexts
  loading: boolean
  loadingTaskIds: Record<number, boolean>
  loadedTaskIds: Record<number, boolean>
  taskErrors: Record<number, string | undefined>
  error: string | null
}

interface SessionActions {
  fetchSessions: (taskId: number) => Promise<void>
  loadMoreSessions: (taskId: number) => Promise<void>
  fetchLatestSessionSummaries: (taskIds: number[], options?: StoreRefreshOptions) => Promise<void>
  refreshSession: (
    sessionId: number,
    options?: { throwOnError?: boolean; updateLatestWhenSummaryUnknown?: boolean },
  ) => Promise<void>
  removeSession: (sessionId: number) => void
  addSessionOptimistic: (taskId: number, session: SessionConfig) => void
  addSessionFromApi: (session: SessionRowResponse) => void
  updateSessionFromApi: (session: SessionRowResponse) => void
  removeTaskSessions: (taskId: number) => void
  setMessages: (sessionId: number, messages: unknown[]) => void
  setLastSeq: (sessionId: number, seq: number) => void
  /** 原子应用一条已归一的实时事件（event 必须带 _seq）。 */
  applySessionEvent: (sessionId: number, seq: number, event: NormalizedSessionEvent) => void
  /** 从缓存消息重建 blocks。 */
  buildBlocks: (sessionId: number) => void
  getBlocks: (sessionId: number) => ContentBlock[]
  getAllActiveSessions: () => SessionConfig[]
  getActiveSessions: (taskId: number) => SessionConfig[]
}

export type SessionStore = SessionState & SessionActions

const latestKey = (taskId: number, agentId: number) => `${taskId}:${agentId}`

function compareSession(left: SessionConfig, right: SessionConfig): number {
  return right.createdAt - left.createdAt || right.id - left.id
}

function mergeSessionState(
  state: SessionState,
  session: SessionConfig,
  options: { updateLatestWhenSummaryUnknown?: boolean } = {},
): Partial<SessionState> {
  const current = state.sessionById[session.id]
  if (current && current.updatedAt > session.updatedAt) return {}
  const sessionById: Record<string, SessionConfig> = {
    ...state.sessionById,
    [session.id]: session,
  }
  let sessionIdsByTask = state.sessionIdsByTask
  if (state.loadedTaskIds[session.taskId]) {
    sessionIdsByTask = {
      ...state.sessionIdsByTask,
      [session.taskId]: [
        ...new Set([...(state.sessionIdsByTask[session.taskId] ?? []), session.id]),
      ].sort((left, right) => compareSession(sessionById[left], sessionById[right])),
    }
  }
  let latestSessionIdByTaskAgent = state.latestSessionIdByTaskAgent
  if (state.latestSummaryLoadedTaskIds[session.taskId] || options.updateLatestWhenSummaryUnknown) {
    const key = latestKey(session.taskId, session.agentId)
    const latest = state.latestSessionIdByTaskAgent[key]
      ? sessionById[state.latestSessionIdByTaskAgent[key]]
      : undefined
    if (!latest || compareSession(session, latest) < 0)
      latestSessionIdByTaskAgent = { ...state.latestSessionIdByTaskAgent, [key]: session.id }
  }
  return { sessionById, sessionIdsByTask, latestSessionIdByTaskAgent }
}

export const useSessionStore = create<SessionStore>()((set, get) => ({
  sessionById: {},
  sessionIdsByTask: {},
  latestSessionIdByTaskAgent: {},
  latestSummaryLoadedTaskIds: {},
  sessionPageCursorByTask: {},
  sessionHasMoreByTask: {},
  sessionTotalByTask: {},
  messages: {},
  lastSeq: {},
  blocks: {},
  compactionCounts: {},
  smContexts: {},
  loading: false,
  loadingTaskIds: {},
  loadedTaskIds: {},
  taskErrors: {},
  error: null,

  fetchSessions: (taskId) => {
    set((state) => ({
      loadingTaskIds: { ...state.loadingTaskIds, [taskId]: true },
      taskErrors: { ...state.taskErrors, [taskId]: undefined },
      error: null,
    }))
    const previous = taskFetchTails.get(taskId) ?? Promise.resolve()
    const request = previous.then(async () => {
      try {
        const client = getClient()
        if (!client) {
          set((state) => ({
            taskErrors: { ...state.taskErrors, [taskId]: '客户端未连接' },
            error: '客户端未连接',
          }))
          return
        }
        const page = await client.session.listPage({ taskId: taskId })
        set((state) => ({
          sessionById: page.items.reduce(
            (byId, row) => {
              const session = fromApi(row)
              const current = byId[session.id]
              if (!current || current.updatedAt <= session.updatedAt) byId[session.id] = session
              return byId
            },
            { ...state.sessionById },
          ),
          sessionIdsByTask: {
            ...state.sessionIdsByTask,
            [taskId]: page.items.map((session) => session.id),
          },
          sessionPageCursorByTask: {
            ...state.sessionPageCursorByTask,
            [taskId]: page.nextCursor,
          },
          sessionHasMoreByTask: {
            ...state.sessionHasMoreByTask,
            [taskId]: page.hasMore,
          },
          sessionTotalByTask: { ...state.sessionTotalByTask, [taskId]: page.total },
          loadedTaskIds: { ...state.loadedTaskIds, [taskId]: true },
          taskErrors: { ...state.taskErrors, [taskId]: undefined },
        }))
      } catch (e) {
        const message = errorText(e)
        set((state) => ({
          taskErrors: { ...state.taskErrors, [taskId]: message },
          error: message,
        }))
      }
    })
    taskFetchTails.set(taskId, request)
    void request.finally(() => {
      if (taskFetchTails.get(taskId) !== request) return
      taskFetchTails.delete(taskId)
      set((state) => ({
        loadingTaskIds: { ...state.loadingTaskIds, [taskId]: false },
      }))
    })
    return request
  },

  loadMoreSessions: async (taskId) => {
    const client = getClient()
    const cursor = get().sessionPageCursorByTask[taskId]
    if (!client || !cursor || !get().sessionHasMoreByTask[taskId]) return
    const page = await client.session.listPage({ taskId, cursor })
    set((state) => {
      let sessionById = state.sessionById
      for (const row of page.items) {
        const session = fromApi(row)
        if ((sessionById[session.id]?.updatedAt ?? -1) > session.updatedAt) continue
        sessionById = { ...sessionById, [session.id]: session }
      }
      return {
        sessionById,
        sessionIdsByTask: {
          ...state.sessionIdsByTask,
          [taskId]: [
            ...new Set([...(state.sessionIdsByTask[taskId] ?? []), ...page.items.map((s) => s.id)]),
          ],
        },
        sessionPageCursorByTask: { ...state.sessionPageCursorByTask, [taskId]: page.nextCursor },
        sessionHasMoreByTask: { ...state.sessionHasMoreByTask, [taskId]: page.hasMore },
        sessionTotalByTask: { ...state.sessionTotalByTask, [taskId]: page.total },
      }
    })
  },

  fetchLatestSessionSummaries: async (taskIds, options) => {
    const client = getClient()
    if (!client) {
      const error = new Error('客户端未连接')
      if (options?.throwOnError) throw error
      set({ error: errorText(error) })
      return
    }
    const requested = [...new Set(taskIds)]
    const incoming: SessionConfig[] = []
    try {
      for (let index = 0; index < requested.length; index += 50) {
        const batch = requested.slice(index, index + 50)
        let cursor: string | undefined
        do {
          const page = await client.session.listPage({
            taskIds: batch,
            latestPerTaskAgent: true,
            cursor,
          })
          incoming.push(...page.items.map(fromApi))
          cursor = page.nextCursor ?? undefined
        } while (cursor)
      }
      if (options?.shouldCommit?.() === false) return
      set((state) => {
        let sessionById = state.sessionById
        for (const session of incoming) {
          if ((sessionById[session.id]?.updatedAt ?? -1) > session.updatedAt) continue
          sessionById = { ...sessionById, [session.id]: session }
        }
        const requestedSet = new Set(requested)
        const latestSessionIdByTaskAgent = Object.fromEntries(
          Object.entries(state.latestSessionIdByTaskAgent).filter(([key]) => {
            const taskId = Number(key.split(':', 1)[0])
            return !requestedSet.has(taskId)
          }),
        )
        for (const session of incoming)
          latestSessionIdByTaskAgent[latestKey(session.taskId, session.agentId)] = session.id
        return {
          sessionById,
          latestSessionIdByTaskAgent,
          latestSummaryLoadedTaskIds: {
            ...state.latestSummaryLoadedTaskIds,
            ...Object.fromEntries(requested.map((taskId) => [taskId, true])),
          },
          loading: false,
        }
      })
    } catch (error) {
      if (options?.shouldCommit?.() !== false) set({ error: errorText(error) })
      if (options?.throwOnError) throw error
    }
  },

  refreshSession: async (sessionId, options) => {
    const client = getClient()
    if (!client) return
    try {
      const session = fromApi(await client.session.get({ sessionId }))
      set((state) =>
        mergeSessionState(state, session, {
          updateLatestWhenSummaryUnknown: options?.updateLatestWhenSummaryUnknown,
        }),
      )
    } catch (error) {
      if (isSdkError(error) && error.code === 'SessionNotFound') get().removeSession(sessionId)
      if (options?.throwOnError) throw error
    }
  },

  removeSession: (sessionId) => {
    useSessionStatusStore.getState().removeSessions([sessionId])
    set((state) => {
      const sessionById = { ...state.sessionById }
      delete sessionById[sessionId]
      return {
        sessionById,
        sessionIdsByTask: Object.fromEntries(
          Object.entries(state.sessionIdsByTask).map(([taskId, ids]) => [
            taskId,
            ids.filter((id) => id !== sessionId),
          ]),
        ),
        latestSessionIdByTaskAgent: Object.fromEntries(
          Object.entries(state.latestSessionIdByTaskAgent).filter(([, id]) => id !== sessionId),
        ),
        messages: Object.fromEntries(
          Object.entries(state.messages).filter(([id]) => Number(id) !== sessionId),
        ),
        lastSeq: Object.fromEntries(
          Object.entries(state.lastSeq).filter(([id]) => Number(id) !== sessionId),
        ),
        blocks: Object.fromEntries(
          Object.entries(state.blocks).filter(([id]) => Number(id) !== sessionId),
        ),
        compactionCounts: Object.fromEntries(
          Object.entries(state.compactionCounts).filter(([id]) => Number(id) !== sessionId),
        ),
        smContexts: Object.fromEntries(
          Object.entries(state.smContexts).filter(([id]) => Number(id) !== sessionId),
        ),
      }
    })
  },

  addSessionOptimistic: (taskId, session) => {
    void taskId
    set((state) => {
      if (state.sessionById[session.id]) return state
      return mergeSessionState(state, session)
    })
  },

  addSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => mergeSessionState(state, session))
  },

  updateSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => mergeSessionState(state, session))
  },

  removeTaskSessions: (taskId) => {
    const sessionIds = new Set([
      ...(get().sessionIdsByTask[taskId] ?? []),
      ...Object.entries(get().latestSessionIdByTaskAgent)
        .filter(([key]) => Number(key.split(':', 1)[0]) === taskId)
        .map(([, sessionId]) => sessionId),
    ])
    useSessionStatusStore.getState().removeSessions([...sessionIds])
    set((state) => {
      const withoutTaskSessions = <T>(record: Record<number, T>): Record<number, T> =>
        Object.fromEntries(
          Object.entries(record).filter(([sessionId]) => !sessionIds.has(Number(sessionId))),
        )
      return {
        sessionById: Object.fromEntries(
          Object.entries(state.sessionById).filter(
            ([sessionId]) => !sessionIds.has(Number(sessionId)),
          ),
        ),
        sessionIdsByTask: { ...state.sessionIdsByTask, [taskId]: [] },
        latestSessionIdByTaskAgent: Object.fromEntries(
          Object.entries(state.latestSessionIdByTaskAgent).filter(
            ([key]) => Number(key.split(':', 1)[0]) !== taskId,
          ),
        ),
        loadedTaskIds: { ...state.loadedTaskIds, [taskId]: true },
        messages: withoutTaskSessions(state.messages),
        lastSeq: withoutTaskSessions(state.lastSeq),
        blocks: withoutTaskSessions(state.blocks),
        compactionCounts: withoutTaskSessions(state.compactionCounts),
        smContexts: withoutTaskSessions(state.smContexts),
      }
    })
  },

  setMessages: (sessionId, messages) => {
    set((state) => ({ messages: { ...state.messages, [sessionId]: messages } }))
  },

  setLastSeq: (sessionId, seq) => {
    set((state) => {
      const prev = state.lastSeq[sessionId]
      return {
        lastSeq: {
          ...state.lastSeq,
          [sessionId]: prev === undefined ? seq : Math.max(prev, seq),
        },
      }
    })
  },

  applySessionEvent: (sessionId, seq, event) => {
    if (!sessionId || !Number.isSafeInteger(seq) || seq < 0) {
      throw new Error('Invalid Session relay identity')
    }
    set(
      produce((state: SessionState) => {
        const previousSeq = state.lastSeq[sessionId] ?? -1
        if (seq <= previousSeq) return

        if (!state.messages[sessionId]) state.messages[sessionId] = []
        state.messages[sessionId].push(event)

        let smContext = state.smContexts[sessionId]
        if (!smContext) {
          smContext = createInitialSMContext()
          state.smContexts[sessionId] = smContext
        }

        const sessionData = createInitialSessionData(sessionId)
        sessionData.blocks = state.blocks[sessionId] ?? []
        // SessionData 每条事件都会重建：先把已累计的压缩次数回填进来，applyEvent 里命中
        // context_compaction 才会 +1，apply 后再写回；否则每条事件都会把它清零。
        sessionData.compactionCount = state.compactionCounts[sessionId] ?? 0
        sessionData.eventLog.push(event as SDKMessage)
        applyEvent(event, sessionData, smContext)
        state.blocks[sessionId] = sessionData.blocks
        state.compactionCounts[sessionId] = sessionData.compactionCount
        state.lastSeq[sessionId] = seq
      }),
    )
  },

  buildBlocks: (sessionId) => {
    const messages = get().messages[sessionId] ?? []
    const smContext = createInitialSMContext()

    if (messages.length === 0) {
      set((state) => ({
        blocks: { ...state.blocks, [sessionId]: [] },
        compactionCounts: { ...state.compactionCounts, [sessionId]: 0 },
        smContexts: { ...state.smContexts, [sessionId]: smContext },
      }))
      return
    }

    const sessionData = createInitialSessionData(sessionId)

    for (const msg of messages) {
      sessionData.eventLog.push(msg as SDKMessage)
      applyEvent(msg as SDKMessage, sessionData, smContext)
    }

    set((state) => ({
      blocks: { ...state.blocks, [sessionId]: sessionData.blocks },
      compactionCounts: { ...state.compactionCounts, [sessionId]: sessionData.compactionCount },
      smContexts: { ...state.smContexts, [sessionId]: smContext },
    }))
  },

  getBlocks: (sessionId) => {
    return get().blocks[sessionId] ?? []
  },

  getAllActiveSessions: () => {
    const result: SessionConfig[] = []
    for (const session of Object.values(get().sessionById))
      if (session.desiredState === 'active') result.push(session)
    return result
  },

  getActiveSessions: (taskId) => {
    return (get().sessionIdsByTask[taskId] ?? [])
      .map((id) => get().sessionById[id])
      .filter((session): session is SessionConfig => session?.desiredState === 'active')
  },
}))
