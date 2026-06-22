/**
 * chat-state-machine ⇄ daemon 集成测试 — 流生命周期
 *
 * 覆盖：interrupt 标记 / reset 清场 / eventLog 累积 / streamEpoch 递增 / resumeStream 重连。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { disconnect, getClient } from '@/services/agent-client.js'
import { getChatRefs } from '@/services/chat-refs.js'
import { useChatStore } from '@/services/chat-store.js'
import {
  ensureDaemonReachable,
  hasInterruptedMarker,
  lastBlock,
  sendAndWait,
  setupChat,
  teardownChat,
  waitForStreamTextOutput,
} from './chat-helpers.js'

const SLOW_PROMPT = '请数到 50，每个数字之间用 100ms 停顿，慢慢回答'
const SHORTER_SLOW_PROMPT = '请数到 30，每个数字之间稍作停顿'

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

describe('chat-state-machine ⇄ daemon: stream lifecycle', () => {
  it('5) 中断流：最后一个 turn 标记 [已中断]，isStreaming=false（v4.1：interrupt 不推进 streamEpoch）', async () => {
    const epochBefore = getChatRefs().streamEpoch

    const sendPromise = useChatStore.getState().sendMessage(SLOW_PROMPT)

    await waitForStreamTextOutput()
    useChatStore.getState().interrupt()

    await Promise.race([sendPromise, new Promise((r) => setTimeout(r, 10_000))])

    const { turns, isStreaming } = useChatStore.getState()
    const refs = getChatRefs()

    expect(isStreaming).toBe(false)
    // v4.1：interrupt 不销毁 session，不推进 streamEpoch；epoch 保持不变。
    // （只有 reset/teardown/切 agent 才 bumpStreamEpoch）
    expect(refs.streamEpoch).toBe(epochBefore)
    expect(turns).toHaveLength(1)

    const blocks = turns[0].assistantResponse!.blocks
    expect(hasInterruptedMarker(blocks)).toBe(true)
    const last = lastBlock(blocks)
    expect(last && (last.type === 'text' || last.type === 'thinking')).toBeTruthy()
    if (last && (last.type === 'text' || last.type === 'thinking')) {
      expect(last.content).toContain('[已中断]')
    }
    expect(turns[0].assistantResponse!.status).toBe('complete')
  })

  it('6) reset 清空 turns / eventLog / sessionId / smState / pendingPermissions', async () => {
    await sendAndWait('一句话回答：reset 前最后一句')

    const refs = getChatRefs()
    refs.pendingPermissions.set('blk_fake', { callbackId: 'cb_fake', callbackType: 'CanUseTool' })

    expect(useChatStore.getState().turns.length).toBeGreaterThan(0)
    expect(refs.eventLog.length).toBeGreaterThan(0)
    expect(refs.smState.turns.length).toBeGreaterThan(0)
    const epochBefore = refs.streamEpoch

    useChatStore.getState().reset()

    const after = useChatStore.getState()
    expect(after.turns).toHaveLength(0)
    expect(after.isStreaming).toBe(false)
    expect(after.sessionId).toBe('')
    expect(after.statusText).toBeNull()
    expect(after.suggestedPrompt).toBeNull()
    expect(after.contextUsage).toBeNull()

    expect(refs.eventLog).toHaveLength(0)
    expect(refs.smState.turns).toHaveLength(0)
    expect(refs.smState.statusText).toBeNull()
    expect(refs.smState.suggestedPrompt).toBeNull()
    expect(refs.pendingPermissions.size).toBe(0)
    expect(refs.streamEpoch).toBeGreaterThan(epochBefore)
  })

  it('7) eventLog 追加日志包含真实 daemon 事件类型', async () => {
    await sendAndWait('一句话回答：测试日志收集')

    const log = getChatRefs().eventLog
    expect(log.length).toBeGreaterThan(0)

    for (const m of log) {
      expect(typeof (m as unknown as { type?: string }).type).toBe('string')
    }

    const types = new Set(log.map((m) => (m as unknown as { type: string }).type))
    expect(types.has('user')).toBe(true)
    expect(types.has('assistant')).toBe(true)
    expect(types.has('system') || types.has('result')).toBe(true)

    // user 数 ≥ turn 数（合成 user 也入 log，见 chat-dispatch.ts 来源口径注释）
    const userCount = log.filter((m) => (m as unknown as { type: string }).type === 'user').length
    expect(userCount).toBeGreaterThanOrEqual(useChatStore.getState().turns.length)
  })

  it('8) streamEpoch 在 reset 上单调递增（v4.1：interrupt 不推进 epoch）', async () => {
    const refs = getChatRefs()
    const e0 = refs.streamEpoch

    useChatStore.getState().reset()
    const e1 = refs.streamEpoch
    expect(e1).toBeGreaterThan(e0)

    // reset 不清 provider/initializedAgentId；setState 重新装填即可
    await setupChat()
    const send = useChatStore.getState().sendMessage(SHORTER_SLOW_PROMPT)
    await waitForStreamTextOutput(5_000)
    useChatStore.getState().interrupt()
    await Promise.race([send, new Promise((r) => setTimeout(r, 8_000))])
    const e2 = refs.streamEpoch
    // v4.1：interrupt 不再推进 streamEpoch（session 仍活，queryRef 保留）。
    // epoch 应保持 e1 不变。
    expect(e2).toBe(e1)
  })

  it('5-D) resumeStream：listActive 在 stream 期间报告 turn-running，interrupt 后转 idle 但仍存活（v4.2 session-scoped）', async () => {
    // 起一个慢流，让 daemon 端 session 进入 active 列表（turn-running）
    const sendPromise = useChatStore.getState().sendMessage(SHORTER_SLOW_PROMPT)
    await waitForStreamTextOutput(5_000)

    const sessionId = useChatStore.getState().sessionId
    expect(sessionId).toBeTruthy()

    const client = getClient()
    if (!client) throw new Error('client missing')
    const activeDuring = await client.listActive()
    expect(Array.isArray(activeDuring)).toBe(true)
    const duringEntry = activeDuring.find((s) => s.sessionId === sessionId)
    expect(duringEntry).toBeDefined()
    // stream 期间该 session 处于 turn-running
    expect(duringEntry!.status).toBe('turn-running')

    // interrupt + 等流收尾
    useChatStore.getState().interrupt()
    await Promise.race([sendPromise, new Promise((r) => setTimeout(r, 8_000))])

    // v4.2 关键语义变更：interrupt 不销毁 session，只是把 turn 终止回到 idle。
    // session 仍在 listActive（status=idle），直到 close/reset/IDLE_TIMEOUT 才消失。
    // （v4.1 旧 daemon 在 interrupt 后会从 listActive 移除；v4.2 不再如此）
    await new Promise((r) => setTimeout(r, 500))
    const activeAfter = await client.listActive()
    const afterEntry = activeAfter.find((s) => s.sessionId === sessionId)
    expect(afterEntry).toBeDefined()
    expect(afterEntry!.status).toBe('idle')

    // 主动 reset 才真正关闭 session（queryRef.close → query/close）
    useChatStore.getState().reset()
    await new Promise((r) => setTimeout(r, 500))
    const activeAfterReset = await client.listActive()
    expect(activeAfterReset.some((s) => s.sessionId === sessionId)).toBe(false)
  })
})
