/**
 * Kimi Code Event → RuntimeMessage 转换
 *
 * 字段名依据 @moonshot-ai/protocol/src/events.ts（glm52 核实）：
 *   - assistant.delta / thinking.delta: { delta: string, turnId: number }
 *   - tool.call.started: { toolCallId, name, args }
 *   - tool.result: { toolCallId, output, isError? }
 *
 * delta 事件无 messageId，仅按 turnId 分桶（一个 turn 一个桶）。
 *
 * 核心产出 7 种：text / thinking / tool_use / tool_result / result / interrupted / system。
 * 其余 30+ 事件降级忽略。
 */

import type { RuntimeMessage } from '../types'

// ─── 本地 Event 类型子集（匹配 @moonshot-ai/protocol 实际字段）───

/** Kimi SDK onEvent 推送的 Event 联合类型（我们需要的子集） */
export type KimiEvent = {
  type: string
  [key: string]: unknown
}

interface ToolCallStartedPayload {
  toolCallId: string
  name: string
  args: unknown
}

interface ToolResultPayload {
  toolCallId: string
  output: unknown
  isError?: boolean
}

interface SubagentSpawnedPayload {
  subagentId: number
  subagentName: string
  description: string
}

interface DeltaPayload {
  delta?: string
  turnId?: number
}

interface ErrorPayload {
  message: string
}

interface SubagentEndPayload {
  subagentId: number
}

// ─── Event type 判定 ──────────────────────────────────────────────────

function getEventType(event: KimiEvent): string {
  return typeof event.type === 'string' ? event.type : ''
}

// ─── 主转换函数 ──────────────────────────────────────────────────────

/**
 * 将单个 Kimi Event 转换为 RuntimeMessage 数组。
 *
 * text/thinking 类 delta 事件不在本函数产出 —— 由 session 层累积后在
 * turn.ended 时 flush。
 */
export function convertEvent(event: KimiEvent): RuntimeMessage[] {
  const type = getEventType(event)

  switch (type) {
    // ── tool ──
    case 'tool.call.started': {
      const p = event as unknown as ToolCallStartedPayload
      return [
        {
          type: 'tool_use',
          id: p.toolCallId || 'kimi_tu_unknown',
          name: p.name || 'unknown',
          input: (p.args as Record<string, unknown>) || {},
        },
      ]
    }

    case 'tool.result': {
      const p = event as unknown as ToolResultPayload
      return [
        {
          type: 'tool_result',
          tool_use_id: p.toolCallId || 'kimi_tu_unknown',
          content: typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? ''),
          is_error: p.isError,
        },
      ]
    }

    // ── subagent ──
    case 'subagent.spawned': {
      const p = event as unknown as SubagentSpawnedPayload
      return [
        {
          type: 'tool_use',
          id: `kimi_agent_${p.subagentId || 'unknown'}`,
          name: 'Agent',
          input: {
            prompt: p.description || '',
            agent: p.subagentName || '',
          },
        },
      ]
    }

    case 'subagent.completed':
    case 'subagent.failed': {
      const p = event as unknown as SubagentEndPayload
      return [
        {
          type: 'system',
          subtype: 'subagent',
          data: {
            subagentId: p.subagentId,
            status: type === 'subagent.completed' ? 'completed' : 'failed',
          },
        },
      ]
    }

    // ── turn lifecycle（session 层处理）──
    // protocol TurnStartedEvent 仅 {type, turnId, origin}，无 sessionId/model
    case 'turn.started':
      return [
        {
          type: 'system',
          subtype: 'init',
          data: {
            turnId: (event as { turnId?: number }).turnId,
          },
        },
      ]

    case 'turn.ended':
      return [] // session 层 flush delta + yield result

    // ── turn step ──
    case 'turn.step.interrupted':
      return [{ type: 'interrupted' }]

    // ── error ──
    case 'error': {
      const p = event as unknown as ErrorPayload
      return [
        {
          type: 'result',
          status: 'error',
          text: p.message || 'Unknown error',
        },
      ]
    }

    // ── delta（由 session 层累积）──
    case 'assistant.delta':
    case 'thinking.delta':
      return []

    // ── 降级忽略 ──
    default:
      return []
  }
}

// ─── helpers ──────────────────────────────────────────────────────────

/** 从 delta 事件中提取文本（protocol 字段名是 `delta`，不是 `text`） */
export function getDeltaText(event: KimiEvent): string {
  const p = event as unknown as DeltaPayload
  return p.delta || ''
}

/** 从 delta 事件中提取 turnId 用于分桶 */
export function getDeltaTurnId(event: KimiEvent): number {
  const p = event as unknown as DeltaPayload
  return p.turnId ?? 0
}
