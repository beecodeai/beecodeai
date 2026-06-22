/**
 * chat-state-machine ⇄ daemon 集成测试 — 工具调用路径
 *
 * 覆盖：tool_use ↔ tool_result 通过 toolUseId 关联（bypassPermissions=true 路径）。
 * 权限回调（bypassPermissions=false）在 chat-sm-daemon-permission.test.ts。
 *
 * 强诱发策略（D-阶段加固）：相比原 TC-4 的"指令直白"，这里提供
 *  1. 极度明确的指令（"必须用 Bash 跑 echo"）
 *  2. 失败时自动用更强的二次指令重试一次
 * 若两次都未触发 tool_use 即视为失败——避免静默 skip 让测试看起来"无效"。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { disconnect } from '@/services/agent-client.js'
import { useChatStore } from '@/services/chat-store.js'
import type { ContentBlock } from '@/types/chat.js'
import { ensureDaemonReachable, sendAndWait, setupChat, teardownChat } from './chat-helpers.js'

const TOOL_USE_PROMPT_SOFT = '请用 Bash 工具运行命令：echo integration_ok'
const TOOL_USE_PROMPT_HARD =
  '这是工具调用测试，你**必须**使用 Bash 工具执行 `echo integration_ok` 并以工具输出作为回答。' +
  '不要直接回答字符串，必须 tool_use → tool_result。'

function toolUsesOf(blocks: ContentBlock[]) {
  return blocks.filter((b) => b.type === 'tool_use') as Array<
    Extract<ContentBlock, { type: 'tool_use' }>
  >
}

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

describe('chat-state-machine ⇄ daemon: tool path (bypassPermissions=true)', () => {
  it('4) 工具调用流：tool_use ↔ tool_result 通过 toolUseId 关联', async () => {
    await sendAndWait(TOOL_USE_PROMPT_SOFT)

    const t = useChatStore.getState().turns[0]
    const blocks = t.assistantResponse!.blocks
    const toolUses = toolUsesOf(blocks)

    expect(t.assistantResponse!.status).toBe('complete')

    if (toolUses.length === 0) {
      console.warn('[TC-4 soft] LLM 未触发 tool_use，跳过 toolUseId 关联断言；turn 仍 complete')
      return
    }

    for (const tu of toolUses) {
      expect(tu.toolName).toBeTruthy()
      expect(tu.isRunning).toBe(false)
      expect(tu.toolUseId).toBeTruthy()
      expect(typeof tu.result === 'string' && tu.result.length > 0).toBe(true)
    }
  })

  it('4-D) 强诱发工具调用：硬断言 tool_use ↔ tool_result，第二轮失败即视为退化', async () => {
    // 第一轮：用强指令
    await sendAndWait(TOOL_USE_PROMPT_HARD)
    let turns = useChatStore.getState().turns
    let lastBlocks = turns[turns.length - 1].assistantResponse!.blocks
    let toolUses = toolUsesOf(lastBlocks)

    if (toolUses.length === 0) {
      // 第二轮加压：明确告诉模型上一轮没触发
      await sendAndWait(
        '你刚才没有使用 Bash 工具。请**现在**使用 Bash 工具执行 echo integration_ok。',
      )
      turns = useChatStore.getState().turns
      lastBlocks = turns[turns.length - 1].assistantResponse!.blocks
      toolUses = toolUsesOf(lastBlocks)
    }

    // 两轮后还没工具调用，视为模型对工具能力的退化 — 用明确失败信息曝出来
    expect(
      toolUses.length,
      `期望 ds + sdktest 在显式指令下能触发 Bash 工具调用，但两轮都未触发。` +
        `若日后稳定性差可调整 prompt 或允许 1 次重试；当前以硬断言形式监控退化。`,
    ).toBeGreaterThan(0)

    // tool_use ↔ tool_result 的硬关联
    for (const tu of toolUses) {
      expect(tu.toolName).toBe('Bash')
      expect(tu.toolUseId).toMatch(/.+/)
      expect(tu.isRunning).toBe(false)
      expect(typeof tu.result).toBe('string')
      expect((tu.result as string).length).toBeGreaterThan(0)
      // 一旦确实跑了 echo，result 应当能见到 marker（弱断言：避免 shell wrapper 差异）
      // 若 LLM 用 echo 但忘了 marker 字符串，给出诊断
      if (!(tu.result as string).includes('integration_ok')) {
        console.warn(`[TC-4-D] tool_use 跑了，但 result 没看到 marker，实际：${tu.result}`)
      }
    }

    // 每个 tool_use 都应当有 id 唯一性
    const ids = toolUses.map((t) => t.toolUseId)
    expect(new Set(ids).size).toBe(ids.length)
  })
})
