/**
 * chat-state-machine ⇄ daemon 集成测试 — 基础数据建模
 *
 * 覆盖：单轮文本会话、block 顺序不变量、两轮连续对话。
 * 不涉及工具/中断/历史回放（在同目录其它文件）。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { disconnect } from '@/services/agent-client.js'
import { useChatStore } from '@/services/chat-store.js'
import type { ContentBlock } from '@/types/chat.js'
import { ensureDaemonReachable, sendAndWait, setupChat, teardownChat } from './chat-helpers.js'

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

describe('chat-state-machine ⇄ daemon: basic conversation modeling', () => {
  it('1) 单轮文本会话：turns/userInput/assistantResponse/blocks 结构与字段', async () => {
    await sendAndWait('一句话回答：你好')

    const { turns, isStreaming, sessionId } = useChatStore.getState()

    expect(isStreaming).toBe(false)
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(turns).toHaveLength(1)

    const t = turns[0]
    expect(t.id).toBeTruthy()
    expect(typeof t.createdAt).toBe('number')

    expect(t.userInput).toBeDefined()
    expect(t.userInput!.text).toBe('一句话回答：你好')
    expect(t.userInput!.id).toBeTruthy()
    expect(typeof t.userInput!.timestamp).toBe('number')

    expect(t.assistantResponse).toBeDefined()
    const ar = t.assistantResponse!
    expect(ar.status).toBe('complete')
    expect(typeof ar.startedAt).toBe('number')
    expect(typeof ar.completedAt).toBe('number')
    expect(ar.completedAt!).toBeGreaterThanOrEqual(ar.startedAt)
    expect(ar.blocks.length).toBeGreaterThan(0)

    const ids = ar.blocks.map((b) => b.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toBeTruthy()

    const textBlocks = ar.blocks.filter((b) => b.type === 'text') as Array<
      Extract<ContentBlock, { type: 'text' }>
    >
    expect(textBlocks.length).toBeGreaterThan(0)
    expect(textBlocks.some((b) => b.content.trim().length > 0)).toBe(true)
  })

  it('2) block 顺序不变量：thinking 必须出现在 text 之前', async () => {
    await sendAndWait('请先思考再回答：1+1=?')
    const t = useChatStore.getState().turns[0]
    const blocks = t.assistantResponse!.blocks
    const firstTextIdx = blocks.findIndex((b) => b.type === 'text')
    const firstThinkIdx = blocks.findIndex((b) => b.type === 'thinking')
    if (firstThinkIdx >= 0 && firstTextIdx >= 0) {
      expect(firstThinkIdx).toBeLessThan(firstTextIdx)
    }
    expect(firstTextIdx).toBeGreaterThanOrEqual(0)
  })

  it('3) 两轮连续对话：独立 turn / 独立 assistantResponse / 共享 sessionId', async () => {
    await sendAndWait('一句话回答：苹果是水果吗？')
    const sid1 = useChatStore.getState().sessionId
    expect(sid1).toBeTruthy()

    await sendAndWait('一句话回答：那香蕉呢？')
    const { turns, sessionId: sid2 } = useChatStore.getState()

    expect(sid2).toBe(sid1)
    expect(turns).toHaveLength(2)

    expect(turns[0]).not.toBe(turns[1])
    expect(turns[0].id).not.toBe(turns[1].id)
    expect(turns[0].userInput!.id).not.toBe(turns[1].userInput!.id)
    expect(turns[0].assistantResponse).not.toBe(turns[1].assistantResponse)
    expect(turns[0].assistantResponse!.id).not.toBe(turns[1].assistantResponse!.id)

    expect(turns[0].userInput!.text).toContain('苹果')
    expect(turns[1].userInput!.text).toContain('香蕉')
    expect(turns[0].assistantResponse!.status).toBe('complete')
    expect(turns[1].assistantResponse!.status).toBe('complete')
  })
})
