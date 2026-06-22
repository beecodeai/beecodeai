/**
 * Subagent message injector — 将 subagent 消息注入到主会话历史中
 *
 * 问题：SDK 的 getSessionMessages() 不返回 subagent 的内部消息
 * （thinking/text/tool_use/tool_result），这些消息只存在于 subagent/getMessages 中。
 *
 * 方案：调用 listSubagents + getSubagentMessages 获取 subagent 数据，
 * 设置正确的 parent_tool_use_id，按时间戳排序注入主会话消息流。
 *
 * 不合成 task_started / task_notification 系统消息。
 * 前端从 tool_use(Agent) 的 input 参数推断 SubagentBlock。
 *
 * 设计原则：
 * - 失败不阻塞：listSubagents 或 getSubagentMessages 失败时返回原始消息
 * - 不修改原始消息：注入的消息是新对象（通过展开运算符创建）
 * - 统一格式：注入后的 subagent 消息带 parent_tool_use_id，与实时流格式一致
 */

import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk'
import { getSubagentMessages, listSubagents } from '@anthropic-ai/claude-agent-sdk'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface InjectOptions {
  /** Project directory to find the session in */
  dir?: string
}

/** Agent tool_use 块的元数据 */
interface AgentToolUseInfo {
  toolUseId: string
  description: string
  prompt: string
  subagentType: string
  /** 该 tool_use 块所在消息在原始数组中的 index */
  messageIndex: number
  /** 消息的时间戳 */
  timestamp: string
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * 从 SessionMessage 中提取 message.content 数组（如果存在）
 */
function getMessageContent(msg: SessionMessage): unknown[] | null {
  const inner = msg.message as Record<string, unknown> | null
  if (!inner || typeof inner !== 'object') return null
  const content = inner.content
  if (!Array.isArray(content)) return null
  return content
}

/**
 * 扫描主会话消息，提取所有 tool_use(Agent) 块的元数据
 */
function scanAgentToolUseBlocks(messages: SessionMessage[]): AgentToolUseInfo[] {
  const results: AgentToolUseInfo[] = []

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg.type !== 'assistant') continue

    const content = getMessageContent(msg)
    if (!content) continue

    for (const block of content) {
      if (
        typeof block === 'object' &&
        block !== null &&
        (block as Record<string, unknown>).type === 'tool_use' &&
        (block as Record<string, unknown>).name === 'Agent'
      ) {
        const input = (block as Record<string, unknown>).input as
          | Record<string, unknown>
          | undefined
        results.push({
          toolUseId: (block as Record<string, unknown>).id as string,
          description: (input?.description as string) ?? '',
          prompt: (input?.prompt as string) ?? '',
          subagentType: (input?.subagent_type as string) ?? '',
          messageIndex: i,
          timestamp: ((msg as Record<string, unknown>).timestamp as string) ?? '',
        })
      }
    }
  }

  return results
}

/**
 * 给 subagent 消息设置 parent_tool_use_id
 *
 * SDK 的 SessionMessage 类型声明 parent_tool_use_id 为 null，
 * 但运行时我们将其覆盖为 string。使用展开运算符创建新对象（不修改原始消息）。
 */
function setParentToolUseId(msgs: SessionMessage[], parentToolUseId: string): unknown[] {
  return msgs.map((msg) => ({
    ...msg,
    parent_tool_use_id: parentToolUseId,
  }))
}

// ---------------------------------------------------------------------------
// Main function
// ---------------------------------------------------------------------------

/**
 * 将 subagent 消息注入到主会话消息流中
 *
 * 1. 扫描 assistant 消息中的 tool_use(Agent) 块
 * 2. 调 listSubagents 获取 agentId 列表
 * 3. 并行获取所有 subagent 消息
 * 4. 按最早时间戳排序 agentId，与 tool_use(Agent) 出现顺序关联
 * 5. 设置 parent_tool_use_id
 * 6. 注入主会话流（插入到对应 tool_use(Agent) 消息之后）
 *
 * 不合成 task_started / task_notification，前端从 tool_use(Agent) 推断。
 *
 * 返回类型为 unknown[] 而非 SessionMessage[]：
 * - 注入的 subagent 消息有 parent_tool_use_id: string（SDK 类型为 null）
 * - SessionMessagesEnvelopeSchema 使用 z.array(z.unknown()) 透传
 */
export async function injectSubagentMessages(
  sessionId: string,
  messages: SessionMessage[],
  options?: InjectOptions,
): Promise<unknown[]> {
  // Step 1: 扫描 tool_use(Agent) 块
  const agentBlocks = scanAgentToolUseBlocks(messages)
  if (agentBlocks.length === 0) {
    return messages
  }

  // Step 2: 获取 subagent ID 列表
  let agentIds: string[]
  try {
    agentIds = await listSubagents(sessionId, { dir: options?.dir })
  } catch {
    // listSubagents 失败时返回原始消息
    return messages
  }

  // 如果没有找到任何 subagent，直接返回原始消息
  if (!agentIds || agentIds.length === 0) {
    return messages
  }

  // Step 3: 并行获取所有 subagent 消息，然后基于时间戳关联
  const fetchResults = await Promise.allSettled(
    agentIds.map((agentId) => getSubagentMessages(sessionId, agentId, { dir: options?.dir })),
  )

  // 解析获取结果，提取 agentId → { messages, earliestTimestamp }
  const subagentData = new Map<string, { messages: SessionMessage[]; earliestTimestamp: string }>()
  for (let i = 0; i < agentIds.length; i++) {
    const result = fetchResults[i]
    if (result.status === 'fulfilled' && result.value.length > 0) {
      const msgs = result.value
      // 找最早的时间戳（用于关联）
      let earliest = ''
      for (const m of msgs) {
        const ts = (m as Record<string, unknown>).timestamp
        if (typeof ts === 'string' && (!earliest || ts < earliest)) {
          earliest = ts
        }
      }
      subagentData.set(agentIds[i], { messages: msgs, earliestTimestamp: earliest })
    }
  }

  // Step 4: 按 earliestTimestamp 排序 agentIds（时间早的排在前面）
  // 这与 tool_use(Agent) 的出现顺序对齐（先调用的先完成开始产生消息）
  const sortedAgentIds = [...subagentData.keys()].sort((a, b) => {
    const ta = subagentData.get(a)?.earliestTimestamp ?? ''
    const tb = subagentData.get(b)?.earliestTimestamp ?? ''
    return ta < tb ? -1 : ta > tb ? 1 : 0
  })

  // Step 5: 构建注入计划：按 tool_use(Agent) 出现顺序关联排序后的 agentIds
  const injectionMap = new Map<number, unknown[]>()
  for (let i = 0; i < agentBlocks.length; i++) {
    if (i >= sortedAgentIds.length) break

    const agentInfo = agentBlocks[i]
    const agentId = sortedAgentIds[i]
    const data = subagentData.get(agentId)
    if (!data) continue

    // 设置 parent_tool_use_id
    const subMessages = setParentToolUseId(data.messages, agentInfo.toolUseId)
    injectionMap.set(agentInfo.messageIndex, subMessages)
  }

  // Step 6: 构建最终数组：对每个原始消息，添加它 + 对应的注入消息
  const result: unknown[] = []
  for (let i = 0; i < messages.length; i++) {
    result.push(messages[i])
    const injected = injectionMap.get(i)
    if (injected) {
      result.push(...injected)
    }
  }

  return result
}
