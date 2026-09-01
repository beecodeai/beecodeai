import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeMessage } from '../types'
import { toSDKMessage } from '../types'
import type { KimiSessionUpdate } from './client-connection'
import { convertKimiPlan, convertKimiToolResult, convertKimiToolUse, toolName } from './converter'

interface ReadyOutput {
  message: RuntimeMessage
  raw: unknown
  rawContentType: 'aggregated_text' | 'durable_event'
}

interface ToolState {
  name: string
  emitted: boolean
  completed: boolean
}

export interface FlushedKimiOutput {
  msg: SDKMessage
  raw: unknown
  rawContentType: 'aggregated_text' | 'durable_event'
}

export class KimiChunkAggregator {
  private currentKind: 'text' | 'thinking' | null = null
  private buffer = ''
  private chunkCount = 0
  private readonly ready: ReadyOutput[] = []
  private readonly rawOnly: KimiSessionUpdate[] = []
  private readonly tools = new Map<string, ToolState>()
  private assistantTextSeen = false

  put(update: KimiSessionUpdate): void {
    const kind = update.sessionUpdate
    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = update.content as Record<string, unknown> | undefined
      const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : ''
      this.rawOnly.push(update)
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
      this.ready.push({ message: plan, raw: update, rawContentType: 'durable_event' })
      return
    }
    this.rawOnly.push(update)
  }

  takeReady(): FlushedKimiOutput[] {
    const result = this.ready.splice(0)
    return result.map(toOutput)
  }

  takeRaw(): KimiSessionUpdate | undefined {
    return this.rawOnly.shift()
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
        message: {
          type: 'tool_result',
          tool_use_id: id,
          content: 'Tool execution interrupted',
          is_error: true,
        },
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
      this.rawOnly.push(update)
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

    if (!state.emitted && isRecord(update.rawInput)) {
      const toolUse = convertKimiToolUse(update, state.name)
      if (toolUse) {
        this.ready.push({ message: toolUse, raw: update, rawContentType: 'durable_event' })
        state.emitted = true
      }
    }

    const terminal = update.status === 'completed' || update.status === 'failed'
    if (terminal) {
      if (!state.emitted) {
        const toolUse = convertKimiToolUse({ ...update, rawInput: {} }, state.name)
        if (toolUse) {
          this.ready.push({ message: toolUse, raw: update, rawContentType: 'durable_event' })
          state.emitted = true
        }
      }
      const result = convertKimiToolResult(update)
      if (result) {
        this.ready.push({ message: result, raw: update, rawContentType: 'durable_event' })
        state.completed = true
      }
    } else if (!state.emitted) {
      this.rawOnly.push(update)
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
      message: { type: kind, content: text },
      raw: { type: 'aggregated_text', kind, chunkCount, reason },
      rawContentType: 'aggregated_text',
    })
  }
}

function toOutput(item: ReadyOutput): FlushedKimiOutput {
  return { msg: toSDKMessage(item.message), raw: item.raw, rawContentType: item.rawContentType }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
