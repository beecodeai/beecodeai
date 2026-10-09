/**
 * restart-continuation — daemon 重启后是否需要自动续跑被中断的 turn。
 *
 * 判定只读 Message Store 已提交的 raw control_fact：
 *   TurnStarted / InputConsumed / TurnEnded / SessionTerminated。
 * 规则（任务 43964 提案 3.3，v12 起为防遮蔽的扫描版）：
 *   A. 最后一条终态之后又开了新一代：该代存在未收口 turn 则续跑；
 *   B. 从新到旧扫描每一条 daemon_shutdown 终态：它关闭时正在跑（closeInfo.status=turn-running）
 *      或它那一代存在未收口输入，且它之后没有出现过任何 TurnEnded（中断未被恢复后的
 *      turn 收口）→ 续跑。B 覆盖被后续终态遮蔽的中断（双重优雅停机、恢复期 OOM、
 *      续跑提示已写但 InputConsumed 未落）；
 *   C. 完全没有终态（硬崩溃）：最后一代存在未收口 turn 则续跑。
 * 其它终态原因（dead / manual / idle_timeout 等）不单独触发续跑。
 */
import {
  canonicalControlFactContent,
  INPUT_CONSUMED,
  SESSION_TERMINATED,
  TURN_ENDED,
  TURN_STARTED,
} from './control-facts'
import type { SessionMessage } from './message-store/types'

/**
 * 注入给 Agent 的合成续跑提示。它是运行时合成输入，不是系统提示词。
 * 明确要求先自检、从中断处继续、不重复、不重来，用来压低至少一次执行的重复面。
 */
export const RESTART_CONTINUATION_PROMPT =
  '系统提示：本机的 Daemon（执行进程）重启中断了你上一轮的工作。请先检查当前工作目录、代码改动和已有进展，判断中断点，然后从中断处继续完成当前任务；不要重复已经完成的步骤，也不要重新开始。继续后按系统提示词的要求推进并汇报进展。'

interface RawLifecycleFact {
  seq: number
  type: string
  reason?: string
  closeCause?: string
  closeStatus?: string
}

/**
 * 判定入参口径：只消费 raw `control_fact` 行（contentType === 'control_fact'），
 * 其它 raw 行（如 user_prompt）与 normalized 行一概不参与；匹配 type 前先做 legacy
 * 事实名归一化（canonicalControlFactContent），与 message-projector 保持一致。
 */
function readRawLifecycleFacts(messages: readonly SessionMessage[]): RawLifecycleFact[] {
  const facts: RawLifecycleFact[] = []
  for (const message of messages) {
    if (message.kind !== 'raw' || message.contentType !== 'control_fact') continue
    const content = message.content
    if (content === null || typeof content !== 'object' || Array.isArray(content)) continue
    // 读路径不做 legacy 归一化（sqlite-store.rowToSessionMessage 只 JSON.parse）；
    // 旧 store 的事实 type 可能是 turn-ended / session-terminal，先归一化再匹配。
    const record = canonicalControlFactContent(content) as Record<string, unknown>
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
    facts.push({
      seq: message.seq,
      type,
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
      ...(typeof closeInfo?.closeCause === 'string' ? { closeCause: closeInfo.closeCause } : {}),
      ...(typeof closeInfo?.status === 'string' ? { closeStatus: closeInfo.status } : {}),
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
    const interrupted = terminal.closeStatus === 'turn-running' || isOpen(generation)
    if (!interrupted) continue
    // 只要之后出现过任何 TurnEnded，就说明这次中断已被一轮（恢复后的）turn 收口。
    const closedAfter = facts.some((fact) => fact.type === TURN_ENDED && fact.seq > terminal.seq)
    if (!closedAfter) return true
  }
  return false
}
