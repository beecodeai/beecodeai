/**
 * session/sink-factory — LongLivedSession 与 TurnSink 工厂 (v4.3)
 *
 * sink 接收 RuntimeOutput，写入 store（事务提交后广播）。
 * store 是 history/realtime 同源的基础设施，生产会话永远创建 store；无 store 的兜底路径
 * 仍按 raw control fact 识别 TurnStarted / InputConsumed / ContinuationRequested，其余输出明确报错拒绝。
 */

import { buildReplyReminder } from '../services/reply-reminder'
import {
  CONTINUATION_REQUESTED,
  INPUT_CONSUMED,
  JOB_ACTIVITY_CHANGED,
  SESSION_TERMINATED,
  SUBAGENT_ACTIVITY_CHANGED,
  TURN_ENDED,
  TURN_STARTED,
  TurnIdAllocator,
} from './control-facts'
import {
  type InputConsumedFact,
  type JobActivityChangedFact,
  MessageProjector,
  type ProjectionEffects,
  type SessionTerminalFact,
  type SubagentActivityChangedFact,
  type TurnEndedFact,
  type TurnStartedFact,
} from './message-projector'
import { serializeRawForStore } from './message-store/schema'
import { normalizedSessionMessageToSequencedEvent } from './normalized-message-event'
import { LongLivedSession } from './sdk-adapter'
import type { TurnSink } from './turn-executor'
import { makeSinkEvents } from './turn-executor'
import type { ProjectedSessionLifecycleEvent, SessionEntry } from './types'

/** createLongLivedSession 的参数 */
interface SessionCreationArgs {
  sessionId: number
  runtimeSession: import('../runtime/interface').IRuntimeSession
}

/**
 * 创建并启动 local RuntimeSessionHandle（Route S：组合 IRuntimeSession）。
 */
export function createLongLivedSession(
  args: SessionCreationArgs,
  sink: TurnSink,
): import('../runtime/interface').RuntimeSessionHandle {
  const session = new LongLivedSession({
    sessionId: args.sessionId,
    runtimeSession: args.runtimeSession,
    events: makeSinkEvents(sink),
  })
  session.start()
  return session
}

/** createBufferSink 的清理回调参数 */
export interface BufferSinkCleanup {
  entries: Map<number, SessionEntry>
  buffers: { remove(sessionId: number): void }
  clearIdleTimer: (sessionId: number) => void
  releaseMessageResources?: (entry: SessionEntry) => void
  onSessionDead?: (sessionId: number, error: { code: string; message: string }) => void
  onMessageStoreError?: (entry: SessionEntry, error: unknown) => void
  onTurnError?: (sessionId: number, error: { code: string; message: string }) => void
  onStatusChange?: (sessionId: number, newStatus: SessionEntry['status']) => void
  onTurnStarted?: (sessionId: number) => void
  /** turn 终态（正常结束或出错都触发）；带 outcome 供调用方决定是否要提醒。 */
  onTurnEnded?: (sessionId: number, outcome: 'completed' | 'turn-error') => void
  /** turn 正常结束且仍有未回复评论时触发；判定在事件流追平之后进行。 */
  onReplyReminderCandidate?: (sessionId: number) => void
  /** turn 正常结束或最后一个后台子代理结束时触发；判定在 Server（briefingDue）。 */
  onBriefingDueCandidate?: (sessionId: number) => void
  onInputConsumed?: (sessionId: number, inputId: string) => void
  scheduleIdleTimer?: (sessionId: number) => void
  onProjectedLifecycle?: (event: ProjectedSessionLifecycleEvent) => void
}

function rawValue(value: unknown): unknown {
  return JSON.parse(serializeRawForStore(value))
}

/** 读取适配器声明的 raw control fact 信号 type（非 control_fact / 非对象时 undefined）。 */
function controlFactType(output: { raw: unknown; rawContentType: string }): string | undefined {
  if (output.rawContentType !== 'control_fact') return undefined
  const raw = output.raw
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const type = (raw as { type?: unknown }).type
  return typeof type === 'string' ? type : undefined
}

function controlFactText(output: { raw: unknown }): string | undefined {
  const raw = output.raw
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const text = (raw as { text?: unknown }).text
  return typeof text === 'string' && text.length > 0 ? text : undefined
}

/** 会话是否还有后台工作在跑（后台子代理或后台命令）；有则不显示空闲。 */
function hasBackgroundWork(entry: SessionEntry): boolean {
  return entry.subagentActive || entry.jobActive
}

/** 一个 turn 真正开始：状态、活跃时间与空闲计时都从这里推进（唯一的 turn 开始驱动）。 */
function applyTurnStarted(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  _fact: TurnStartedFact,
): void {
  entry.turnActive = true
  if (
    entry.status === 'idle' ||
    entry.status === 'turn-error' ||
    entry.status === 'opening' ||
    entry.status === 'preparing'
  ) {
    entry.status = 'turn-running'
    entry.lastTurnAt = Date.now()
  }
  entry.lastActiveAt = Date.now()
  cleanup.scheduleIdleTimer?.(entry.sessionId)
  cleanup.onStatusChange?.(entry.sessionId, entry.status)
  cleanup.onTurnStarted?.(entry.sessionId)
}

function applyTurnEnded(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  fact: TurnEndedFact,
): void {
  // 主会话 turn 已结束：必须放在任何提前 return 之前，否则 turn-error 分支会留下
  // turnActive = true，子代理结束后状态回不到 idle。
  entry.turnActive = false
  // 无论 outcome/中断如何都要记录终态边界；放在 finally 保证排在下面 synthetic-prompt
  // push 之后执行，driver 被唤醒时这些 prompt 已在 TurnQueue 里。
  try {
    if (fact.outcome === 'turn-error') {
      // 还有后台工作（子代理 / 后台命令）时顶部仍显示「运行中」；错误由结果消息 / onTurnError 呈现。
      entry.status = hasBackgroundWork(entry) ? 'turn-running' : 'turn-error'
      cleanup.onStatusChange?.(entry.sessionId, entry.status)
      cleanup.scheduleIdleTimer?.(entry.sessionId)
      if (fact.errorMessage) {
        cleanup.onTurnError?.(entry.sessionId, {
          code: 'TURN_ERROR',
          message: fact.errorMessage,
        })
      }
      return
    }

    entry.status = hasBackgroundWork(entry) ? 'turn-running' : 'idle'
    cleanup.onStatusChange?.(entry.sessionId, entry.status)
    cleanup.scheduleIdleTimer?.(entry.sessionId)

    if (fact.continuationPrompt && !entry.turnQueue.isClosed()) {
      try {
        entry.turnQueue.push({
          kind: 'synthetic-prompt',
          text: fact.continuationPrompt,
          source: 'background-command-continuation',
        })
        console.log(
          `[buffer-sink] session ${entry.sessionId} queued background command continuation`,
        )
      } catch {
        // turnQueue raced with close; the consumed continuation is intentionally not retried.
      }
    }

    if (fact.interrupted === true) return

    if (!entry.turnQueue.isClosed() && buildReplyReminder(entry)) {
      // 只置「待判」并唤醒事件通道；是否真的提醒要等事件流追平后再定，绝不在这里等。
      try {
        cleanup.onReplyReminderCandidate?.(entry.sessionId)
      } catch (error) {
        console.error('[buffer-sink] reply reminder candidate failed', error)
      }
    }

    // 收口检查与回复提醒独立：两者各自入队，由 driver 合并成一条 prompt。
    if (!entry.turnQueue.isClosed() && !hasBackgroundWork(entry)) {
      try {
        cleanup.onBriefingDueCandidate?.(entry.sessionId)
      } catch (error) {
        console.error('[buffer-sink] briefing due candidate failed', error)
      }
    }
  } finally {
    cleanup.onTurnEnded?.(entry.sessionId, fact.outcome)
  }
}

/**
 * 子代理活跃性跃迁：有子代理就不显示空闲（idle / turn-error 都切到运行中）；
 * 最后一个子代理结束且没有在跑 turn 时回 idle。turn 运行中结束时**不改**状态。
 */
function applySubagentActivity(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  fact: SubagentActivityChangedFact,
): void {
  entry.subagentActive = fact.active
  if (fact.active) {
    if (entry.status === 'idle' || entry.status === 'turn-error') {
      entry.status = 'turn-running'
      cleanup.onStatusChange?.(entry.sessionId, entry.status)
    }
  } else if (!entry.turnActive && !entry.jobActive && entry.status === 'turn-running') {
    entry.status = 'idle'
    cleanup.onStatusChange?.(entry.sessionId, entry.status)
    // 最后一个后台子代理结束、父 turn 与后台命令都不在跑：这也是一个真正的「停下」。
    if (!entry.turnQueue.isClosed()) {
      try {
        cleanup.onBriefingDueCandidate?.(entry.sessionId)
      } catch (error) {
        console.error('[buffer-sink] briefing due candidate failed', error)
      }
    }
  }
  cleanup.scheduleIdleTimer?.(entry.sessionId)
}

/**
 * 后台命令活跃性跃迁：有命令就不显示空闲（idle / turn-error 都切到运行中）；
 * 最后一个命令结束、且没有在跑 turn、也没有活跃子代理时回 idle。
 */
function applyJobActivity(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  fact: JobActivityChangedFact,
): void {
  entry.jobActive = fact.active
  if (fact.active) {
    if (entry.status === 'idle' || entry.status === 'turn-error') {
      entry.status = 'turn-running'
      cleanup.onStatusChange?.(entry.sessionId, entry.status)
    }
  } else if (!entry.turnActive && !entry.subagentActive && entry.status === 'turn-running') {
    entry.status = 'idle'
    cleanup.onStatusChange?.(entry.sessionId, entry.status)
    // 最后一个后台命令结束、父 turn 与子代理都不在跑：也是一个真正的「停下」。
    if (!entry.turnQueue.isClosed()) {
      try {
        cleanup.onBriefingDueCandidate?.(entry.sessionId)
      } catch (error) {
        console.error('[buffer-sink] briefing due candidate failed', error)
      }
    }
  }
  cleanup.scheduleIdleTimer?.(entry.sessionId)
}

function applyTerminal(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
  _fact: SessionTerminalFact,
): void {
  entry.buffer.markCompleted()
  cleanup.clearIdleTimer(entry.sessionId)
  cleanup.releaseMessageResources?.(entry)
  cleanup.entries.delete(entry.sessionId)
  cleanup.buffers.remove(entry.sessionId)
}

function createProjectionEffects(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
): ProjectionEffects {
  return {
    broadcast: (message) => {
      entry.buffer.broadcast(normalizedSessionMessageToSequencedEvent(message))
      if (
        message.contentType === 'sdk_message' &&
        message.content !== null &&
        typeof message.content === 'object' &&
        !Array.isArray(message.content) &&
        (message.content as { type?: unknown }).type === 'result'
      ) {
        cleanup.onProjectedLifecycle?.({
          type: 'result',
          sessionId: entry.sessionId,
          taskId: entry.taskId,
          agentId: entry.agentId,
          seq: message.seq,
          data: message.content,
        })
      }
      // 成功压缩标记：本 active run 计数 +1（与 store 部分索引重建的单点口径一致）。
      if (
        message.contentType === 'sdk_message' &&
        message.content !== null &&
        typeof message.content === 'object' &&
        !Array.isArray(message.content) &&
        (message.content as { type?: unknown }).type === 'system' &&
        (message.content as { subtype?: unknown }).subtype === 'context_compaction'
      ) {
        entry.compactionCount = (entry.compactionCount ?? 0) + 1
      }
    },
    onRawActivity: () => {
      entry.lastRuntimeOutputAt = Date.now()
      entry.runtimeOutputCount++
    },
    onTurnStarted: (fact) => applyTurnStarted(entry, cleanup, fact),
    onTurnEnded: (fact) => applyTurnEnded(entry, cleanup, fact),
    onTerminal: (fact) => applyTerminal(entry, cleanup, fact),
    onInputConsumed: (fact: InputConsumedFact) =>
      cleanup.onInputConsumed?.(entry.sessionId, fact.inputId),
    onSubagentActivity: (fact) => applySubagentActivity(entry, cleanup, fact),
    onJobActivity: (fact) => applyJobActivity(entry, cleanup, fact),
    onControlFact: (fact, seq) => {
      // InputConsumed / JobActivityChanged 是内部事实，不进 Webapp 消息流；SubagentActivityChanged 要投影成时间线事件。
      if (fact.type !== INPUT_CONSUMED && fact.type !== JOB_ACTIVITY_CHANGED) {
        entry.buffer.broadcast({
          sessionId: entry.sessionId,
          seq,
          timestamp: Date.now(),
          event: { kind: 'control_fact', data: fact },
        })
      }
      const identity = {
        sessionId: entry.sessionId,
        taskId: entry.taskId,
        agentId: entry.agentId,
        seq,
      }
      if (fact.type === TURN_STARTED) {
        cleanup.onProjectedLifecycle?.({ type: TURN_STARTED, ...identity, fact })
      } else if (fact.type === TURN_ENDED) {
        cleanup.onProjectedLifecycle?.({ type: TURN_ENDED, ...identity, fact })
      } else if (fact.type === SESSION_TERMINATED) {
        cleanup.onProjectedLifecycle?.({ type: SESSION_TERMINATED, ...identity, fact })
      }
    },
  }
}

/** Attach the daemon's readonly projection side for either local or Worker-owned writers. */
export function attachMessageProjection(
  entry: SessionEntry,
  cleanup: BufferSinkCleanup,
): MessageProjector {
  const reader = entry.messageReader
  if (!reader) throw new Error(`session ${entry.sessionId} has no message reader`)
  const projector = new MessageProjector({
    store: reader,
    effects: createProjectionEffects(entry, cleanup),
    observedThrough: reader.maxSeq(),
  })
  entry.projector = projector
  return projector
}

/**
 * 创建 session 的 TurnSink：RuntimeOutput → store 事务 → 广播 normalized。
 *
 * 无 store 时报错（不降级纯内存——history/realtime 必须同源）。
 */
export function createBufferSink(entry: SessionEntry, cleanup: BufferSinkCleanup): TurnSink {
  const writer = entry.messageWriter
  const reader = entry.messageReader
  const runtimeType = entry.runtimeType
  let pendingContinuationPrompt: string | null = null
  // Route S（进程内）路径的 turn 编号：与 worker 路径同一分配器实现，避免两处记账漂移。
  const turnIds = new TurnIdAllocator()
  if (!writer || !reader) {
    // Defensive legacy/error path only: active production sessions always create a store.
    // Never fabricate an in-memory projector because history/realtime must remain same-source.
    return {
      onRuntimeOutput: (output) => {
        // turn 开始标记不携带消息内容，无需 store：与下面的 turn 终态一样在内存里收口状态。
        if (controlFactType(output) === TURN_STARTED) {
          applyTurnStarted(entry, cleanup, { type: TURN_STARTED, turnId: turnIds.allocate() })
          return
        }
        // 消费回执在无 store 时无处投影，直接转给 registry（driver 据此提交水位）。
        if (controlFactType(output) === INPUT_CONSUMED) {
          const inputId = (output.raw as { inputId?: unknown } | null)?.inputId
          if (typeof inputId === 'string') cleanup.onInputConsumed?.(entry.sessionId, inputId)
          return
        }
        // 子代理活跃性只驱动会话状态，不依赖 store。
        if (controlFactType(output) === SUBAGENT_ACTIVITY_CHANGED) {
          const active = (output.raw as { active?: unknown } | null)?.active === true
          applySubagentActivity(entry, cleanup, { type: SUBAGENT_ACTIVITY_CHANGED, active })
          return
        }
        // 后台命令活跃性同样只驱动会话状态。
        if (controlFactType(output) === JOB_ACTIVITY_CHANGED) {
          const active = (output.raw as { active?: unknown } | null)?.active === true
          applyJobActivity(entry, cleanup, { type: JOB_ACTIVITY_CHANGED, active })
          return
        }
        // 续跑信号无落点，忽略（该路径不支持合成续跑）。
        if (controlFactType(output) === CONTINUATION_REQUESTED) return
        console.error(`[buffer-sink] session ${entry.sessionId} has no store, rejecting output`)
      },
      onTerminal: (info) => {
        if (entry.status === 'closing') return
        if (info.status === 'error') {
          const errorInfo = { code: String(info.error.code), message: info.error.message }
          applyTerminal(entry, cleanup, {
            type: SESSION_TERMINATED,
            reason: 'dead',
            ...errorInfo,
          })
          cleanup.onSessionDead?.(entry.sessionId, errorInfo)
          return
        }
        applyTurnEnded(entry, cleanup, {
          type: TURN_ENDED,
          outcome: info.status,
          ...(info.status === 'turn-error' && info.errorMessage
            ? { errorMessage: info.errorMessage }
            : {}),
        })
      },
    }
  }
  const projector = attachMessageProjection(entry, cleanup)

  return {
    onRuntimeOutput: (output) => {
      if (entry.status === 'closing') return
      const factType = controlFactType(output)
      // 适配器宣告「turn 真正开始」：进程内路径不落事实行（与本路径不落 turn 终态事实一致），
      // 直接推进状态；worker 路径由 worker 落 TurnStarted 事实后经 projector 走同一函数。
      if (factType === TURN_STARTED) {
        applyTurnStarted(entry, cleanup, { type: TURN_STARTED, turnId: turnIds.allocate() })
        return
      }
      // 续跑信号：缓存到本轮终态，随 TurnEnded 落 continuationPrompt（不单独落库）。
      if (factType === CONTINUATION_REQUESTED) {
        const text = controlFactText(output)
        if (text !== undefined) pendingContinuationPrompt = text
        return
      }
      const rawContent = serializeRawForStore(output.raw)

      // 序列化 normalized entries
      const normalizedEntries = output.normalized.map((msg) => JSON.stringify(msg))

      // 写入 store 事务（raw + normalized 直通，不做 echo 过滤——去重由前端负责）
      const result = writer.append(
        {
          runtimeType,
          kind: 'raw',
          contentType: output.rawContentType,
          refSeq: null,
          content: rawContent,
        },
        normalizedEntries.map((content) => ({
          runtimeType,
          kind: 'normalized' as const,
          contentType: 'sdk_message',
          refSeq: null,
          content,
        })),
      )

      try {
        projector.projectThrough(result.committedThrough)
      } catch (error) {
        cleanup.onMessageStoreError?.(entry, error)
        console.error(`[buffer-sink] message projection failed for ${entry.sessionId}:`, error)
      }
    },
    onTerminal: (info) => {
      if (entry.status === 'closing') return
      if (info.status === 'error') {
        pendingContinuationPrompt = null
        // Registry 已声明有意关闭（例如 detector 先封住 session 再 cgroup.kill）时，
        // Runtime death 是关闭过程的预期副作用，不能抢先写 dead terminal 或删除 entry。
        const errorInfo = {
          code: String(info.error.code),
          message: info.error.message,
        }
        const fact = { type: SESSION_TERMINATED, reason: 'dead' as const, ...errorInfo }
        if (info.cause !== undefined) Object.assign(fact, { cause: rawValue(info.cause) })
        const normalized = JSON.stringify({ reason: fact.reason, ...errorInfo })
        try {
          const result = writer.append(
            {
              runtimeType,
              kind: 'raw',
              contentType: 'control_fact',
              refSeq: null,
              content: JSON.stringify(fact),
            },
            [
              {
                runtimeType,
                kind: 'normalized',
                contentType: SESSION_TERMINATED,
                refSeq: null,
                content: normalized,
              },
            ],
          )
          try {
            projector.projectThrough(result.committedThrough)
          } catch (projectionError) {
            cleanup.onMessageStoreError?.(entry, projectionError)
            console.error(
              `[buffer-sink] terminal message projection failed for ${entry.sessionId}:`,
              projectionError,
            )
          }
        } catch (error) {
          applyTerminal(entry, cleanup, fact)
          cleanup.onSessionDead?.(entry.sessionId, {
            code: 'MESSAGE_PROJECTION_FAILED',
            message: error instanceof Error ? error.message : String(error),
          })
          return
        }
        console.error(
          `[session-registry] session ${entry.sessionId} died: ${errorInfo.code} ${errorInfo.message}`,
        )
        cleanup.onSessionDead?.(entry.sessionId, errorInfo)
      } else {
        const fact = {
          type: TURN_ENDED,
          outcome: info.status,
          ...(info.status === 'turn-error' && info.errorMessage
            ? { errorMessage: info.errorMessage }
            : {}),
          ...(info.status === 'completed' && pendingContinuationPrompt
            ? { continuationPrompt: pendingContinuationPrompt }
            : {}),
        }
        pendingContinuationPrompt = null
        const result = writer.append(
          {
            runtimeType,
            kind: 'raw',
            contentType: 'control_fact',
            refSeq: null,
            content: JSON.stringify(fact),
          },
          [],
        )
        try {
          projector.projectThrough(result.committedThrough)
        } catch (projectionError) {
          cleanup.onMessageStoreError?.(entry, projectionError)
          console.error(
            `[buffer-sink] turn terminal message projection failed for ${entry.sessionId}:`,
            projectionError,
          )
        }
      }
    },
  }
}
