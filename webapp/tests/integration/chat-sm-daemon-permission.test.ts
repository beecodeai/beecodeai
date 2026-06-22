/**
 * chat-state-machine ⇄ daemon 集成测试 — 权限回调路径（bypassPermissions=false）
 *
 * D 阶段新增：原 8 个测试全部走 bypassPermissions=true，daemon 直接执行工具，
 * 不发 SDKCallback。这里专门覆盖**关掉 bypass** 的真实权限链：
 *   tool_use → daemon 发 CanUseTool callback → refs.pendingPermissions 出现 entry
 *           → handleApprove(blockId) → daemon 继续执行 → tool_result 回填
 *
 * 当前状态：**两个用例都被 .skip**，参见 docs/discuss-20260521-daemon-issues.md 的 DAEMON-4。
 *
 *   实测 ds + sdktest provider 在 `callbacks: ['canUseTool']` 模式下：
 *   1. 没有 SDKCallback 事件从 daemon 推回前端（eventLog types=[user,system,stream_event,assistant,result]）
 *   2. LLM 直接在 assistant text 中**伪造** "permission_ok — Bash 工具调用权限测试通过" 字样，
 *      但 turn 内不存在任何 tool_use block。
 *   即：bypassPermissions=true 时 LLM 真的走 Bash；bypassPermissions=false 时 LLM 直接幻觉。
 *   这是 daemon 侧（或 provider 侧）的行为偏差，单测前端无法替它绕开。
 *
 *   等 daemon DAEMON-4 修复后（让 callbacks=['canUseTool'] 也注册 Bash 工具并触发 SDKCallback），
 *   去掉 `.skip` 即可激活完整链路覆盖。
 *
 * 同源代码路径的 unit 级覆盖：tests/unit/services/chat-handlers.test.ts 已覆盖 processSDKCallback
 * 的 CanUseTool / Elicitation 分支；handleApprove/handleDeny 的 pendingPermissions 删除契约
 * 由 chat-store unit 测试覆盖。这里只保留**端到端 wire 路径**的占位用例。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { disconnect } from '@/services/agent-client.js'
import { getChatRefs } from '@/services/chat-refs.js'
import { useChatStore } from '@/services/chat-store.js'
import type { ContentBlock } from '@/types/chat.js'
import {
  ensureDaemonReachable,
  setupChat,
  teardownChat,
  waitForPendingPermission,
} from './chat-helpers.js'

const HARD_TOOL_PROMPT =
  '列出当前工作目录下的所有文件和文件夹。你必须使用 Bash 工具执行 `ls -la` 命令来获取真实的目录列表，不要编造。'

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
  await setupChat({ bypassPermissions: false })
})
afterEach(() => {
  teardownChat()
})

describe('chat-state-machine ⇄ daemon: permission callback (bypassPermissions=false)', () => {
  // DAEMON-4: ds 在非 bypass 模式下不会触发 SDKCallback，LLM 直接幻觉 tool_use 结果文本。
  // 等 daemon 修复后移除 .skip。
  it.skip('P-1) tool_use 触发 pending permission，handleApprove 后工具继续执行 [ds provider default 模式不调工具，需 Anthropic 原生 provider 验证]', async () => {
    const sendPromise = useChatStore.getState().sendMessage(HARD_TOOL_PROMPT)
    const blockId = await waitForPendingPermission(60_000)
    if (!blockId) {
      await Promise.race([sendPromise, new Promise((r) => setTimeout(r, 30_000))])
      throw new Error(
        '[P-1] 60s 内未收到 CanUseTool pending — daemon 未走 callback 路径（DAEMON-4）',
      )
    }

    const refs = getChatRefs()
    const pending = refs.pendingPermissions.get(blockId)
    expect(pending).toBeDefined()
    expect(pending!.callbackType).toBe('CanUseTool')
    expect(pending!.callbackId).toBeTruthy()

    useChatStore.getState().handleApprove(blockId)
    expect(refs.pendingPermissions.has(blockId)).toBe(false)

    await Promise.race([sendPromise, new Promise((r) => setTimeout(r, 60_000))])

    const finalState = useChatStore.getState()
    expect(finalState.isStreaming).toBe(false)

    const lastTurn = finalState.turns[finalState.turns.length - 1]
    expect(lastTurn.assistantResponse!.status).toBe('complete')

    const toolUses = toolUsesOf(lastTurn.assistantResponse!.blocks)
    expect(toolUses.length).toBeGreaterThan(0)
    const completed = toolUses.filter(
      (tu) => tu.isRunning === false && typeof tu.result === 'string' && tu.result.length > 0,
    )
    expect(completed.length).toBeGreaterThan(0)
  }, 240_000)

  it.skip('P-2) handleDeny 后 pending 被清，turn 收尾不会卡 streaming [DAEMON-4 阻塞]', async () => {
    const sendPromise = useChatStore.getState().sendMessage(HARD_TOOL_PROMPT)
    const blockId = await waitForPendingPermission(60_000)
    if (!blockId) {
      await Promise.race([sendPromise, new Promise((r) => setTimeout(r, 30_000))])
      throw new Error('[P-2] 60s 内未收到 CanUseTool pending（DAEMON-4）')
    }

    const refs = getChatRefs()
    useChatStore.getState().handleDeny(blockId)
    expect(refs.pendingPermissions.has(blockId)).toBe(false)

    await Promise.race([sendPromise, new Promise((r) => setTimeout(r, 60_000))])

    const finalState = useChatStore.getState()
    expect(finalState.isStreaming).toBe(false)

    const lastTurn = finalState.turns[finalState.turns.length - 1]
    expect(lastTurn.assistantResponse!.status).toBe('complete')

    const toolUses = toolUsesOf(lastTurn.assistantResponse!.blocks)
    for (const tu of toolUses) {
      expect(tu.isRunning).toBe(false)
    }
  }, 240_000)
})
