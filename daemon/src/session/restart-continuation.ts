/**
 * restart-continuation — daemon 重启后是否需要自动续跑被中断的 turn。
 *
 * 判定只读 Message Store 已提交的 raw control_fact：
 *   TurnStarted / InputConsumed / TurnEnded / SessionTerminated。
 * 规则（任务 43964 提案 3.3，v12 起为防遮蔽的扫描版）：
 *   A. 最后一条终态之后又开了新一代：该代存在未收口 turn 则续跑；
 *   B. 从新到旧扫描每一条 daemon_shutdown 终态：它关闭时正在跑（closeInfo.status=turn_running）
 *      或它那一代存在未收口输入，且它之后没有出现过任何 TurnEnded（中断未被恢复后的
 *      turn 收口）→ 续跑。B 覆盖被后续终态遮蔽的中断（双重优雅停机、恢复期 OOM、
 *      续跑提示已写但 InputConsumed 未落）；
 *   C. 完全没有终态（硬崩溃）：最后一代存在未收口 turn 则续跑。
 * 其它终态原因（dead / manual / idle_timeout 等）不单独触发续跑。
 */
import { existsSync } from 'node:fs'

import { sessionStorePath } from '../services/task-paths'
import { INPUT_CONSUMED, SESSION_TERMINATED, TURN_ENDED, TURN_STARTED } from './control-facts'
import { SessionMessageReader } from './message-store/sqlite-store'
import type { SessionMessage } from './message-store/types'

/**
 * 注入给 Agent 的合成续跑提示。它是运行时合成输入，不是系统提示词。
 * 明确要求先自检、从中断处继续、不重复、不重来，用来压低至少一次执行的重复面。
 */
export const RESTART_CONTINUATION_PROMPT =
  '系统提示：本机的接入器（执行进程）重启中断了你上一轮的工作。请先检查当前工作目录、代码改动和已有进展，判断中断点；不要重新执行上一轮被中断的命令或操作，先核实它是否已经生效，已生效就只补做剩余步骤。然后从中断处继续完成当前任务，不要重复已经完成的步骤，也不要重新开始。继续后按系统提示词的要求推进并汇报进展。'

interface RawLifecycleFact {
  seq: number
  type: string
  reason?: string
  closeCause?: string
  closeStatus?: string
  notice?: string
  interrupted?: boolean
  /** InputConsumed 的输入标识：evt:<maxEventId>（真实事件批）或 syn:<n>（本机合成批）。 */
  inputId?: string
}

const RESOURCE_KILL_CAUSES = new Set(['resource_killed', 'stalled'])

/**
 * 终态控制事实携带的熔断诊断：
 * - worker 正常关闭路径写在 `details.notice`；
 * - worker 异常退出的兜底路径写在顶层 `notice`。
 *
 * 只读控制事实本身，不读 normalized 展示投影。
 */
export function terminalNotice(content: unknown): string | null {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) return null
  const record = content as Record<string, unknown>
  const details =
    record.details !== null && typeof record.details === 'object' && !Array.isArray(record.details)
      ? (record.details as Record<string, unknown>)
      : undefined
  for (const candidate of [record.notice, details?.notice]) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) return candidate
  }
  return null
}

/**
 * 旧 Daemon 写进 Message Store 的 closeInfo.status 是横线值；读取时归一成当前 snake 值。
 *
 * 旧的 `turn-running` 同时覆盖两种情况：关闭时 turn 在跑，或旧版本把「turn 已结束、
 * 后台命令/子代理在跑」也撑成了 turn-running。迁移期统一按旧行为续跑一次，接受这次
 * 多余续跑；要精确区分得读旧事实里的 TurnEnded.interrupted，成本更高，不做。
 */
function normalizeCloseStatus(status: string): string {
  if (status === 'turn-running') return 'turn_running'
  if (status === 'turn-error') return 'turn_error'
  return status
}

function isResourceKill(fact: RawLifecycleFact): boolean {
  return fact.closeCause !== undefined && RESOURCE_KILL_CAUSES.has(fact.closeCause)
}

/**
 * 生命周期判定与 notice 都只消费 raw `control_fact`（durable 事实）；
 * normalized 行是给界面的事件投影，不参与恢复判定。
 */
function readRawLifecycleFacts(messages: readonly SessionMessage[]): RawLifecycleFact[] {
  const facts: RawLifecycleFact[] = []
  for (const message of messages) {
    if (message.kind !== 'raw' || message.contentType !== 'control_fact') continue
    const content = message.content
    if (content === null || typeof content !== 'object' || Array.isArray(content)) continue
    // sqlite-store.rowToSessionMessage 只 JSON.parse，不改变 content 结构。
    const record = content as Record<string, unknown>
    const type = record.type
    if (
      type !== TURN_STARTED &&
      type !== TURN_ENDED &&
      type !== INPUT_CONSUMED &&
      type !== SESSION_TERMINATED
    )
      continue
    const closeInfo =
      record.closeInfo !== null &&
      typeof record.closeInfo === 'object' &&
      !Array.isArray(record.closeInfo)
        ? (record.closeInfo as Record<string, unknown>)
        : undefined
    const details =
      record.details !== null &&
      typeof record.details === 'object' &&
      !Array.isArray(record.details)
        ? (record.details as Record<string, unknown>)
        : undefined
    const closeCause =
      typeof record.closeCause === 'string'
        ? record.closeCause
        : typeof closeInfo?.closeCause === 'string'
          ? closeInfo.closeCause
          : typeof details?.closeCause === 'string'
            ? details.closeCause
            : undefined
    const notice = terminalNotice(record)
    facts.push({
      seq: message.seq,
      type,
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      ...(closeCause === undefined ? {} : { closeCause }),
      ...(typeof closeInfo?.status === 'string'
        ? { closeStatus: normalizeCloseStatus(closeInfo.status) }
        : {}),
      ...(notice === null ? {} : { notice }),
      ...(record.interrupted === true ? { interrupted: true } : {}),
      ...(typeof record.inputId === 'string' ? { inputId: record.inputId } : {}),
    })
  }
  return facts
}

/**
 * 该段是否存在未收口的 turn：最后一条 TurnStarted 或 InputConsumed 晚于最后一条 TurnEnded。
 * InputConsumed 与 TurnStarted 并列，用来覆盖 qwencode 受理即回执、turn 边界还没落库的窗口。
 */
function isOpen(segment: readonly RawLifecycleFact[]): boolean {
  let lastEnded = -1
  let lastStarted = -1
  for (const fact of segment) {
    if (fact.type === TURN_ENDED) lastEnded = fact.seq
    else if (fact.type === TURN_STARTED || fact.type === INPUT_CONSUMED) lastStarted = fact.seq
  }
  return lastStarted > lastEnded
}

/** 判定该会话上一代是否被 daemon 重启中断、恢复后需要续跑。 */
export function shouldContinueFromFacts(messages: readonly SessionMessage[]): boolean {
  const facts = readRawLifecycleFacts(messages)
  const terminals = facts.filter((fact) => fact.type === SESSION_TERMINATED)
  const lastTerminal = terminals[terminals.length - 1]

  // A. 最后一条终态之后又开了新一代：该代存在未收口 turn 就续跑。
  if (lastTerminal) {
    const afterTerminal = facts.filter((fact) => fact.seq > lastTerminal.seq)
    if (afterTerminal.length > 0 && isOpen(afterTerminal)) return true
  } else {
    // C. 没有终态（硬崩溃）：最后一代存在未收口 turn 就续跑。
    return isOpen(facts)
  }

  // B. 从新到旧找被 daemon 重启中断、且之后没有被任何 TurnEnded 收口的 turn。
  //    只看最后一条终态会漏掉「恢复过程中再次被重启」这类被后续终态遮蔽的中断。
  for (let index = terminals.length - 1; index >= 0; index -= 1) {
    const terminal = terminals[index]
    if (terminal.reason !== 'closed' || terminal.closeCause !== 'daemon_shutdown') continue
    const previousTerminal = terminals[index - 1]
    const generation = facts.filter(
      (fact) =>
        (previousTerminal === undefined || fact.seq > previousTerminal.seq) &&
        fact.seq <= terminal.seq,
    )
    const interrupted = terminal.closeStatus === 'turn_running' || isOpen(generation)
    if (!interrupted) continue
    // 只要之后出现过任何 TurnEnded，就说明这次中断已被一轮（恢复后的）turn 收口。
    const closedAfter = facts.some((fact) => fact.type === TURN_ENDED && fact.seq > terminal.seq)
    if (!closedAfter) return true
  }
  return false
}

/**
 * 资源熔断 / 停滞终止后，是否应该由 Daemon 本地自动重启同一会话。
 *
 * 条件：
 * - 最后一条终态是 SessionTerminated，closeCause 是 resource_killed / stalled，带 notice；
 * - 那一代有在途回合，或最后一个 TurnEnded 是 interrupted（被熔断打断）；
 * - 完成一轮之前只自动重启 1 次：从尾部向前扫，遇到第一个正常 TurnEnded，或
 *   一批真实任务事件输入（InputConsumed 的 inputId 非 syn:）时停止；途中已经
 *   出现过 1 条资源熔断终态就返回 false。真实事件批代表新一段外部工作，自动
 *   重启预算重新计算；合成提醒是本机自己投的，不作为分界，否则恢复会重置自身预算。
 *
 * notice 从同一条控制事实读取（顶层 notice 或 details.notice），不读 normalized 投影。
 * 读失败在调用方按“不恢复”处理。
 */
export function shouldRecoverResourceKillFromFacts(messages: readonly SessionMessage[]): boolean {
  const facts = readRawLifecycleFacts(messages)
  const terminals = facts.filter((fact) => fact.type === SESSION_TERMINATED)
  const last = terminals[terminals.length - 1]
  if (!last || !isResourceKill(last)) return false
  if (!last.notice) return false

  const previousTerminal = terminals[terminals.length - 2]
  const generation = facts.filter(
    (fact) =>
      (previousTerminal === undefined || fact.seq > previousTerminal.seq) && fact.seq < last.seq,
  )
  const lastEnded = [...generation].reverse().find((fact) => fact.type === TURN_ENDED)
  const interrupted =
    last.closeStatus === 'turn_running' || isOpen(generation) || lastEnded?.interrupted === true
  if (!interrupted) return false

  let resourceTerminals = 0
  for (let index = facts.length - 1; index >= 0; index -= 1) {
    const fact = facts[index]
    // 新的真实任务事件批开启了新一段工作，之前的熔断属于上一段，预算重新计算。
    // 只有本机合成提醒（syn:）不作为分界：它是自动重启自己投的，算进去会循环。
    if (
      fact.type === INPUT_CONSUMED &&
      fact.inputId !== undefined &&
      !fact.inputId.startsWith('syn:')
    )
      break
    if (fact.type === TURN_ENDED && fact.interrupted !== true) break
    if (fact.type !== SESSION_TERMINATED) continue
    if (!isResourceKill(fact)) break
    resourceTerminals += 1
  }
  return resourceTerminals <= 1
}

/** 读本机 Message Store 判断该会话是否应自动重启；读失败按不恢复处理。 */
export function shouldRecoverResourceKill(sessionId: number, taskId: number): boolean {
  const storePath = sessionStorePath(taskId, sessionId)
  if (!existsSync(storePath)) return false
  let reader: SessionMessageReader | undefined
  try {
    reader = new SessionMessageReader(sessionId, storePath)
    return shouldRecoverResourceKillFromFacts(reader.listControlFacts(0))
  } catch (error) {
    console.error(`[recovery] resource kill classification failed for ${sessionId}:`, error)
    return false
  } finally {
    reader?.close()
  }
}
