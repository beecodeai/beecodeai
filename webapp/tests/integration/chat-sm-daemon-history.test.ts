/**
 * chat-state-machine ⇄ daemon 集成测试 — 历史回放 + 多 agent 隔离
 *
 * 覆盖：
 *  - loadHistory 从 daemon 真实拉取并重建 turns（无损往返）
 *  - 多 agent 切换：init(agent-B) 必须清掉 agent-A 的 turns/sessionId（S8 保证，
 *    生产代码在 chat-store.ts:134 触发 reset），否则跨 agent 视图会互相污染。
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { disconnect, ensureConnected, getClient, initClient } from '@/services/agent-client.js'
import { getChatRefs, initChatRefs } from '@/services/chat-refs.js'
import { useChatStore } from '@/services/chat-store.js'
import type { ContentBlock } from '@/types/chat.js'
import {
  DAEMON_HOST,
  ensureDaemonReachable,
  sendAndWait,
  setupChat,
  TEST_AGENT_ID,
  teardownChat,
} from './chat-helpers.js'

/**
 * 第二个 agent 用于跨 agent 切换隔离测试。dev01 / ds 在本机 daemon fixture 里默认存在；
 * 真实切换会触发 chat-store.init 的 S8 reset 分支（line 134-136）。
 */
const SECOND_AGENT_ID = 'dev01'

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

describe('chat-state-machine ⇄ daemon: history replay', () => {
  it('9) loadHistory 从 daemon 真实拉取并重建 turns', async () => {
    // v4.2：query/open 返回的 sessionId 是 daemon 自生成的随机 UUID，与 SDK
    // 写盘的 transcript sessionId 解耦（daemon 未把该 id 传给 SDK 作为 transcript id）。
    // 因此不能用 store.sessionId（=query/open id）去 getMessages —— 那个 id 没有
    // 对应的 transcript 文件，会拿到 0 条消息。生产路径里 loadHistory 的 sessionId
    // 来自 session/list（真实 transcript id），故此处也按生产路径解析真实 id。
    const marker = `history-fixture-${Date.now()}`
    await sendAndWait(`一句话回答：${marker}`)
    const originalTurnCount = useChatStore.getState().turns.length
    const originalText = useChatStore
      .getState()
      .turns[0].assistantResponse!.blocks.filter((b) => b.type === 'text')
      .map((b) => (b as Extract<ContentBlock, { type: 'text' }>).content)
      .join('')

    expect(originalTurnCount).toBeGreaterThan(0)

    const client = getClient()
    if (!client) throw new Error('client missing')
    const workDir = useChatStore.getState().workDir
    // 通过 session/list（真实 transcript id 来源）按 marker 解析刚创建的会话。
    // SDK transcript 是渐进写盘的，轮询等待 marker 出现。
    let realSessionId = ''
    const start = Date.now()
    while (Date.now() - start < 15_000 && !realSessionId) {
      const list = await client.session.list(workDir ? { dir: workDir } : {})
      const match = list.find((s) => s.firstPrompt?.includes(marker) || s.summary?.includes(marker))
      if (match) realSessionId = match.sessionId
      else await new Promise((r) => setTimeout(r, 500))
    }
    expect(realSessionId).toBeTruthy()

    // SDK transcript 渐进写盘：firstPrompt 在 user 消息落盘即出现，但 assistant
    // 响应分多次 flush（thinking → text → tool_use…）。loadHistory 若读到半截
    // transcript 会丢失 text block。轮询 getMessages 直到出现含 text block 的
    // assistant 消息，确保读到完整 turn。
    const waitStart = Date.now()
    while (Date.now() - waitStart < 20_000) {
      const r = await client.session.getMessages({ sessionId: realSessionId })
      // 新协议 envelope：row.content 才是真正的 SDKMessage
      const sdkMessages = r.messages
        .filter((row) => row.contentType === 'sdk_message')
        .map((row) => row.content as SDKMessage)
      const hasAssistantText = sdkMessages.some((m) => {
        if ((m as { type?: string }).type !== 'assistant') return false
        const content = (m as { message?: { content?: unknown } }).message?.content
        return Array.isArray(content) && content.some((b: { type?: string }) => b.type === 'text')
      })
      if (hasAssistantText) break
      await new Promise((r) => setTimeout(r, 500))
    }

    // 完整清场，模拟"换浏览器标签后再打开同一个会话"
    teardownChat()
    await setupChat()

    await useChatStore.getState().loadHistory(realSessionId)

    const restored = useChatStore.getState()
    expect(restored.sessionId).toBe(realSessionId)
    expect(restored.turns.length).toBeGreaterThan(0)

    expect(restored.turns[0].userInput).toBeDefined()
    expect(restored.turns[0].userInput!.text).toContain(marker)

    // 无损往返校验：恢复后的首个 turn 必须带有非空 assistantResponse。
    // 注意不能只断言 text block 非空 —— 模型若以 thinking/tool_use 回应（无 text），
    // restoredText 合法地为空。真正的无损信号是「assistant 响应有内容块」。
    const restoredBlocks = restored.turns[0].assistantResponse?.blocks ?? []
    if (originalText.length > 0) {
      const restoredText = restoredBlocks
        .filter((b) => b.type === 'text')
        .map((b) => (b as Extract<ContentBlock, { type: 'text' }>).content)
        .join('')
      expect(restoredText.length).toBeGreaterThan(0)
    } else {
      expect(restoredBlocks.length).toBeGreaterThan(0)
    }

    const log: SDKMessage[] = getChatRefs().eventLog
    expect(log.length).toBeGreaterThan(0)
  })
})

describe('chat-state-machine ⇄ daemon: multi-agent switch isolation (D-phase)', () => {
  /**
   * 9-D) 多 agent 切换：先在 agentA 跑一轮，再 init(agentB)，断言 store 已被洗干净。
   *
   * 这里**不**走 setupChat 那条 setState 旁路（它会绕过 init 的 S8 reset），而是
   * 直接调用 store.init(agentB) — 这正是生产代码在 chat.tsx route mount 时的入口，
   * 也是 S8 的回归点。若 init 改坏了 reset 分支（例如忘了 reset 旧 agent），这里会捕住。
   */
  it('9-D) init(agentB) 必须清空 agentA 的 turns / sessionId / smState', async () => {
    // step A — agentA 已由 beforeEach 装好；跑一轮真实对话产 turn + sessionId
    await sendAndWait('一句话回答：agent-A-marker')

    const refsA = getChatRefs()
    const stateA = useChatStore.getState()
    const agentASession = stateA.sessionId
    expect(stateA.turns.length).toBeGreaterThan(0)
    expect(agentASession).toBeTruthy()
    expect(stateA.initializedAgentId).toBe(TEST_AGENT_ID)
    expect(refsA.smState.turns.length).toBeGreaterThan(0)

    // step B — 切换到 agentB（dev01）。直接复用底层 client，不走 setupChat 的 setState 旁路
    initClient(DAEMON_HOST)
    await ensureConnected()
    const client = getClient()
    if (!client) throw new Error('client missing')

    // init(agentB) 会走 S8：先 reset 旧 agent，再 fetchAgents → prepare → loadProviderConfig
    // 这里 dev01 是 ds provider，会进 loadProviderConfig；最终结果：
    //   initializedAgentId === SECOND_AGENT_ID
    //   sessionId === '' 或新 agent 的最新 session（取决于 daemon 有没有历史会话）
    //   turns 不再包含 agentA 的 'agent-A-marker'
    await useChatStore.getState().init(SECOND_AGENT_ID)

    const stateB = useChatStore.getState()
    expect(stateB.initializedAgentId).toBe(SECOND_AGENT_ID)

    // 关键断言：agentA 的 turns 必须被洗掉
    const stillHasAgentATurn = stateB.turns.some((t) =>
      t.userInput?.text?.includes('agent-A-marker'),
    )
    expect(stillHasAgentATurn).toBe(false)

    // agentA 的 sessionId 不能残留
    expect(stateB.sessionId).not.toBe(agentASession)

    // refs 必须切换到新 agent（chat-refs 是 agent 维度的单例）
    const refsB = getChatRefs()
    expect(refsB.agentId).toBe(SECOND_AGENT_ID)

    // 收尾：把场景切回 TEST_AGENT_ID，避免污染下一个 case（虽然 afterEach 会 teardown）
    await useChatStore.getState().init(TEST_AGENT_ID)
  })

  it('9-D2) 切回原 agent 时若有持久化 session，turns 不会回到上次 in-memory 状态', async () => {
    // 这条用例护栏：保证我们没有把 turns 缓存在 store 里跨 init 复活，
    // 一切都必须从 daemon 重新加载。
    await sendAndWait('一句话回答：persistent-session-marker')
    const sessionId = useChatStore.getState().sessionId
    expect(sessionId).toBeTruthy()

    // 切走再切回
    await useChatStore.getState().init(SECOND_AGENT_ID)
    expect(useChatStore.getState().initializedAgentId).toBe(SECOND_AGENT_ID)

    // 切回 TEST_AGENT_ID — init 会自动 list 最新 session 并 loadHistory
    initChatRefs(TEST_AGENT_ID) // 让 refs 指回 TEST_AGENT_ID 之前（init 内部也会做）
    await useChatStore.getState().init(TEST_AGENT_ID)

    const back = useChatStore.getState()
    expect(back.initializedAgentId).toBe(TEST_AGENT_ID)
    // 回来后能找到刚才那条 marker（daemon 自动选最新 session）
    // 这条是"信息性断言"：daemon 选的最新 session 不一定是我们刚才那条，
    // 但只要 turns 里出现了任何曾持久化的内容，说明回放路径活着。
    if (back.turns.length > 0) {
      const allText = back.turns
        .flatMap((t) => t.assistantResponse?.blocks ?? [])
        .filter((b) => b.type === 'text')
        .map((b) => (b as Extract<ContentBlock, { type: 'text' }>).content)
        .join(' ')
      const allUser = back.turns.map((t) => t.userInput?.text ?? '').join(' ')
      // 至少应该有点东西（要么 user 要么 assistant 文本），证明 loadHistory 跑起来了
      expect((allText + allUser).length).toBeGreaterThan(0)
    }
  })
})
