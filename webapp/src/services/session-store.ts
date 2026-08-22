/**
 * Session Store — V4 flat block 模型
 *
 * Session Message 正文经 Server relay 到达，本 store 作为前端缓存。
 * turns 概念已删除，统一为 blocks 数组。
 */

import { produce } from 'immer'
import { create } from 'zustand'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { getClient } from '@/services/agent-client.js'
import type { StateMachineContext } from '@/services/chat-agent-data.js'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { applyEvent } from '@/services/chat-state-machine/index.js'
import { useSessionStatusStore } from '@/services/session-status-store.js'
import type { ContentBlock } from '@/types/chat.js'
import { fromApi, type SessionConfig, type SessionRowResponse } from './session-store-types.js'

export type { SessionConfig, SessionRowResponse } from './session-store-types.js'

type SessionMessages = Record<number, unknown[]>
type SessionBlocks = Record<number, ContentBlock[]>
type SessionSMContexts = Record<number, StateMachineContext>
type NormalizedSessionEvent = Record<string, unknown>
const taskFetchTails = new Map<number, Promise<void>>()
let completeFetchTail = Promise.resolve()

interface SessionState {
  sessions: Record<string, SessionConfig[]>
  messages: SessionMessages
  lastSeq: Record<number, number>
  blocks: SessionBlocks
  smContexts: SessionSMContexts
  loading: boolean
  loadingTaskIds: Record<number, boolean>
  loadedTaskIds: Record<number, boolean>
  taskErrors: Record<number, string | undefined>
  error: string | null
}

interface SessionActions {
  fetchSessions: (taskId: number) => Promise<void>
  fetchAllSessions: (options?: { throwOnError?: boolean; taskIds?: number[] }) => Promise<void>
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

export const useSessionStore = create<SessionStore>()((set, get) => ({
  sessions: {},
  messages: {},
  lastSeq: {},
  blocks: {},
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
    const completePredecessor = completeFetchTail
    const request = Promise.all([previous, completePredecessor]).then(async () => {
      try {
        const client = getClient()
        if (!client) {
          set((state) => ({
            taskErrors: { ...state.taskErrors, [taskId]: '客户端未连接' },
            error: '客户端未连接',
          }))
          return
        }
        const list = await client.session.list({ taskId: taskId })
        set((state) => ({
          sessions: { ...state.sessions, [taskId]: list.map(fromApi) },
          loadedTaskIds: { ...state.loadedTaskIds, [taskId]: true },
          taskErrors: { ...state.taskErrors, [taskId]: undefined },
        }))
      } catch (e) {
        const message = e instanceof Error ? e.message : '加载会话列表失败'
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

  fetchAllSessions: (options) => {
    set({ loading: true, error: null })
    const predecessors = [completeFetchTail, ...taskFetchTails.values()]
    const request = Promise.all(predecessors).then(async () => {
      try {
        const client = getClient()
        if (!client) {
          const error = new Error('客户端未连接')
          set({ loading: false, error: error.message })
          if (options?.throwOnError) throw error
          return
        }
        const list = await client.session.list({})
        const grouped: Record<string, SessionConfig[]> = {}
        for (const taskId of options?.taskIds ?? []) grouped[taskId] = []
        for (const s of list) {
          if (!grouped[s.taskId]) grouped[s.taskId] = []
          grouped[s.taskId].push(fromApi(s))
        }
        set({
          sessions: grouped,
          loadedTaskIds: Object.fromEntries(
            Object.keys(grouped).map((taskId) => [Number(taskId), true]),
          ),
          taskErrors: {},
          loading: false,
        })
      } catch (e) {
        set({ loading: false, error: e instanceof Error ? e.message : '加载全部会话失败' })
        if (options?.throwOnError) throw e
      }
    })
    completeFetchTail = request.catch(() => undefined)
    return request
  },

  addSessionOptimistic: (taskId, session) => {
    set((state) => {
      const existing = state.sessions[taskId] ?? []
      if (existing.some((s) => s.id === session.id)) return state
      return { sessions: { ...state.sessions, [taskId]: [...existing, session] } }
    })
  },

  addSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => {
      const taskId = session.taskId
      const existing = state.sessions[taskId] ?? []
      if (existing.some((s) => s.id === session.id)) {
        return {
          sessions: {
            ...state.sessions,
            [taskId]: existing.map((s) => (s.id === session.id ? session : s)),
          },
        }
      }
      return { sessions: { ...state.sessions, [taskId]: [...existing, session] } }
    })
  },

  updateSessionFromApi: (row) => {
    const session = fromApi(row)
    set((state) => {
      const taskId = session.taskId
      const existing = state.sessions[taskId] ?? []
      if (!existing.some((s) => s.id === session.id)) {
        return { sessions: { ...state.sessions, [taskId]: [...existing, session] } }
      }
      return {
        sessions: {
          ...state.sessions,
          [taskId]: existing.map((s) => (s.id === session.id ? session : s)),
        },
      }
    })
  },

  removeTaskSessions: (taskId) => {
    const sessionIds = new Set((get().sessions[taskId] ?? []).map((session) => session.id))
    useSessionStatusStore.getState().removeSessions([...sessionIds])
    set((state) => {
      const withoutTaskSessions = <T>(record: Record<number, T>): Record<number, T> =>
        Object.fromEntries(
          Object.entries(record).filter(([sessionId]) => !sessionIds.has(Number(sessionId))),
        )
      return {
        sessions: { ...state.sessions, [taskId]: [] },
        loadedTaskIds: { ...state.loadedTaskIds, [taskId]: true },
        messages: withoutTaskSessions(state.messages),
        lastSeq: withoutTaskSessions(state.lastSeq),
        blocks: withoutTaskSessions(state.blocks),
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
        sessionData.eventLog.push(event as SDKMessage)
        applyEvent(event, sessionData, smContext)
        state.blocks[sessionId] = sessionData.blocks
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
      smContexts: { ...state.smContexts, [sessionId]: smContext },
    }))
  },

  getBlocks: (sessionId) => {
    return get().blocks[sessionId] ?? []
  },

  getAllActiveSessions: () => {
    const result: SessionConfig[] = []
    for (const list of Object.values(get().sessions)) {
      for (const s of list) {
        if (s.desiredState === 'active') result.push(s)
      }
    }
    return result
  },

  getActiveSessions: (taskId) => {
    return (get().sessions[taskId] ?? []).filter((s) => s.desiredState === 'active')
  },
}))
