export type AccessChangeListener = (userIds: readonly number[]) => void

/**
 * 进程内广播：某个写路径提交后，通知「哪些用户的访问权限可能已收窄」。
 * WS 层只做一件事——命中该 userId 的连接直接 close(4003)，由 App 重连后按新权限重新订阅。
 * V1 单 Server 实例，与 HumanSessionRevocations 同一约束，不做跨实例可靠投递。
 */
export class AccessChanges {
  private readonly listeners = new Set<AccessChangeListener>()

  subscribe(listener: AccessChangeListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  publish(userIds: readonly number[]): void {
    if (userIds.length === 0) return
    for (const listener of this.listeners) listener(userIds)
  }
}
