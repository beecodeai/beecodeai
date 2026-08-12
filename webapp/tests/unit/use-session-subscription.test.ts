/**
 * useSessionSubscription 竞态测试
 *
 * v4.5: 验证 sessionId 隔离后，旧会话的 async IIFE 不会覆盖新会话的状态。
 */

import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionConfig } from '@/services/session-store-types'

// ---------------------------------------------------------------------------
// Mocks — 必须在动态 import 之前
// ---------------------------------------------------------------------------

const mockGetMessages = vi.fn()
const mockSubscribeSession = vi.fn()
const mockUnsubscribeSession = vi.fn()

vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    subscribeSession: mockSubscribeSession,
    unsubscribeSession: mockUnsubscribeSession,
    session: {
      getMessages: mockGetMessages,
    },
  }),
}))

const { useSessionStore } = await import('@/services/session-store.js')
const { useSessionSubscription } = await import('@/pages/tasks/use-session-subscription')
const { subscriptionRegistry } = await import('@/services/subscription-registry.js')

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSession(
  id: string,
  lastStatus: SessionConfig['lastStatus'] = 'idle',
  desiredState: SessionConfig['desiredState'] = 'active',
): SessionConfig {
  return {
    id,
    taskId: 'task-test',
    agentId: 'agent-test',
    computerId: 'computer-test',
    desiredState,
    desiredReason: null,
    lastStatus,
    lastStatusAt: Date.now(),
    createdAt: Date.now(),
    updatedAt: Date.now(),
    desiredEndedAt: null,
  }
}

/**
 * 把裸 SDKMessage 包装成新协议 envelope（StoredSessionMessage 行）。
 * content 字段才是真正的 SDKMessage，contentType 固定为 'sdk_message'。
 */
function envelope(rows: Array<{ seq: number; msg: Record<string, unknown> }>, snapshotSeq = 0) {
  return {
    messages: rows.map((r) => ({
      sessionId: 's-ended',
      runtimeType: 'claude',
      seq: r.seq,
      kind: 'normalized',
      contentType: 'sdk_message',
      refSeq: null,
      content: r.msg,
      createdAt: Date.now(),
    })),
    snapshotSeq,
  }
}

function resetStore() {
  useSessionStore.setState({
    sessions: {},
    messages: {},
    turns: {},
    smContexts: {},
    lastSeq: {},
    loading: false,
    error: null,
  })
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('useSessionSubscription', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockGetMessages.mockResolvedValue({ messages: [] })
    mockSubscribeSession.mockResolvedValue(undefined)
    mockUnsubscribeSession.mockResolvedValue(undefined)
    resetStore()
    subscriptionRegistry.clear()
  })

  describe('sessionId 隔离（竞态回归）', () => {
    it('A→B 快速切换时，A 的 finally 不覆盖 B 的 ws-subscribe', async () => {
      // A 的 subscribe 延迟 resolve，B 的 subscribe 也延迟 —— 模拟网络延迟
      let finishA!: () => void
      const deferredA = new Promise<void>((r) => {
        finishA = r
      })
      let finishB!: () => void
      const deferredB = new Promise<void>((r) => {
        finishB = r
      })

      mockSubscribeSession.mockReturnValueOnce(deferredA).mockReturnValueOnce(deferredB)

      const sessionA = makeSession('a')
      const sessionB = makeSession('b')

      const { result, rerender } = renderHook(
        ({ sid, s }) =>
          useSessionSubscription({
            sessionId: sid,
            session: s,
            taskId: 't1',
          }),
        { initialProps: { sid: 'a', s: sessionA } },
      )

      // 等待 A 进入 ws-subscribe（HTTP 已完成，WS 进行中）
      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('ws-subscribe')
      })

      // 快速切换到 B
      rerender({ sid: 'b', s: sessionB })

      // 等待 B 也进入 ws-subscribe
      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('ws-subscribe')
        expect(mockSubscribeSession).toHaveBeenCalledTimes(2)
      })

      // 💥 关键时刻：A 的 subscribe 完成，finally 块执行
      await act(async () => {
        finishA()
      })

      // 核心断言：B 的 loadPhase 仍为 ws-subscribe，未被 A 的 finally 覆盖
      // 修复前：A 的 finally 执行 setLoadPhase('done')，覆盖共享状态 → B 的加载条消失
      // 修复后：A 的 finally 写入 sessionStates['a']，不影响 sessionStates['b']
      expect(result.current.loadPhase).toBe('ws-subscribe')

      // Cleanup
      finishB()
    })

    describe('last-known status does not control message relay', () => {
      it('failed last-known still loads history and subscribes', async () => {
        mockGetMessages.mockResolvedValueOnce(
          envelope(
            [
              {
                seq: 1,
                msg: {
                  uuid: 'm1',
                  type: 'user',
                  session_id: 's-ended',
                  message: { role: 'user', content: 'hi' },
                  parent_tool_use_id: null,
                },
              },
            ],
            1,
          ),
        )

        const sessionEnded = makeSession('s-ended', 'ended')

        const { result } = renderHook(() =>
          useSessionSubscription({
            sessionId: 's-ended',
            session: sessionEnded,
            taskId: 't1',
          }),
        )

        // last-known does not terminate the independent message relay
        await vi.waitFor(() => {
          expect(result.current.loadPhase).toBe('done')
        })

        expect(mockSubscribeSession).toHaveBeenCalledWith('s-ended', { lastSeq: 1 })
        // HTTP 加载应被调用
        expect(mockGetMessages).toHaveBeenCalledWith({ sessionId: 's-ended' })

        // 新协议：content 字段被解包成真实 SDKMessage 存入 store
        const stored = useSessionStore.getState().messages['s-ended']
        expect(stored).toHaveLength(1)
        expect((stored[0] as { uuid: string }).uuid).toBe('m1')

        // 新协议：snapshotSeq 作为去重水位
        expect(useSessionStore.getState().lastSeq['s-ended']).toBe(1)
      })

      it('ended last-known with cached messages still subscribes', async () => {
        useSessionStore.getState().setMessages('s-ended', [{ uuid: 'cached' }])

        const sessionEnded = makeSession('s-ended', 'ended')

        const { result } = renderHook(() =>
          useSessionSubscription({
            sessionId: 's-ended',
            session: sessionEnded,
            taskId: 't1',
          }),
        )

        await vi.waitFor(() => {
          expect(result.current.loadPhase).toBe('done')
        })

        // 有缓存 → 不调 HTTP
        expect(mockGetMessages).not.toHaveBeenCalled()
        expect(mockSubscribeSession).toHaveBeenCalledWith('s-ended', { lastSeq: 0 })
      })

      it('终态 session HTTP 加载失败时设置 messagesError', async () => {
        mockGetMessages.mockRejectedValueOnce(new Error('连接超时'))

        const sessionEnded = makeSession('s-ended', 'ended')

        const { result } = renderHook(() =>
          useSessionSubscription({
            sessionId: 's-ended',
            session: sessionEnded,
            taskId: 't1',
          }),
        )

        await vi.waitFor(() => {
          expect(result.current.loadPhase).toBe('done')
        })

        expect(result.current.messagesError).toBe('连接超时')
        expect(mockSubscribeSession).not.toHaveBeenCalled()
      })

      it('switching to ended last-known replaces the previous subscription', async () => {
        // 先在非终态 session 上建立 WS 订阅
        let finishWs!: () => void
        const deferred = new Promise<void>((r) => {
          finishWs = r
        })
        mockSubscribeSession.mockReturnValueOnce(deferred)
        mockGetMessages.mockResolvedValue({ messages: [] })

        const sessionActive = makeSession('s-active', 'idle')

        const { result, rerender } = renderHook(
          ({ sid, s }) =>
            useSessionSubscription({
              sessionId: sid,
              session: s,
              taskId: 't1',
            }),
          { initialProps: { sid: 's-active', s: sessionActive } },
        )

        await vi.waitFor(() => {
          expect(result.current.loadPhase).toBe('ws-subscribe')
        })

        // 切换到终态 session
        mockGetMessages.mockResolvedValueOnce({ messages: [] })
        const sessionEnded = makeSession('s-ended', 'ended')
        rerender({ sid: 's-ended', s: sessionEnded })

        // 旧订阅应被取消
        expect(mockUnsubscribeSession).toHaveBeenCalledWith('s-active')

        await vi.waitFor(() => {
          expect(result.current.loadPhase).toBe('done')
        })

        expect(mockSubscribeSession).toHaveBeenCalledTimes(2)

        // Cleanup
        finishWs()
      })

      it('retryLoad 在终态可重试 HTTP 加载', async () => {
        mockGetMessages.mockRejectedValueOnce(new Error('首次失败'))
        mockGetMessages.mockResolvedValueOnce(
          envelope([
            {
              seq: 1,
              msg: {
                uuid: 'm1',
                type: 'user',
                session_id: 's-ended',
                message: { role: 'user', content: 'hi' },
                parent_tool_use_id: null,
              },
            },
          ]),
        )
        mockGetMessages.mockResolvedValue(envelope([]))

        const sessionEnded = makeSession('s-ended', 'ended')

        const { result } = renderHook(() =>
          useSessionSubscription({
            sessionId: 's-ended',
            session: sessionEnded,
            taskId: 't1',
          }),
        )

        await vi.waitFor(() => {
          expect(result.current.messagesError).toBe('首次失败')
        })

        // 重试
        await act(async () => {
          result.current.retryLoad()
        })

        await vi.waitFor(() => {
          expect(result.current.loadPhase).toBe('done')
          expect(result.current.messagesError).toBeNull()
        })

        // HTTP 被调用两次（首次 + 重试）
        expect(mockGetMessages).toHaveBeenCalledTimes(2)
      })
    })

    it('A 失败后切回 A 且 subscribe 成功时，messagesError 被清除', async () => {
      // A 第一次 subscribe 失败
      mockSubscribeSession.mockRejectedValueOnce(new Error('subscribe failed'))
      // B subscribe 成功
      mockSubscribeSession.mockResolvedValueOnce(undefined)
      // A 第二次 subscribe（切回后）成功
      let finishA2!: () => void
      const deferredA2 = new Promise<void>((r) => {
        finishA2 = r
      })
      mockSubscribeSession.mockReturnValueOnce(deferredA2)

      const sessionA = makeSession('a')

      const { result, rerender } = renderHook(
        ({ sid, s }) =>
          useSessionSubscription({
            sessionId: sid,
            session: s,
            taskId: 't1',
          }),
        { initialProps: { sid: 'a', s: sessionA } },
      )

      // A 第一次订阅失败 → done + messagesError
      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('done')
      })
      expect(result.current.messagesError).toBe('实时连接失败，消息可能不会更新')

      // 注入缓存消息（模拟 A 已有历史数据），确保切回 A 时跳过 HTTP 阶段
      // 这样 L193（成功路径清 messagesError）是唯一清错路径，删掉测试就能抓到
      useSessionStore.getState().setMessages('a', [{ data: { uuid: 'msg-1' } }] as unknown[])

      // 切换到 B（B 成功）
      rerender({ sid: 'b', s: makeSession('b') })
      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('done')
      })

      // 切回 A（hasMessages=true → 跳过 HTTP → 直接 ws-subscribe）
      // subscribe 这次成功，L193 的 updateState(sid, { messagesError: null }) 应清除错误
      rerender({ sid: 'a', s: sessionA })
      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('ws-subscribe')
      })

      // A 的第二次 subscribe 成功
      await act(async () => {
        finishA2()
      })

      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('done')
      })

      // 核心断言：A 第二次 subscribe 成功后 messagesError 被清除
      // 修复前：L150-161 成功路径没有 setMessagesError(null)，
      //         靠共享态下 L121 在切到 B 时清除。per-session 方案删了 L121，
      //         不加 L161 的 updateState(sid, { messagesError: null }) 会导致残留
      expect(result.current.messagesError).toBeNull()
    })
  })

  describe('新协议 envelope 解析（211）', () => {
    it('session_terminated 行作为 SessionTerminated 事件进入 chat', async () => {
      mockGetMessages.mockResolvedValueOnce({
        messages: [
          {
            sessionId: 's-ended',
            runtimeType: 'claude',
            seq: 1,
            kind: 'normalized',
            contentType: 'sdk_message',
            refSeq: null,
            content: {
              uuid: 'm1',
              type: 'user',
              session_id: 's-ended',
              message: { role: 'user', content: 'hi' },
              parent_tool_use_id: null,
            },
            createdAt: Date.now(),
          },
          {
            sessionId: 's-ended',
            runtimeType: 'claude',
            seq: 2,
            kind: 'normalized',
            contentType: 'session_terminated',
            refSeq: null,
            content: { reason: 'completed' },
            createdAt: Date.now(),
          },
        ],
        snapshotSeq: 2,
      })

      const sessionEnded = makeSession('s-ended', 'ended')

      const { result } = renderHook(() =>
        useSessionSubscription({
          sessionId: 's-ended',
          session: sessionEnded,
          taskId: 't1',
        }),
      )

      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('done')
      })

      // V4: user_prompt + session_terminated 也进 chat
      const stored = useSessionStore.getState().messages['s-ended']
      expect(stored).toHaveLength(2)
      expect(stored[1].type).toBe('SessionTerminated')

      // snapshotSeq 取 MAX(seq)，控制行的 seq 也计入水位
      expect(useSessionStore.getState().lastSeq['s-ended']).toBe(2)
    })

    it('非终态：HTTP 加载后 WS 订阅使用 snapshotSeq 作为 lastSeq 增量起点', async () => {
      mockGetMessages.mockResolvedValueOnce(envelope([{ seq: 7, msg: { uuid: 'm7' } }], 7))
      let finishWs!: () => void
      const deferred = new Promise<void>((r) => {
        finishWs = r
      })
      mockSubscribeSession.mockReturnValueOnce(deferred)

      const sessionActive = makeSession('s-active', 'idle')

      const { result } = renderHook(() =>
        useSessionSubscription({
          sessionId: 's-active',
          session: sessionActive,
          taskId: 't1',
        }),
      )

      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('ws-subscribe')
      })

      // WS 订阅应带 lastSeq 增量起点（来自 snapshotSeq）
      expect(mockSubscribeSession).toHaveBeenCalledWith('s-active', { lastSeq: 7 })

      finishWs()
    })

    it('自动翻页拉全量：多页 history 汇总后用首包 snapshotSeq 作为锚点', async () => {
      // 模拟两页 ascending history：最新页 seq 51-55 (asc)，旧页 seq 46-50 (asc)
      // daemon 真实返回是 seq 升序
      mockGetMessages
        .mockResolvedValueOnce({
          messages: Array.from({ length: 5 }, (_, i) => ({
            sessionId: 's-active',
            runtimeType: 'claude',
            seq: 51 + i,
            kind: 'normalized' as const,
            contentType: 'sdk_message' as const,
            refSeq: null,
            content: { uuid: `m-${51 + i}` },
            createdAt: Date.now(),
          })),
          snapshotSeq: 55,
          hasMore: true,
        })
        .mockResolvedValueOnce({
          messages: Array.from({ length: 5 }, (_, i) => ({
            sessionId: 's-active',
            runtimeType: 'claude',
            seq: 46 + i,
            kind: 'normalized' as const,
            contentType: 'sdk_message' as const,
            refSeq: null,
            content: { uuid: `m-${46 + i}` },
            createdAt: Date.now(),
          })),
          snapshotSeq: 50,
          hasMore: false,
        })

      let finishWs!: () => void
      const deferred = new Promise<void>((r) => {
        finishWs = r
      })
      mockSubscribeSession.mockReturnValueOnce(deferred)

      const sessionActive = makeSession('s-active', 'idle')

      const { result } = renderHook(() =>
        useSessionSubscription({
          sessionId: 's-active',
          session: sessionActive,
          taskId: 't1',
        }),
      )

      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('ws-subscribe')
      })

      // 首请求不传 beforeSeq
      expect(mockGetMessages).toHaveBeenNthCalledWith(1, { sessionId: 's-active' })
      // 第二请求传首包最小 seq（51）作为 beforeSeq
      expect(mockGetMessages).toHaveBeenNthCalledWith(2, { sessionId: 's-active', beforeSeq: 51 })

      // 两页共 10 条消息都已解包，无重复
      const stored = useSessionStore.getState().messages['s-active']
      expect(stored).toHaveLength(10)
      expect((stored[0] as { uuid: string }).uuid).toBe('m-46')
      expect((stored[9] as { uuid: string }).uuid).toBe('m-55')

      // 锚点用首包 snapshotSeq=55，不被最后一页覆盖
      expect(useSessionStore.getState().lastSeq['s-active']).toBe(55)
      // WS 订阅用首包 snapshotSeq
      expect(mockSubscribeSession).toHaveBeenCalledWith('s-active', { lastSeq: 55 })

      finishWs()
    })

    it('自动翻页拉全量：3 页 history 全拉取', async () => {
      // 模拟 3 页 ascending：seq 91-100, seq 81-90, seq 71-80
      const makePage = (start: number, hasMore: boolean) => ({
        messages: Array.from({ length: 10 }, (_, i) => ({
          sessionId: 's-active',
          runtimeType: 'claude',
          seq: start + i,
          kind: 'normalized' as const,
          contentType: 'sdk_message' as const,
          refSeq: null,
          content: { uuid: `m-${start + i}` },
          createdAt: Date.now(),
        })),
        snapshotSeq: start + 9,
        hasMore,
      })

      mockGetMessages
        .mockResolvedValueOnce(makePage(91, true))
        .mockResolvedValueOnce(makePage(81, true))
        .mockResolvedValueOnce(makePage(71, false))

      let finishWs!: () => void
      const deferred = new Promise<void>((r) => {
        finishWs = r
      })
      mockSubscribeSession.mockReturnValueOnce(deferred)

      const sessionActive = makeSession('s-active', 'idle')

      const { result } = renderHook(() =>
        useSessionSubscription({
          sessionId: 's-active',
          session: sessionActive,
          taskId: 't1',
        }),
      )

      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('ws-subscribe')
      })

      // 验证 beforeSeq 链：首请求无 beforeSeq，其后传每页最小 seq
      expect(mockGetMessages).toHaveBeenNthCalledWith(1, { sessionId: 's-active' })
      expect(mockGetMessages).toHaveBeenNthCalledWith(2, { sessionId: 's-active', beforeSeq: 91 })
      expect(mockGetMessages).toHaveBeenNthCalledWith(3, { sessionId: 's-active', beforeSeq: 81 })

      const stored = useSessionStore.getState().messages['s-active']
      expect(stored).toHaveLength(30)
      expect((stored[0] as { uuid: string }).uuid).toBe('m-71')
      expect((stored[29] as { uuid: string }).uuid).toBe('m-100')
      // 首包 snapshotSeq=100
      expect(useSessionStore.getState().lastSeq['s-active']).toBe(100)
      expect(mockSubscribeSession).toHaveBeenCalledWith('s-active', { lastSeq: 100 })

      finishWs()
    })

    it('翻页中 session_terminated 行进 chat，首包 snapshotSeq 不受终端行影响', async () => {
      mockGetMessages
        .mockResolvedValueOnce({
          messages: [
            {
              sessionId: 's-ended',
              runtimeType: 'claude',
              seq: 55,
              kind: 'normalized' as const,
              contentType: 'sdk_message' as const,
              refSeq: null,
              content: { uuid: 'm-55' },
              createdAt: Date.now(),
            },
          ],
          snapshotSeq: 55,
          hasMore: true,
        })
        .mockResolvedValueOnce({
          messages: [
            {
              sessionId: 's-ended',
              runtimeType: 'claude',
              seq: 50,
              kind: 'normalized' as const,
              contentType: 'session_terminated' as const,
              refSeq: null,
              content: { reason: 'completed' },
              createdAt: Date.now(),
            },
          ],
          snapshotSeq: 50,
          hasMore: false,
        })

      const sessionEnded = makeSession('s-ended', 'ended')
      const { result } = renderHook(() =>
        useSessionSubscription({
          sessionId: 's-ended',
          session: sessionEnded,
          taskId: 't1',
        }),
      )

      await vi.waitFor(() => {
        expect(result.current.loadPhase).toBe('done')
      })

      // V4: sdk_message + session_terminated 都进 chat
      const stored = useSessionStore.getState().messages['s-ended']
      expect(stored).toHaveLength(2)
      // 首包 snapshotSeq 不被 terminal 页的 seq 覆盖
      expect(useSessionStore.getState().lastSeq['s-ended']).toBe(55)
    })

    it('hasMore=false 时不发额外请求（单页 = 初始请求一次）', async () => {
      mockGetMessages.mockResolvedValueOnce(
        envelope(
          [
            { seq: 3, msg: { uuid: 'm3' } },
            { seq: 4, msg: { uuid: 'm4' } },
          ],
          4,
        ),
      )

      let finishWs!: () => void
      const deferred = new Promise<void>((r) => {
        finishWs = r
      })
      mockSubscribeSession.mockReturnValueOnce(deferred)

      const sessionActive = makeSession('s-active', 'idle')
      renderHook(() =>
        useSessionSubscription({
          sessionId: 's-active',
          session: sessionActive,
          taskId: 't1',
        }),
      )

      await vi.waitFor(() => {
        // 仅一次 HTTP 请求
        expect(mockGetMessages).toHaveBeenCalledTimes(1)
      })

      finishWs()
    })
  })
})
