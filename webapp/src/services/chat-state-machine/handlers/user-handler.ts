/**
 * user 消息处理器
 *
 * - text block → 开启新 turn（turn 边界）
 * - tool_result block → 回填到当前 turn 对应的 tool_use（非 turn 边界）
 *
 * Subagent 路由：parent_tool_use_id 非 null 的消息来自子代理，
 *   提取 text blocks 存入 data.subagentBuffers 供 SubagentBlock 消费。
 *   tool_result(Agent) 到达时完成对应的 SubagentBlock 并提取 agentId。
 */

import type { SessionData, StateMachineContext, Turn } from '@/services/chat-agent-data.js'
import type { SubagentBlock, ToolUseBlock } from '@/types/chat.js'
import { ensureAssistantResponse, getCurrentTurn, nextId } from '../helpers.js'

type RawBlock = Record<string, unknown>

/**
 * SDK 在 query/interrupt 后会向事件流注入一条 user 消息，内容为该标记文本，
 * 表示「上一轮 turn 被用户打断」。它不是真实的用户输入，**不能**作为 turn 边界
 * 新建 turn —— 否则中断后 UI 会凭空多出一个空 turn（v4.2 集成测试 C 捕获）。
 * 本轮中断态由前端 markCurrentTurnInterrupted（`[已中断]` 文本）负责呈现。
 */
const INTERRUPT_MARKER_TEXT = '[Request interrupted by user]'

/**
 * SDK 注入的 Skill 消息前缀。
 * Skill 执行时，SDK 在标准 tool_result 之外额外注入一条 user 消息，
 * content 为 [{type: "text", text: "Base directory for this skill: ..."}]。
 * 这类消息应追加到当前 assistantResponse，而非创建新的用户 turn。
 */
const SKILL_MARKER_PREFIX = 'Base directory for this skill:'

function extractText(content: RawBlock[]): string {
  return content
    .filter((b) => b.type === 'text')
    .map((b) => (b.text as string) || '')
    .join('')
}

/** 从 content blocks 提取图片，转为 data URL 用于 UI 显示 */
function extractImageUrls(content: RawBlock[]): string[] {
  const urls: string[] = []
  for (const b of content) {
    if (b.type === 'image') {
      const source = b.source as RawBlock | undefined
      if (source?.type === 'base64' && source.data && source.media_type) {
        urls.push(`data:${source.media_type};base64,${source.data}`)
      }
    }
  }
  return urls
}

/**
 * 从 tool_result content 中提取 agentId。
 * 格式: "agentId: a165ee67dadee3f16 (use SendMessage with to: 'a165ee67dadee3f16' to continue this agent)"
 */
function extractAgentIdFromToolResult(rawContent: unknown): string | undefined {
  if (!Array.isArray(rawContent)) return undefined
  for (const block of rawContent) {
    if (typeof block === 'object' && block !== null && (block as RawBlock).type === 'text') {
      const text = (block as RawBlock).text as string | undefined
      if (text) {
        const match = text.match(/agentId:\s*([a-f0-9]+)/)
        if (match) return match[1]
      }
    }
  }
  return undefined
}

/**
 * 完成对应的 SubagentBlock：设置 status，提取 agentId，drain 残余 buffer。
 *
 * @param isError tool_result 的 is_error 字段，true 时 SubagentBlock 标记为 'failed'
 */
function completeSubagentBlock(
  toolUseId: string,
  rawContent: unknown,
  isError: boolean,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  for (let i = session.turns.length - 1; i >= 0; i--) {
    const blocks = session.turns[i].assistantResponse?.blocks
    if (!blocks) continue
    const subagentBlock = blocks.find(
      (b) => b.type === 'subagent' && (b as SubagentBlock).toolUseId === toolUseId,
    ) as SubagentBlock | undefined
    if (subagentBlock) {
      subagentBlock.status = isError ? 'failed' : 'completed'
      subagentBlock.summary = subagentBlock.description
      // 从 tool_result.content 提取 agentId
      const agentId = extractAgentIdFromToolResult(rawContent)
      if (agentId) subagentBlock.agentId = agentId
      // drain 残余 buffer
      const buffered = ctx.subagentBuffers.get(toolUseId)
      if (buffered && buffered.length > 0) {
        subagentBlock.blocks.push(...buffered)
        ctx.subagentBuffers.delete(toolUseId)
      }
      return
    }
  }
}

/** 从 tool_result content 中提取图片 data URL */
function extractImageUrlsFromToolResult(rawContent: unknown): string[] {
  if (!Array.isArray(rawContent)) return []
  const urls: string[] = []
  for (const block of rawContent) {
    if (typeof block !== 'object' || block === null) continue
    const b = block as RawBlock
    if (b.type === 'image') {
      // 格式 A: source 包装（用户发送 / SDK 标准格式）
      const source = b.source as RawBlock | undefined
      if (source?.type === 'base64' && source.data && source.media_type) {
        urls.push(`data:${source.media_type};base64,${source.data}`)
        continue
      }
      // 格式 B: 扁平格式（自定义工具返回）
      if (b.data && b.mimeType) {
        urls.push(`data:${b.mimeType};base64,${b.data}`)
      }
    }
  }
  return urls
}

function backfillToolResult(block: RawBlock, session: SessionData, ctx: StateMachineContext): void {
  const toolUseId = block.tool_use_id as string | undefined
  if (!toolUseId) return

  // 1. 回填 ToolUseBlock（现有逻辑不变）
  const blockId = ctx.toolUseIdMap.get(toolUseId) || toolUseId
  const rawContent = block.content
  const resultContent =
    typeof rawContent === 'string' ? rawContent : JSON.stringify(rawContent, null, 2)
  for (let i = session.turns.length - 1; i >= 0; i--) {
    const blocks = session.turns[i].assistantResponse?.blocks
    if (!blocks) continue
    const target = blocks.find(
      (b) =>
        b.type === 'tool_use' && (b.id === blockId || (b as ToolUseBlock).toolUseId === toolUseId),
    ) as ToolUseBlock | undefined
    if (target) {
      // 多次 tool_result 语义：覆盖最新（latest wins）。
      // SDK 在 hook/重试场景可能针对同一 tool_use_id 发出多次 result，
      // 此处明确以最后一次为准；如未来需要累积语义，应改为 result[]。
      target.result = resultContent
      target.isError = block.is_error === true
      target.isRunning = false
      // 从 tool_result content 提取图片 URL
      const imageUrls = extractImageUrlsFromToolResult(rawContent)
      if (imageUrls.length > 0) {
        target.imageUrls = imageUrls
      }
      break
    }
  }

  // 2. 完成 SubagentBlock（新增：tool_result(Agent) 到达时标记完成）
  completeSubagentBlock(toolUseId, rawContent, block.is_error === true, session, ctx)
}

export function handleUserMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  // Subagent isolation: messages emitted from inside a task() tool call carry
  // a non-null parent_tool_use_id. Route content to subagentBuffers.
  if (msg.parent_tool_use_id != null) {
    const toolUseId = msg.parent_tool_use_id as string
    const rawContent = (msg.message as RawBlock | undefined)?.content
    const content: RawBlock[] =
      typeof rawContent === 'string'
        ? [{ type: 'text', text: rawContent }]
        : Array.isArray(rawContent)
          ? rawContent
          : []
    let buffer = ctx.subagentBuffers.get(toolUseId)
    if (!buffer) {
      buffer = []
      ctx.subagentBuffers.set(toolUseId, buffer)
    }
    for (const block of content) {
      if (block.type === 'text') {
        buffer.push({ type: 'text', id: nextId(ctx, 'blk'), content: (block.text as string) || '' })
      }
    }
    return
  }

  // 回放消息（isReplay=true）：CLI --replay-user-messages 将用户消息回放确认。
  // 匹配当前 turn 中 sendStatus='pending' 的用户消息，更新为 confirmed。
  // 不创建新 turn，不追加到 assistantResponse。
  if (msg.isReplay === true) {
    const rawContent = (msg.message as RawBlock | undefined)?.content
    const replayText = extractText(
      typeof rawContent === 'string'
        ? [{ type: 'text', text: rawContent }]
        : Array.isArray(rawContent)
          ? rawContent
          : [],
    )
    const currentTurn = getCurrentTurn(session)
    if (
      currentTurn?.userInput?.sendStatus === 'pending' &&
      currentTurn.userInput.text === replayText
    ) {
      currentTurn.userInput.sendStatus = 'confirmed'
    }
    return
  }

  // Anthropic message 格式允许 content 是 string 或 block[]。
  // SDK 持久化 transcript 时，首条 user 消息常以纯字符串形式写盘，
  // 历史回放（loadHistory）会读到 string content —— 此处归一化为单个 text block，
  // 否则 loadHistory 重建的首个 turn 会丢失 userInput（v4.2 集成测试 #9 捕获）。
  const rawContent = (msg.message as RawBlock | undefined)?.content
  const content: RawBlock[] =
    typeof rawContent === 'string'
      ? [{ type: 'text', text: rawContent }]
      : Array.isArray(rawContent)
        ? rawContent
        : []
  if (content.length === 0) return

  const text = extractText(content)
  if (text) {
    // v4.2：跳过 SDK interrupt 注入的标记 user 消息，不新建 turn。
    if (text.trim() === INTERRUPT_MARKER_TEXT) return

    // SDK 注入的 Skill 消息：追加到当前 assistantResponse，而非创建新的用户 turn。
    // 判断依据：文本以 "Base directory for this skill:" 开头。
    if (text.trimStart().startsWith(SKILL_MARKER_PREFIX)) {
      const currentTurn = getCurrentTurn(session)
      if (currentTurn) {
        const response = ensureAssistantResponse(currentTurn, session, ctx)
        response.blocks.push({ type: 'text', id: nextId(ctx, 'blk'), content: text })
      }
      return
    }

    const contentImageUrls = extractImageUrls(content)
    const syntheticImageUrls = (msg.message as RawBlock | undefined)?._imageUrls as
      | string[]
      | undefined

    const imageUrls = contentImageUrls.length > 0 ? contentImageUrls : syntheticImageUrls
    const turn: Turn = {
      id: nextId(ctx, 'turn'),
      userInput: { id: nextId(ctx, 'user'), text, timestamp: Date.now(), imageUrls },
      createdAt: Date.now(),
    }
    session.turns.push(turn)
  }

  for (const block of content) {
    if (block.type === 'tool_result') backfillToolResult(block, session, ctx)
  }
}
