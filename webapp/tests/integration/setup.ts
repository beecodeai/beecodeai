/**
 * 集成测试启动钩子。
 *
 * chat-store / agent-client 内部读写 localStorage（DAEMON_URL / BYPASS_PERMISSIONS），
 * 在 node 环境下需要提供最小可用的 localStorage 实现，否则 init/loadProviderConfig 会抛错。
 *
 * 这是测试基础设施而非生产代码 —— 仅供 vitest.integration.config.ts 使用。
 */
class MemoryStorage {
  private store = new Map<string, string>()
  get length() {
    return this.store.size
  }
  getItem(key: string): string | null {
    return this.store.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.store.set(key, String(value))
  }
  removeItem(key: string): void {
    this.store.delete(key)
  }
  clear(): void {
    this.store.clear()
  }
  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null
  }
}

const g = globalThis as unknown as { localStorage?: Storage }
if (!g.localStorage) {
  g.localStorage = new MemoryStorage() as unknown as Storage
}
