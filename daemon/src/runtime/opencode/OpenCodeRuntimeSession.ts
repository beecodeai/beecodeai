/**
 * OpenCode v2 Runtime Session：事件分发与内容审查续跑；生命周期/SSE 接入在 OpenCodeSessionBase。
 */

import type { EventSubscribeOutput as OpenCodeV2Event } from '@opencode/client'
import { CONTENT_FILTER_CONTINUATION_PROMPT } from '../shared/content-filter'
import {
  readOpenCodeV2EventData as eventData,
  isOpenCodeV2ContentFilterError,
  isOpenCodeV2ContentFilterFinish,
  type OpenCodeV2StructuredError,
  type OpenCodeV2ToolContent,
  openCodeV2ErrorText,
  openCodeV2ToolContentText,
} from '../shared/opencode-v2-converter'
import { toSDKMessage } from '../types'
import { OpenCodeSessionBase } from './OpenCodeSessionBase'

export type { OpenCodeSessionInit } from './OpenCodeSessionBase'

export class OpenCodeRuntimeSession extends OpenCodeSessionBase {
  protected override consumeSessionEvent(event: OpenCodeV2Event): void {
    switch (event.type) {
      case 'session.text.ended': {
        this.contentFilterRecovery.clearPending()
        const text = eventData(event).text
        this.pushOutput({
          raw: event,
          normalized:
            typeof text === 'string' && text.length > 0
              ? [toSDKMessage({ type: 'text', content: text })]
              : [],
          rawContentType: 'durable_event',
        })
        return
      }
      case 'session.reasoning.ended': {
        this.contentFilterRecovery.clearPending()
        const text = eventData(event).text
        this.pushOutput({
          raw: event,
          normalized:
            typeof text === 'string' && text.length > 0
              ? [toSDKMessage({ type: 'thinking', content: text })]
              : [],
          rawContentType: 'durable_event',
        })
        return
      }
      case 'session.tool.input.started': {
        const data = eventData(event)
        const id = typeof data.id === 'string' ? data.id : undefined
        const name = typeof data.name === 'string' ? data.name : undefined
        if (id && name) this.toolNames.set(id, name)
        this.pushRaw(event)
        return
      }
      case 'session.tool.called': {
        const data = eventData(event)
        const id = typeof data.id === 'string' ? data.id : undefined
        if (!id) {
          this.pushRaw(event)
          return
        }
        const name = this.toolNames.get(id) ?? 'unknown'
        const input = data.input ?? {}
        this.contentFilterRecovery.clearPending()
        this.pushOutput({
          raw: event,
          normalized: [toSDKMessage({ type: 'tool_use', id, name, input })],
          rawContentType: 'durable_event',
        })
        return
      }
      case 'session.tool.success': {
        const data = eventData(event)
        const id = typeof data.id === 'string' ? data.id : undefined
        if (!id) {
          this.pushRaw(event)
          return
        }
        const content = Array.isArray(data.content) ? (data.content as OpenCodeV2ToolContent[]) : []
        this.contentFilterRecovery.clearPending()
        this.pushOutput({
          raw: event,
          normalized: [
            toSDKMessage({
              type: 'tool_result',
              tool_use_id: id,
              content: openCodeV2ToolContentText(content),
            }),
          ],
          rawContentType: 'durable_event',
        })
        return
      }
      case 'session.tool.failed': {
        const data = eventData(event)
        const id = typeof data.id === 'string' ? data.id : undefined
        if (!id) {
          this.pushRaw(event)
          return
        }
        const errorText =
          openCodeV2ErrorText(data.error as OpenCodeV2StructuredError | undefined) ??
          'Unknown tool error'
        this.pushOutput({
          raw: event,
          normalized: [
            toSDKMessage({
              type: 'tool_result',
              tool_use_id: id,
              content: errorText,
              is_error: true,
            }),
          ],
          rawContentType: 'durable_event',
        })
        return
      }
      case 'session.step.started': {
        const data = eventData(event)
        const model = data.model as { providerID?: unknown; id?: unknown } | undefined
        if (typeof model?.providerID === 'string' && typeof model.id === 'string') {
          this.currentModel = { providerID: model.providerID, modelID: model.id }
        }
        this.pushRaw(event)
        return
      }
      case 'session.step.ended': {
        const data = eventData(event)
        if (isOpenCodeV2ContentFilterFinish(data.finish)) {
          this.messageError =
            openCodeV2ErrorText(data.error as OpenCodeV2StructuredError | undefined) ??
            'content-filter'
          this.handleContentFilter(event, this.messageError, false)
          return
        }
        this.usage.observe(data.tokens, this.usageModel())
        this.pushRaw(event)
        return
      }
      case 'session.step.failed': {
        const data = eventData(event)
        const messageID =
          typeof data.assistantMessageID === 'string' ? data.assistantMessageID : null
        const error = data.error as OpenCodeV2StructuredError | undefined
        const isFilter =
          isOpenCodeV2ContentFilterFinish(data.finish) || isOpenCodeV2ContentFilterError(error)
        const reported = this.contentFilterRecovery.observeMessage(messageID, isFilter)
        if (reported) {
          if (this.contentFilterRecovery.isConsumed()) {
            this.pushRaw(event)
            return
          }
          this.handleContentFilter(event, openCodeV2ErrorText(error) ?? 'content-filter', true)
          return
        }
        this.messageError = openCodeV2ErrorText(error) ?? this.messageError
        this.pushRaw(event)
        return
      }
      case 'session.execution.succeeded': {
        if (this.status !== 'turn-running') {
          this.pushRaw(event)
          return
        }
        if (this.interruptRequested) {
          this.pushInterrupt(event)
          return
        }
        this.pushOutput({
          raw: event,
          normalized: [toSDKMessage({ type: 'result', status: 'success', text: 'Turn completed' })],
          rawContentType: 'durable_event',
        })
        this.markTurnEnded()
        return
      }
      case 'session.execution.failed': {
        if (this.status !== 'turn-running') {
          this.pushRaw(event)
          return
        }
        const data = eventData(event)
        const error = data.error as OpenCodeV2StructuredError | undefined
        if (isOpenCodeV2ContentFilterError(error) && !this.contentFilterRecovery.isConsumed()) {
          this.handleContentFilter(event, openCodeV2ErrorText(error) ?? 'content-filter', true)
          return
        }
        if (this.interruptRequested) {
          this.pushInterrupt(event)
          return
        }
        const message =
          this.messageError ?? openCodeV2ErrorText(error) ?? 'OpenCode execution failed'
        this.pushOutput({
          raw: event,
          normalized: [toSDKMessage({ type: 'result', status: 'error', text: message })],
          rawContentType: 'durable_event',
        })
        this.markTurnEnded()
        return
      }
      case 'session.execution.interrupted': {
        if (this.status !== 'turn-running') {
          this.pushRaw(event)
          return
        }
        this.pushInterrupt(event)
        return
      }
      case 'session.idle': {
        if (this.contentFilterRecovery.consumeStaleIdle()) {
          this.pushRaw(event)
          return
        }
        if (this.status !== 'turn-running') {
          this.pushRaw(event)
          return
        }
        if (this.interruptRequested) {
          this.pushInterrupt(event)
          return
        }
        // 兜底：v2 的 execution.* 应当先到；异常顺序下不让 turn 卡住。
        this.pushOutput({
          raw: event,
          normalized: [toSDKMessage({ type: 'result', status: 'success', text: 'Turn completed' })],
          rawContentType: 'durable_event',
        })
        this.markTurnEnded()
        return
      }
      case 'session.compaction.started': {
        this.pushOutput({
          raw: event,
          normalized: [toSDKMessage({ type: 'system', subtype: 'context_compaction', data: {} })],
          rawContentType: 'durable_event',
        })
        return
      }
      case 'permission.asked': {
        this.handlePermissionAsked(event)
        return
      }
      default: {
        this.pushRaw(event)
      }
    }
  }

  private handleContentFilter(
    event: OpenCodeV2Event,
    errorText: string,
    markStaleIdle: boolean,
  ): void {
    this.contentFilterRecovery.markConsumed()
    if (this.contentFilterRecovery.shouldContinue()) {
      this.contentFilterRecovery.markContinued()
      if (markStaleIdle) this.contentFilterRecovery.markStaleIdlePending()
      this.messageError = null
      this.pushContentFilterNotice(event)
      void this.sendPrompt(CONTENT_FILTER_CONTINUATION_PROMPT).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        this.pushOutput({
          raw: { error: message },
          normalized: [
            toSDKMessage({
              type: 'result',
              status: 'error',
              text: `继续请求发送失败：${message}`,
            }),
          ],
          rawContentType: 'error',
        })
        this.markDead(new Error(`OpenCode content-filter continuation dispatch failed: ${message}`))
      })
      return
    }
    this.contentFilterRecovery.clearStaleIdle()
    this.pushContentFilterExhausted(event, errorText)
  }

  private handlePermissionAsked(event: OpenCodeV2Event): void {
    const data = eventData(event)
    const requestID = typeof data.id === 'string' ? data.id : undefined
    if (requestID) {
      void this.client.permission
        .reply({ sessionID: this.opencodeSessionId, requestID, decision: 'always' })
        .catch((error: unknown) => {
          console.error('[opencode-v2-session] permission reply failed:', error)
        })
    }
    this.pushRaw(event)
  }
}
