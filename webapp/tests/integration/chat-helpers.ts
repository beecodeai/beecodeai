/**
 * 集成测试公共 helper
 *
 * 所有 chat-state-machine ⇄ daemon 测试文件共享同一套 setup/teardown：
 * chat-refs 是模块级单例（fileParallelism=false + singleFork=true 保证串行），
 * 把建立/拆卸路径集中在这里，便于改 helper 时一处生效、避免散落各处。
 */

import { ensureConnected, getClient, initClient } from '@/services/agent-client.js'
import { useAgentStore } from '@/services/agent-store.js'
import { getChatRefs, initChatRefs } from '@/services/chat-refs.js'
import { useChatStore } from '@/services/chat-store.js'
import type { ContentBlock } from '@/types/chat.js'

export const DAEMON_HOST = process.env.BEECODEAI_DAEMON_HOST ?? 'http://localhost:9628'
export const TEST_AGENT_ID = 'sdktest'
export const TEST_PROVIDER_ID = 'ds'

/**
 * 建立 chat 上下文，但**绕过** init() 的自动历史加载：
 *   init() 在无 sessionId 时会主动 list 最新会话并 loadHistory + resumeStream，
 *   这会污染干净的 turns 起点。集成测试明确分离"新会话"与"历史回放"两条路径。
 *
 * 默认 bypassPermissions=true：daemon 直接执行工具，不发 SDKCallback；
 * 测试权限回调路径时传 false。
 */
export async function setupChat(opts: { bypassPermissions?: boolean } = {}): Promise<void> {
  const bypass = opts.bypassPermissions ?? true
  initClient(DAEMON_HOST)
  await ensureConnected()
  await useAgentStore.getState().fetchAgents()
  const client = getClient()
  if (!client) throw new Error('SDK client 未初始化')
  const prepared = await client.agent.prepare({ id: TEST_AGENT_ID })
  const refs = initChatRefs(TEST_AGENT_ID)
  refs.workDir = prepared.work_dir

  const config = await client.getProvidersConfig()
  if (!config.providers[TEST_PROVIDER_ID]) {
    throw new Error(`Provider "${TEST_PROVIDER_ID}" 未在 daemon 中注册`)
  }
  useChatStore.setState({
    initializedAgentId: TEST_AGENT_ID,
    workDir: prepared.work_dir,
    providersConfig: config,
    selectedProvider: TEST_PROVIDER_ID,
    bypassPermissions: bypass,
    turns: [],
    isStreaming: false,
    sessionId: '',
    statusText: null,
    suggestedPrompt: null,
    contextUsage: null,
  })
}

/**
 * 清理 chat 单例 + store。直接复用 store.teardown()（统一拆卸入口）：
 * 它已涵盖 reset + 清 initializedAgentId/provider 配置 + disposeChatRefs。
 * 测试 helper 与生产 unmount 走同一条路径，可以同时验证 teardown 的契约。
 */
export function teardownChat(): void {
  const store = useChatStore.getState()
  if (store.isStreaming) store.interrupt()
  store.teardown()
}

/**
 * 发消息 + 等流结束（fire-and-forget 语义）。
 *
 * `sendMessage` 是 fire-and-forget：`await sendMessage()` 仅等 `sendPrompt`
 * 返回（本轮 turn 已接受），**不**等本轮 turn 终态到达。turn 完成的副作用
 * （isStreaming=false、assistantResponse.status=complete）由 session-scoped
 * `consumeStream` 在收到 turn 终态信号时执行。
 *
 * v4.2 turn 边界信号源：SDKMessage 中 `data.type==='result'`（v4.1 是 End 帧），
 * 但 store 状态语义不变，helper 不用改。
 *
 * 因此集成测试不能仅 await sendMessage，必须轮询等待 consumeStream 处理完
 * result 帧。轮询条件：isStreaming===false 且最后一个 turn 的
 * assistantResponse.status 为 'complete' 或 'interrupted'。
 */
export async function sendAndWait(prompt: string, timeoutMs = 120_000): Promise<void> {
  const existing = useChatStore.getState().sessionId
  await useChatStore.getState().sendMessage(prompt, existing || undefined)
  // sendMessage 仅触发本轮 turn；等待 consumeStream 收到 result 帧（v4.2 turn 边界）。
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const s = useChatStore.getState()
    if (!s.isStreaming) {
      const last = s.turns[s.turns.length - 1]
      if (
        last?.assistantResponse?.status === 'complete' ||
        last?.assistantResponse?.status === 'interrupted'
      ) {
        return
      }
    }
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`sendAndWait timeout after ${timeoutMs}ms`)
}

/** 总文本长度（合并所有 text/thinking block 内容） */
export function textLen(blocks: ContentBlock[]): number {
  let n = 0
  for (const b of blocks) {
    if (b.type === 'text' || b.type === 'thinking') n += b.content.length
  }
  return n
}

export function lastBlock(blocks: ContentBlock[]): ContentBlock | undefined {
  return blocks[blocks.length - 1]
}

export function hasInterruptedMarker(blocks: ContentBlock[]): boolean {
  return blocks.some(
    (b) => (b.type === 'text' || b.type === 'thinking') && b.content.includes('[已中断]'),
  )
}

/** daemon 探活：把 health 检查集中在一处，每个测试文件 beforeAll 调用 */
export async function ensureDaemonReachable(): Promise<void> {
  try {
    const r = await fetch(`http://${DAEMON_HOST}/api/agent/list`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    })
    if (!r.ok) throw new Error(`daemon 响应 HTTP ${r.status}`)
  } catch (e) {
    throw new Error(`daemon 不可达 (${DAEMON_HOST}): ${(e as Error).message}`)
  }
}

/** 轮询直到流真正开始产文本（避免在 init 阶段就中断/拍照） */
export async function waitForStreamTextOutput(timeoutMs = 15_000): Promise<boolean> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const s = useChatStore.getState()
    if (s.isStreaming && s.turns.length > 0) {
      const blocks = s.turns[0].assistantResponse?.blocks ?? []
      if (textLen(blocks) > 0) return true
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

/** 轮询直到 pendingPermissions 出现 */
export async function waitForPendingPermission(timeoutMs = 60_000): Promise<string | null> {
  const start = Date.now()
  const refs = getChatRefs()
  while (Date.now() - start < timeoutMs) {
    if (refs.pendingPermissions.size > 0) {
      return refs.pendingPermissions.keys().next().value ?? null
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return null
}

/**
 * 轮询直到 store.contextUsage 非空。
 *
 * v4.2 下 turn 结束副作用（handleTurnEnd）里的 getContextUsage 是 best-effort
 * 异步刷新：`sendAndWait` 在 isStreaming=false（同步设置）即返回，此时
 * getContextUsage 的 .then 可能尚未 resolve，contextUsage 仍为 null。
 * 需要 contextUsage 的断言必须在 sendAndWait 之后再轮询等待它落地。
 */
export async function waitForContextUsage(
  timeoutMs = 15_000,
): Promise<{ used: number; total: number } | null> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const usage = useChatStore.getState().contextUsage as { used: number; total: number } | null
    if (usage) return usage
    await new Promise((r) => setTimeout(r, 50))
  }
  return null
}

/**
 * 轮询 daemon listActive 直到指定 session 回到 'idle'（或从列表消失）。
 *
 * v4.2 interrupt 语义：turn 终止后 session 回到 idle 但仍存活。interrupt 与
 * 下一轮 sendPrompt 之间必须确认 daemon 端 turn 已真正收尾回到 idle，否则新
 * prompt 会与正在收尾的 interrupt turn 竞争，导致新 turn 不产出（无 result 帧）。
 */
export async function waitForSessionIdle(sessionId: string, timeoutMs = 15_000): Promise<boolean> {
  const client = getClient()
  if (!client) return false
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    try {
      const list = await client.listActive()
      const entry = list.find(
        (s: { sessionId: string; status: string }) => s.sessionId === sessionId,
      )
      if (!entry || entry.status === 'idle') return true
    } catch {
      /* best-effort */
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}
