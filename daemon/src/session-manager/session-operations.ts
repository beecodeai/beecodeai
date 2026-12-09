/**
 * 会话操作的串行化与结果时限。
 *
 * 同一个 session 的写操作按提交顺序串行（operation lane），避免并发 ensure/stop/close 交叉；
 * 对外 RPC 的结果超过 operationDeadlineMs 就以 OutcomeUnknown 返回，让调用方按「结果未知」重试，
 * 不把长尾等待转成一次假失败。
 */

import { RpcError } from '../errors'

export class SessionOperations {
  private readonly lanes = new Map<number, Promise<void>>()

  constructor(readonly deadlineMs: number) {}

  runInOperationLane<T>(sessionId: number, operation: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(sessionId)
    const result = previous ? previous.then(operation) : operation()
    const settled = result.then(
      () => undefined,
      () => undefined,
    )
    this.lanes.set(sessionId, settled)
    void settled.finally(() => {
      if (this.lanes.get(sessionId) === settled) this.lanes.delete(sessionId)
    })
    return result
  }

  async withOutcomeDeadline<T>(operation: Promise<T>, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        operation,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new RpcError('OutcomeUnknown', `${label}：执行结果未知`)),
            this.deadlineMs,
          )
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
