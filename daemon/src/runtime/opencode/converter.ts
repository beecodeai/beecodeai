/**
 * OpenCode Part → RuntimeMessage 转换
 *
 * OpenCode SDK 的 Part 类型（12 种）映射到 RuntimeMessage（8 种）。
 *
 * 转换策略：
 * - TextPart: 只在 part.time?.end 存在时 yield（终态全量）
 * - ToolPart: 只在 completed/error 状态 yield（一次性产出 tool_use + tool_result）
 * - ReasoningPart: 只在 text 非空时 yield
 * - 其他 Part: 映射为 system 消息
 *
 * 注意：SDK 的 Event 类型联合未完全声明所有 server 事件（如 message.part.delta），
 * 所以 Part 参数用 any 类型，运行时按 type 字段判断。
 */

import { createHash } from 'node:crypto'
import type { RuntimeMessage } from '../types'

/** 从上游稳定字段派生 tool_use ID（replay 可重现） */
function deriveToolUseId(upstreamId: string | undefined, fallback: string): string {
  if (upstreamId) return `oc_tu_${upstreamId}`
  // 无上游 ID 时用内容 hash 保证同一输入重复计算 ID 一致
  const hash = createHash('sha256').update(fallback).digest('hex').slice(0, 12)
  return `oc_tu_${hash}`
}

/**
 * 将单个 OpenCode Part 转换为 RuntimeMessage 数组。
 *
 * 大多数 Part 产出 1 个 RuntimeMessage，ToolPart(completed) 产出 2 个（tool_use + tool_result）。
 * 返回空数组表示该 Part 应忽略（如空文本、未完成的工具调用）。
 */
export function convertPart(part: unknown): RuntimeMessage[] {
  if (!part || typeof part !== 'object' || !('type' in part)) {
    return []
  }

  const p = part as Record<string, unknown>
  const type = p.type as string

  switch (type) {
    case 'text':
      return convertTextPart(p)
    case 'reasoning':
      return convertReasoningPart(p)
    case 'tool':
      return convertToolPart(p)
    case 'step-start':
      return [{ type: 'system', subtype: 'step_start', data: {} }]
    case 'step-finish':
      return [
        {
          type: 'system',
          subtype: 'step_finish',
          data: { reason: p.reason, cost: p.cost, tokens: p.tokens },
        },
      ]
    case 'subtask':
      return convertSubtaskPart(p)
    case 'patch':
      return [
        {
          type: 'system',
          subtype: 'patch',
          data: { hash: p.hash, files: p.files },
        },
      ]
    case 'agent':
      return [
        {
          type: 'system',
          subtype: 'agent',
          data: { name: p.name },
        },
      ]
    case 'snapshot':
      return [
        {
          type: 'system',
          subtype: 'snapshot',
          data: { snapshot: p.snapshot },
        },
      ]
    case 'retry':
      return [
        {
          type: 'system',
          subtype: 'retry',
          data: { attempt: p.attempt, error: p.error },
        },
      ]
    case 'compaction':
      return [
        {
          type: 'system',
          subtype: 'compaction',
          data: { auto: p.auto },
        },
      ]
    case 'file':
      return [
        {
          type: 'system',
          subtype: 'file',
          data: { mime: p.mime, filename: p.filename, url: p.url },
        },
      ]
    default:
      // 未知 Part 类型（如 message.part.delta 等未声明事件），忽略
      return []
  }
}

/**
 * TextPart → text 消息
 *
 * 只在 part.time?.end 存在时产出（终态全量文本）。
 * 避免中间态的空文本或累积重复。
 */
function convertTextPart(part: Record<string, unknown>): RuntimeMessage[] {
  // 跳过合成文本和忽略文本
  if (part.synthetic || part.ignored) return []

  // 只取终态文本
  const time = part.time as { end?: number } | undefined
  if (!time?.end) return []

  const text = part.text as string
  if (!text) return []

  return [{ type: 'text', content: text }]
}

/**
 * ReasoningPart → thinking 消息
 *
 * 只在 text 非空时产出。
 */
function convertReasoningPart(part: Record<string, unknown>): RuntimeMessage[] {
  // 与 TextPart 同策略：终态全量
  const time = part.time as { end?: number } | undefined
  if (!time?.end) return []

  const text = part.text as string
  if (!text) return []

  return [{ type: 'thinking', content: text }]
}

/**
 * ToolPart → tool_use + tool_result 消息
 *
 * 只在 completed/error 状态产出。
 * - completed: tool_use(input) + tool_result(output)
 * - error: tool_result(error, is_error=true)
 *
 * tool_use 的 id 使用 part.callID（工具调用的唯一标识）。
 */
function convertToolPart(part: Record<string, unknown>): RuntimeMessage[] {
  const state = part.state as Record<string, unknown> | undefined
  if (!state) return []

  const status = state.status as string
  const callID =
    (part.callID as string) ||
    deriveToolUseId(undefined, `tool_${typeof part.type === 'string' ? part.type : 'unknown'}`)
  const tool = (part.tool as string) || 'unknown'

  if (status === 'completed') {
    const input = state.input || {}
    const rawOutput = state.output
    let output: string
    if (typeof rawOutput === 'string') {
      output = rawOutput
    } else if (rawOutput !== undefined && rawOutput !== null) {
      output = JSON.stringify(rawOutput)
    } else {
      output = ''
    }
    return [
      { type: 'tool_use', id: callID, name: tool, input },
      { type: 'tool_result', tool_use_id: callID, content: output },
    ]
  }

  if (status === 'error') {
    const rawError = state.error
    let error: string
    if (typeof rawError === 'string') {
      error = rawError
    } else if (rawError !== undefined && rawError !== null) {
      error = JSON.stringify(rawError)
    } else {
      error = 'Unknown error'
    }
    return [{ type: 'tool_result', tool_use_id: callID, content: error, is_error: true }]
  }

  // pending/running 状态忽略
  return []
}

/**
 * SubtaskPart → tool_use(Agent) 消息
 *
 * OpenCode 的 subtask 表示委托给子 agent 执行。
 * 映射为 tool_use(name='Agent')，保持与 Claude SDK 的 Agent tool 风格一致。
 */
function convertSubtaskPart(part: Record<string, unknown>): RuntimeMessage[] {
  const prompt = (part.prompt as string) || ''
  const agent = (part.agent as string) || ''
  const description = (part.description as string) || ''

  return [
    {
      type: 'tool_use',
      id: deriveToolUseId(undefined, `${agent}_${prompt}`.slice(0, 80)),
      name: 'Agent',
      input: { prompt, agent, description },
    },
  ]
}
