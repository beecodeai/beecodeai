/**
 * control-facts — 生命周期控制事实的唯一名字、读取归一化与 turn 编号。
 *
 * 命名规则（任务 43414）：**一个概念一个字符串，字符串与 TS 类型名逐字一致（Pascal）**。
 * 同一个字符串同时用作：control_fact 的 `type`、normalized 行的 `contentType`、wire 事件名。
 *
 * LEGACY_LIFECYCLE_NAMES 只用于读取改名前的历史 Message Store 行；写入端禁止使用。
 */

export const TURN_STARTED = 'TurnStarted' as const
export const TURN_ENDED = 'TurnEnded' as const
export const SESSION_TERMINATED = 'SessionTerminated' as const

export type LifecycleFactType = typeof TURN_STARTED | typeof TURN_ENDED | typeof SESSION_TERMINATED

/** normalized 行里承载生命周期终态的 contentType（与事实 type 同串）。 */
export const LIFECYCLE_CONTENT_TYPE = SESSION_TERMINATED

/**
 * 改名前的历史字符串 → 当前字符串（只读旧 store）。
 *
 * - `turn-ended`：TurnEnded 的事实 type 旧名
 * - `session-terminal`：SessionTerminated 的事实 type 旧名
 * - `session_terminated`：SessionTerminated 的 normalized contentType 旧名
 */
export const LEGACY_LIFECYCLE_NAMES: Readonly<Record<string, LifecycleFactType>> = {
  'turn-ended': TURN_ENDED,
  'session-terminal': SESSION_TERMINATED,
  session_terminated: SESSION_TERMINATED,
}

/** 把历史名字归一化到当前名字；未命中时原样返回。 */
export function canonicalLifecycleName<T>(name: T): T | LifecycleFactType {
  if (typeof name !== 'string') return name
  return LEGACY_LIFECYCLE_NAMES[name] ?? name
}

/** 归一化 control_fact 行内容里的 `type` 后返回同一对象（不修改入参）。 */
export function canonicalControlFactContent(content: unknown): unknown {
  if (content === null || typeof content !== 'object' || Array.isArray(content)) return content
  const record = content as Record<string, unknown>
  const type = record.type
  if (typeof type !== 'string') return content
  const canonical = LEGACY_LIFECYCLE_NAMES[type]
  return canonical === undefined ? content : { ...record, type: canonical }
}

/** 每个 Message Store 会话内部单调递增的 turn 编号（每代 worker 从 1 开始）。 */
export class TurnIdAllocator {
  private next = 1

  allocate(): number {
    return this.next++
  }

  /** 重启/续跑后按已知最大编号对齐，保持单调。 */
  observe(turnId: number | undefined): void {
    if (typeof turnId !== 'number' || !Number.isSafeInteger(turnId)) return
    if (turnId >= this.next) this.next = turnId + 1
  }
}
