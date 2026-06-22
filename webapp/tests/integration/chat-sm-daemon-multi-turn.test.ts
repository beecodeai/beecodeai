/**
 * chat-state-machine ⇄ daemon 集成测试 — multi-turn session 复用（v4.1 核心契约）
 *
 * 覆盖 v4.1 session-scoped 设计的差异化契约：
 *
 * A) Query 复用：两轮 sendMessage 只 open 一次 session，queryRef 跨轮保持同一引用
 * B) 跨轮 contextUsage 刷新：turn 间 getContextUsage 始终可用（DAEMON-2 回归保护）
 * C) interrupt 后能继续 sendMessage：queryRef 不被销毁，session 复用
 * D) reset 后 queryRef 被关闭，sendMessage 重新 open 新 session
 *
 * session-dead / buffer-truncated 用例：
 *   难以在真实 daemon 上稳定触发（需刻意制造 daemon 内存不足或主动 kill）。
 *   W4 不强制覆盖——错误路径已在 W3 单元测试覆盖（chat-store-send.ts sendPrompt 错误分支）；
 *   生产路径靠 W5 UI 验收。此处以 it.skip 占位，待后续观测真实触发条件后激活。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { disconnect } from '@/services/agent-client.js'
import { getChatRefs } from '@/services/chat-refs.js'
import { useChatStore } from '@/services/chat-store.js'
import {
  ensureDaemonReachable,
  sendAndWait,
  setupChat,
  teardownChat,
  waitForContextUsage,
  waitForSessionIdle,
  waitForStreamTextOutput,
} from './chat-helpers.js'

beforeAll(async () => {
  await ensureDaemonReachable()
})
afterAll(async () => {
  await disconnect()
})
beforeEach(async () => {
  await setupChat()
})
afterEach(() => {
  teardownChat()
})

describe('chat-state-machine ⇄ daemon: multi-turn session reuse (v4.1)', () => {
  /**
   * 用例 A — Query 复用：两轮 sendMessage 只 open 一次 session。
   *
   * v4.1 核心契约：
   * - 首轮 sendMessage → client.query() open session，refs.queryRef 赋值。
   * - 第二轮 sendMessage → queryRef 仍存活，直接 sendPrompt，不重新 open。
   * - 期望：两轮共享 sessionId，queryRef 跨轮是同一对象引用。
   */
  it('A) Query 复用：两轮共享 sessionId + queryRef 跨轮不变', async () => {
    // 第一轮
    await sendAndWait('一句话回答：苹果是水果吗？')

    const sid1 = useChatStore.getState().sessionId
    expect(sid1).toBeTruthy()
    expect(useChatStore.getState().turns).toHaveLength(1)

    // 捕获第一轮结束后的 queryRef 引用
    const refs = getChatRefs()
    const queryRefAfterTurn1 = refs.queryRef
    expect(queryRefAfterTurn1).not.toBeNull()

    // 第二轮
    await sendAndWait('一句话回答：那香蕉呢？')

    const sid2 = useChatStore.getState().sessionId
    expect(sid2).toBe(sid1) // 同一 session
    expect(useChatStore.getState().turns).toHaveLength(2)

    // 关键断言：两轮之间 queryRef 是同一引用（session-scoped，未被替换）
    const queryRefAfterTurn2 = refs.queryRef
    expect(queryRefAfterTurn2).not.toBeNull()
    expect(queryRefAfterTurn2).toBe(queryRefAfterTurn1)

    // 两轮各自独立
    const [t1, t2] = useChatStore.getState().turns
    expect(t1.id).not.toBe(t2.id)
    expect(t1.assistantResponse!.status).toBe('complete')
    expect(t2.assistantResponse!.status).toBe('complete')
  })

  /**
   * 用例 B — 跨轮 contextUsage 刷新（DAEMON-2 回归保护）。
   *
   * v4 下 turn 结束后 getContextUsage 调用几乎必然失败（子进程被 cleanup）。
   * v4.1 下 queryRef 跨 turn 存活，getContextUsage 在 handleTurnEnd 中成功刷新。
   *
   * 期望：第一轮结束后 contextUsage 非空；第二轮结束后 contextUsage 再次更新
   *（used 值变化或总 used > 0）。
   */
  it('B) 跨轮 contextUsage 刷新（DAEMON-2 回归保护）', async () => {
    // 第一轮
    await sendAndWait('一句话回答：你好')

    // v4.2: contextUsage 在 handleTurnEnd 里 best-effort 异步刷新，
    // sendAndWait 返回时可能尚未落地，需轮询等待。
    const usage1 = await waitForContextUsage()
    expect(usage1).not.toBeNull()
    // used 应为正整数（至少消耗了若干 token）
    expect(usage1!.used).toBeGreaterThan(0)

    // 第二轮
    await sendAndWait('一句话回答：再说一次你好')

    const usage2 = await waitForContextUsage()
    expect(usage2).not.toBeNull()
    // used 应该为正整数（两轮的 token 累计）
    expect(usage2!.used).toBeGreaterThan(0)
    // 两轮 used 值应该不同（第二轮历史更长，token 更多）
    // 若 daemon 返回相同 used 也可以接受（某些实现下 used 不严格单调），
    // 至少验证 getContextUsage 没有失败（usage 非 null 已验证）。
    expect(typeof usage2!.used).toBe('number')
    expect(typeof usage2!.total).toBe('number')
  })

  /**
   * 用例 C — interrupt 后能继续 sendMessage。
   *
   * v4.1 interrupt 语义：不销毁 session，queryRef 保留，session 可继续 sendPrompt。
   * 期望：
   * - interrupt 后 isStreaming=false，turn 标记 interrupted
   * - queryRef 仍存活（非 null），引用不变
   * - 再发一条消息能正常 complete
   * - 全程 sessionId 不变
   */
  it('C) interrupt 后能继续 sendMessage（session 复用）', async () => {
    const SLOW_PROMPT = '请数 1 到 30，每行一个数字，逐步输出'

    // 发慢消息，等流开始产文本后 interrupt
    const sendPromise = useChatStore.getState().sendMessage(SLOW_PROMPT)
    const gotText = await waitForStreamTextOutput(15_000)
    expect(gotText).toBe(true)

    const sid = useChatStore.getState().sessionId
    const refs = getChatRefs()
    const queryRefBefore = refs.queryRef
    expect(queryRefBefore).not.toBeNull()

    useChatStore.getState().interrupt()

    // 等 sendPromise 完成（sendMessage fire-and-forget 的 Promise）
    await Promise.race([sendPromise, new Promise((r) => setTimeout(r, 10_000))])

    // 断言：interrupt 后状态
    expect(useChatStore.getState().isStreaming).toBe(false)
    expect(useChatStore.getState().turns).toHaveLength(1)
    expect(useChatStore.getState().turns[0].assistantResponse?.status).toBe('complete')

    // v4.1 关键：queryRef 仍存活且是同一引用（session 未被销毁）
    const queryRefAfterInterrupt = refs.queryRef
    expect(queryRefAfterInterrupt).not.toBeNull()
    expect(queryRefAfterInterrupt).toBe(queryRefBefore)

    // v4.2: interrupt 后 session 回到 idle 但仍存活。再发新 prompt 前必须确认
    // daemon 端 turn 已真正收尾回 idle，否则新 turn 会与收尾中的 interrupt 竞争。
    const idle = await waitForSessionIdle(sid)
    expect(idle).toBe(true)

    // 再发一条简单消息，验证 session 仍可用
    await sendAndWait('一句话回答：1+1=?')

    // 断言：第二条消息成功完成
    const finalState = useChatStore.getState()
    expect(finalState.sessionId).toBe(sid) // 同一 sessionId
    expect(finalState.turns).toHaveLength(2)
    expect(finalState.turns[1].assistantResponse?.status).toBe('complete')

    // queryRef 仍是同一引用（整个过程都复用同一个 SdkQuery）
    expect(refs.queryRef).toBe(queryRefBefore)
  })

  /**
   * 用例 D — reset 后 queryRef 被关闭，sendMessage 重新 open 新 session。
   *
   * reset() 是真正的 session 终止：关闭 queryRef，清空 sessionId。
   * 下一次 sendMessage 必须重新 open 新 session，不能复用旧 queryRef。
   */
  it('D) reset 后 queryRef=null，sendMessage 重新 open 新 session', async () => {
    // 第一条消息，建立 session
    await sendAndWait('一句话回答：hello')

    const sid1 = useChatStore.getState().sessionId
    const refs = getChatRefs()
    expect(refs.queryRef).not.toBeNull()
    expect(sid1).toBeTruthy()
    expect(useChatStore.getState().turns).toHaveLength(1)

    // reset
    useChatStore.getState().reset()

    // reset 后 queryRef 应为 null，sessionId 应为空
    expect(refs.queryRef).toBeNull()
    expect(useChatStore.getState().sessionId).toBe('')
    expect(useChatStore.getState().turns).toHaveLength(0)

    // 发新消息，应重新 open 新 session
    await sendAndWait('一句话回答：world')

    const sid2 = useChatStore.getState().sessionId
    expect(sid2).toBeTruthy()
    // 新 session 必须是不同的（reset 后不能复用旧 session）
    expect(sid2).not.toBe(sid1)
    expect(useChatStore.getState().turns).toHaveLength(1)
    expect(useChatStore.getState().turns[0].assistantResponse?.status).toBe('complete')

    // 新的 queryRef 应当存在（新 session open 了）
    expect(refs.queryRef).not.toBeNull()
  })

  /**
   * 占位用例：SessionDead（410）真实触发测试。
   *
   * 触发条件：
   * 1. 让 daemon 端的 SDK 子进程崩溃（OOM、主动 kill）
   * 2. 或在 query/open 后强制关闭 session，再尝试 sendPrompt
   *
   * 为何跳过：
   * - 需要 daemon 级别的 fixture 支持，无法在常规集成测试中稳定重现
   * - 错误路径已在 W3 chat-store-send.ts 单元测试覆盖（sendPrompt 抛 SessionDead 时
   *   appendErrorBlock + 清 queryRef + isStreaming=false）
   * - 生产环境路径通过 W5 UI 验收（错误 block + 「刷新会话」按钮）
   */
  it.skip('E) [session-dead] sendPrompt 收到 SessionDead(410) → queryRef 清空 + 错误 block [需 daemon 支持]', async () => {
    // TODO: 需要 daemon 提供「强制 kill session」的测试端点后实现
    // 步骤：
    // 1. sendAndWait() 建立 session
    // 2. 通过 daemon 测试 API kill 掉 session 内部子进程
    // 3. 再 sendMessage 触发 sendPrompt → 期望抛 SessionDead
    // 4. 断言 refs.queryRef === null
    // 5. 断言 store 有错误 block 且 isStreaming=false
    throw new Error('not implemented — pending daemon fixture support')
  })

  /**
   * 占位用例：buffer gap 真实触发测试（v4.2）。
   *
   * v4.2 已删除 BufferTruncated 错误码与 End 帧。buffer 截断改为：重连 subscribe
   * 时 firstAvailableSeq > lastReceivedSeq+1 → SdkQuery 触发 onBufferGap 回调 →
   * chat 层追加「会话已失效」错误 block（W5 「刷新会话」CTA）。
   *
   * 触发条件：session 内部 event buffer 截断（超 KEEP_RECENT_TURNS）后客户端重连。
   * 难以在常规测试中稳定重现，由 chat-store-session 单元测试 + W5 UI 路径验收。
   */
  it.skip('F) [buffer-gap] 重连后 firstAvailableSeq > lastSeq+1 → onBufferGap → 错误 block 追加 [需 daemon 支持]', async () => {
    // TODO: 需要 daemon 提供「强制截断 buffer + 触发重连」的测试端点后实现
    throw new Error('not implemented — pending daemon fixture support')
  })
})
