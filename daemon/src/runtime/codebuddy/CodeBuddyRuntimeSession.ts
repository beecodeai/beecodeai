/**
 * CodeBuddyRuntimeSession — CodeBuddy continuous Session API adapter.
 *
 * The V1 query API starts a new CLI for every turn and resumes from the on-disk
 * transcript. CodeBuddy intentionally filters cancelled/incomplete turns while
 * rebuilding that history, so a continuation cannot see the user input that was
 * interrupted. The continuous Session API keeps the same native session and CLI
 * alive across turns; CodeBuddy then preserves the interrupted input in its live
 * conversation while still stopping the active tool process.
 */

import type { Message, Options, Session } from '@tencent-ai/agent-sdk'
import {
  unstable_v2_createSession as createSdkSession,
  unstable_v2_resumeSession as resumeSdkSession,
} from '@tencent-ai/agent-sdk'
import { TurnOrientedSession } from '../shared/turn-oriented-session'
import { toSDKMessage } from '../types'
import { convertCodeBuddyMessage } from './converter'

export interface CodeBuddySessionInit {
  sessionId: number
  baseOptions: Options
  codebuddySessionId: string
  initialMode: 'resume' | 'new'
  /** Test-only override for the bounded agent-run readiness wait. */
  interruptReadyTimeoutMs?: number
}

export class CodeBuddyRuntimeSession extends TurnOrientedSession {
  readonly sessionId: number
  readonly codebuddySessionId: string
  private readonly nativeSession: Session
  private readonly interruptReadyTimeoutMs: number

  private pendingInputs: string[] = []
  private activeTurn = 0
  private interruptedTurn: number | null = null
  private interruptReady: Promise<void> | null = null
  private markInterruptReady: (() => void) | null = null
  private initYielded = false

  get runtimeSessionId(): string {
    return this.codebuddySessionId
  }

  constructor(init: CodeBuddySessionInit) {
    super()
    this.sessionId = init.sessionId
    this.codebuddySessionId = init.codebuddySessionId
    this.interruptReadyTimeoutMs = init.interruptReadyTimeoutMs ?? 8_000

    const options = { ...init.baseOptions }
    delete (options as Record<string, unknown>).resume
    delete (options as Record<string, unknown>).sessionId
    this.nativeSession =
      init.initialMode === 'resume'
        ? resumeSdkSession(init.codebuddySessionId, options)
        : createSdkSession({ ...options, sessionId: init.codebuddySessionId })
  }

  async connect(): Promise<void> {
    await this.nativeSession.connect()
  }

  protected async launchTurn(text: string): Promise<void> {
    const turn = ++this.activeTurn
    this.interruptedTurn = null
    this.prepareInterruptBarrier()
    await this.nativeSession.send(text)
    void this.drainTurn(turn)
  }

  protected async steer(text: string): Promise<boolean> {
    if (this.activeTurn === 0) return false
    this.pendingInputs.push(text)
    return true
  }

  protected async doInterrupt(): Promise<void> {
    const turn = this.activeTurn
    if (turn === 0 || this.interruptedTurn === turn) return
    this.interruptedTurn = turn
    this.pendingInputs = []

    // send() only proves that the CLI accepted stdin. CodeBuddy first emits an empty
    // assistant shell while the agent run is still starting; interrupting at that point
    // can be rejected and the SDK intentionally swallows the control error. Wait for
    // actual assistant content or a tool call, while keeping the Worker control request
    // bounded if the provider never starts producing a response.
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      this.interruptReady,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, this.interruptReadyTimeoutMs)
      }),
    ])
    if (timeout) clearTimeout(timeout)
    if (this.activeTurn !== turn || this.interruptedTurn !== turn) return
    // The SDK waits for a control-response ACK after it has already written the
    // interrupt request. That ACK can lag behind the turn's terminal stream
    // events, so awaiting it here can make the Daemon report OutcomeUnknown even
    // though the canonical aborted result and durable turn end are already ready.
    // WorkerSession remains the terminal barrier: it does not acknowledge the
    // user interrupt until drainTurn() publishes the interrupted Runtime result.
    void this.nativeSession.interrupt().catch(() => {
      // The SDK already treats interrupt control failures as best-effort.
    })
  }

  protected override propagateCloseErrors(): boolean {
    return true
  }

  protected async doClose(): Promise<void> {
    this.pendingInputs = []
    this.markInterruptReady?.()
    this.nativeSession.close()
  }

  private prepareInterruptBarrier(): void {
    this.markInterruptReady?.()
    this.interruptReady = new Promise<void>((resolve) => {
      this.markInterruptReady = resolve
    })
  }

  private async drainTurn(turn: number): Promise<void> {
    let pendingAssistant: Message | null = null
    let pendingResult: Message | null = null
    let terminalError: string | null = null
    const isInterrupted = (): boolean => this.interruptedTurn === turn

    const emitNormalized = (message: Message): void => {
      const normalized = convertCodeBuddyMessage(message)
      this.pushOutput({
        raw: message,
        normalized: normalized ? [normalized] : [],
        rawContentType: normalized ? 'sdk_message' : 'durable_event',
      })
    }
    const flushPendingAssistant = (): void => {
      if (!pendingAssistant) return
      emitNormalized(pendingAssistant)
      pendingAssistant = null
    }
    const emitInterrupted = (): void => {
      if (!isInterrupted()) return
      this.pushOutput({
        raw: { type: 'interrupted' },
        normalized: [toSDKMessage({ type: 'interrupted' })],
        rawContentType: 'sdk_message',
      })
      this.interruptedTurn = null
      this.finishTurn(turn)
    }

    try {
      for await (const message of this.nativeSession.stream()) {
        const meta = message as {
          type: string
          subtype?: string
          message?: { id?: string }
        }
        if (this.isActionableAssistant(message)) this.markInterruptReady?.()

        if (meta.type === 'system' && meta.subtype === 'init') {
          if (this.initYielded) {
            this.pushOutput({
              raw: message,
              normalized: [],
              rawContentType: 'durable_event',
            })
            continue
          }
          this.initYielded = true
        }

        if (meta.type === 'assistant' && meta.message?.id) {
          const pendingId = (pendingAssistant as unknown as { message?: { id?: string } } | null)
            ?.message?.id
          if (pendingAssistant && pendingId === meta.message.id) {
            this.pushOutput({
              raw: pendingAssistant,
              normalized: [],
              rawContentType: 'delta_chunk',
            })
          } else {
            flushPendingAssistant()
          }
          pendingAssistant = message
          continue
        }

        flushPendingAssistant()
        if (meta.type === 'result') {
          if (isInterrupted()) {
            this.pushOutput({ raw: message, normalized: [], rawContentType: 'sdk_message' })
          } else {
            pendingResult = message
          }
          continue
        }
        if (meta.type === 'error' && isInterrupted()) {
          this.pushOutput({ raw: message, normalized: [], rawContentType: 'sdk_message' })
          continue
        }
        emitNormalized(message)
        if (meta.type === 'error') {
          terminalError = String(
            (message as unknown as { error?: unknown }).error ?? 'Unknown error',
          )
        }
      }

      flushPendingAssistant()
      if (isInterrupted()) {
        emitInterrupted()
        return
      }

      if (terminalError) {
        this.activeTurn = 0
        this.markDead(terminalError)
        return
      }

      if (!pendingResult) {
        throw new Error('CodeBuddy turn ended without a result')
      }
      const nextInput = this.pendingInputs.shift()
      if (nextInput !== undefined) {
        this.pushOutput({
          raw: pendingResult,
          normalized: [],
          rawContentType: 'durable_event',
        })
        this.prepareInterruptBarrier()
        await this.nativeSession.send(nextInput)
        void this.drainTurn(turn)
        return
      }

      emitNormalized(pendingResult)
      this.finishTurn(turn)
    } catch (error) {
      flushPendingAssistant()
      if (isInterrupted()) {
        this.pushOutput({ raw: error, normalized: [], rawContentType: 'error' })
        emitInterrupted()
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      this.pushOutput({
        raw: { status: 'error', text: message },
        normalized: [toSDKMessage({ type: 'result', status: 'error', text: message })],
        rawContentType: 'error',
      })
      this.activeTurn = 0
      this.markDead(message)
    }
  }

  private finishTurn(turn: number): void {
    if (this.activeTurn === turn) this.activeTurn = 0
    this.interruptReady = null
    this.markInterruptReady = null
    this.markTurnEnded()
  }

  private isActionableAssistant(message: Message): boolean {
    const meta = message as unknown as {
      type?: string
      message?: { content?: Array<{ type?: string; text?: unknown }> }
    }
    if (meta.type !== 'assistant' || !Array.isArray(meta.message?.content)) return false
    return meta.message.content.some(
      (block) =>
        block.type === 'tool_use' ||
        (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0),
    )
  }
}
