import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeMessage } from '../types'
import { toSDKMessage } from '../types'
import type { KimiSessionUpdate } from './client-connection'
import { convertKimiPlan, convertKimiToolResult, convertKimiToolUse, toolName } from './converter'

interface ReadyOutput {
  messages?: RuntimeMessage[]
  raw: unknown
  rawContentType: 'aggregated_text' | 'delta_chunk' | 'durable_event'
}

interface ToolState {
  name: string
  emitted: boolean
  completed: boolean
}

export interface FlushedKimiOutput {
  raw: unknown
  normalized: SDKMessage[]
  rawContentType: 'aggregated_text' | 'delta_chunk' | 'durable_event'
}

export class KimiChunkAggregator {
  private currentKind: 'text' | 'thinking' | null = null
  private buffer = ''
  private chunkCount = 0
  private readonly ready: ReadyOutput[] = []
  private readonly tools = new Map<string, ToolState>()
  private assistantTextSeen = false

  put(update: KimiSessionUpdate): void {
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
      this.ready.push({ raw: update, rawContentType: 'delta_chunk' })
      if (!text) return
      const nextKind = kind === 'agent_message_chunk' ? 'text' : 'thinking'
      if (nextKind === 'text') this.assistantTextSeen = true
      if (this.currentKind !== nextKind) this.flushText('kind_change')
      this.currentKind = nextKind
      this.buffer += text
      this.chunkCount++
      return
    }

    this.flushText('non_delta')
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      this.putToolUpdate(update)
      return
    }
    const plan = convertKimiPlan(update)
    if (plan) {
      this.ready.push({ messages: [plan], raw: update, rawContentType: 'durable_event' })
      return
    }
    this.ready.push({ raw: update, rawContentType: 'durable_event' })
  }

  takeReady(): FlushedKimiOutput[] {
    const result = this.ready.splice(0)
    return result.map(toOutput)
  }

  flushAndDrain(reason = 'turn_end'): FlushedKimiOutput[] {
    this.flushText(reason)
    return this.takeReady()
  }

  finalizeInterrupted(): FlushedKimiOutput[] {
    this.flushText('interrupted')
    for (const [id, state] of this.tools) {
      if (!state.emitted || state.completed) continue
      this.ready.push({
        messages: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: 'Tool execution interrupted',
            is_error: true,
          },
        ],
        raw: { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'cancelled' },
        rawContentType: 'durable_event',
      })
      state.completed = true
    }
    return this.takeReady()
  }

  hasAssistantText(): boolean {
    return this.assistantTextSeen
  }

  private putToolUpdate(update: KimiSessionUpdate): void {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined
    if (!id) {
      this.ready.push({ raw: update, rawContentType: 'durable_event' })
      return
    }
    const existing = this.tools.get(id)
    const state: ToolState = existing ?? {
      name: toolName(update) ?? 'unknown',
      emitted: false,
      completed: false,
    }
    const discoveredName = toolName(update)
    if (discoveredName && (state.name === 'unknown' || update.sessionUpdate === 'tool_call')) {
      state.name = discoveredName
    }

    const terminal = update.status === 'completed' || update.status === 'failed'
    if (terminal) {
      const messages: RuntimeMessage[] = []
      if (!state.emitted) {
        const toolUse = convertKimiToolUse(
          isRecord(update.rawInput) ? update : { ...update, rawInput: {} },
          state.name,
        )
        if (toolUse) {
          messages.push(toolUse)
          state.emitted = true
        }
      }
      const result = convertKimiToolResult(update)
      if (result) {
        messages.push(result)
        state.completed = true
      }
      this.ready.push({ messages, raw: update, rawContentType: 'durable_event' })
    } else if (!state.emitted && isRecord(update.rawInput)) {
      const toolUse = convertKimiToolUse(update, state.name)
      if (toolUse) {
        this.ready.push({ messages: [toolUse], raw: update, rawContentType: 'durable_event' })
        state.emitted = true
      }
    } else if (!state.emitted) {
      this.ready.push({ raw: update, rawContentType: 'durable_event' })
    }
    this.tools.set(id, state)
  }

  private flushText(reason: string): void {
    if (!this.buffer || !this.currentKind) return
    const kind = this.currentKind
    const text = this.buffer
    const chunkCount = this.chunkCount
    this.buffer = ''
    this.currentKind = null
    this.chunkCount = 0
    this.ready.push({
      messages: [{ type: kind, content: text }],
      raw: { type: 'aggregated_text', kind, chunkCount, reason },
      rawContentType: 'aggregated_text',
    })
  }
}

function toOutput(item: ReadyOutput): FlushedKimiOutput {
  return {
    raw: item.raw,
    normalized: item.messages?.map(toSDKMessage) ?? [],
    rawContentType: item.rawContentType,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
