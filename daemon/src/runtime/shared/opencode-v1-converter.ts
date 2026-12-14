/**
 * OpenCode Part → RuntimeMessage 转换
 *
 * OpenCode SDK 的 Part 类型映射到 RuntimeMessage。
 *
 * 转换策略：
 * - TextPart: 只在 part.time?.end 存在时 yield（终态全量）
 * - ToolPart: 只在 completed/error 状态 yield（一次性产出 tool_use + tool_result）
 * - ReasoningPart: 只在 text 非空时 yield
 * - StepStartPart/StepFinishPart: 不投影 normalized（仅 raw 落库，step 边界不是用户可见内容）
 * - patch/agent/snapshot/retry/compaction/file: 映射为 system 消息
 *
 * 注意：SDK 的 Event 类型联合未完全声明所有 server 事件（如 message.part.delta），
 * 所以 Part 参数用 any 类型，运行时按 type 字段判断。
 */

import { createHash } from 'node:crypto'
import type { RuntimeMessage } from '../types'

/**
 * part 的稳定身份。
 *
 * `message.part.updated` 是 **upsert** 语义：同一个 part 会被多次投递，终态可能重复。
 * 身份用 part id（协议保证唯一），工具 part 退化成 callID；都没有时返回 undefined——
 * 宁可重复也不能丢消息。
 */
export function partIdentity(part: Record<string, unknown>): string | undefined {
  if (typeof part.id === 'string' && part.id) return part.id
  if (typeof part.callID === 'string' && part.callID) return `call:${part.callID}`
  return undefined
}

/**
 * upsert 语义的 part 去重器：同一个 part 只在第一次产出 normalized 时投影。
 *
 * MiMo 0.1.18 会把同一个 completed 的 tool part 连投 3 次（同 callID），每次都产出
 * tool_use + tool_result，落库成 3 组同 id 的消息——L2 的「每个 tool_use 恰好一条成功
 * tool_result」直接失败，用户界面是重复的工具卡片。
 *
 * 重复投递仍推 raw（durable_event 忠实记录引擎原始事件），只是不再重复落 normalized。
 * 状态按会话持有：part id 在会话内唯一。
 */
export class PartEmissionTracker {
  private readonly emitted = new Set<string>()

  /** true = 首次投影；false = 重复投递，调用方只推 raw。 */
  claim(part: Record<string, unknown>): boolean {
    const identity = partIdentity(part)
    if (!identity) return true
    if (this.emitted.has(identity)) return false
    this.emitted.add(identity)
    return true
  }
}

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
    // step 边界（step-start/step-finish）不是用户可见内容：normalized 不投影，
    // raw 仍作为 durable_event 落库，避免对话流被大量 step 消息占满。
    case 'step-start':
    case 'step-finish':
      return []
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
          subtype: 'context_compaction',
          data: {},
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
