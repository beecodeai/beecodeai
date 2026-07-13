/**
 * RuntimeManager — 多 Runtime 注册与路由
 *
 * 职责：
 * - 注册 IRuntime 实现（Claude、Codex 等）
 * - 按 runtime_type 路由到对应 IRuntime
 * - 提供受支持的 runtime type 列表（前端下拉选项用）
 *
 * CodexRuntime 需要 onThreadReady 回调（线程安全持久化），不在 Manager 中注册单例，
 * 由 session-lifecycle 按需创建。Manager 提供类型校验和列出支持类型的能力。
 */

import type { IRuntime } from './interface'

/** 当前已实现的 runtime 类型列表（daemon + webapp 各自维护） */
export const RUNTIME_TYPES = [
  'claude',
  'codex',
  'opencode',
  'codebuddy',
  'goose',
  'mimocode',
  'qwencode',
  'kimicode',
  'pi',
] as const
export type RuntimeType = (typeof RUNTIME_TYPES)[number]

/** 支持内置模型（无需外部 Provider）的 runtime type 集合 */
export const BUILTIN_MODEL_RUNTIME_TYPES: ReadonlySet<string> = new Set(['codebuddy'])

/** 默认 runtime type */
export const DEFAULT_RUNTIME_TYPE: RuntimeType = 'claude'

/** OpenCode 协议族 runtime types（server/handler 统一引用，不各自手写数组） */
export const OPENCODE_FAMILY_RUNTIME_TYPES = ['opencode', 'mimocode'] as const

/** 判断 runtime type 是否属于 OpenCode 协议族 */
export function isOpencodeFamily(runtimeType: string): boolean {
  return (OPENCODE_FAMILY_RUNTIME_TYPES as readonly string[]).includes(runtimeType)
}

/** runtime_type → serveCommand 映射（mimocode→mimo，其余 1:1） */
export function runtimeToServeCommand(runtimeType: string): string {
  if (runtimeType === 'mimocode') return 'mimo'
  return runtimeType
}

export class RuntimeManager {
  private readonly runtimes = new Map<string, IRuntime>()

  /**
   * 注册 Runtime 实例。
   *
   * ClaudeRuntime 等无状态 Runtime 在 daemon 启动时注册为单例。
   * CodexRuntime 等需要按 session 创建的回调型 Runtime，由调用方
   * 直接 new 实例，不经过 register()。
   */
  register(runtime: IRuntime): void {
    if (this.runtimes.has(runtime.id)) {
      throw new Error(`Runtime "${runtime.id}" is already registered`)
    }
    this.runtimes.set(runtime.id, runtime)
  }

  /** 按类型获取已注册的 Runtime 实例（可能不存在 — Codex 等按需创建） */
  getRuntime(type: string): IRuntime | undefined {
    return this.runtimes.get(type)
  }

  /** 断言 runtime type 受支持（输入不合法时抛错） */
  requireSupported(type: string): asserts type is RuntimeType {
    if (!RUNTIME_TYPES.includes(type as RuntimeType)) {
      throw new Error(`Unsupported runtime type: "${type}". Supported: ${RUNTIME_TYPES.join(', ')}`)
    }
  }

  /** 列出所有已注册的 runtime id */
  listRegistered(): string[] {
    return [...this.runtimes.keys()]
  }

  /** 列出所有受支持的 runtime type（含已实现但按需创建的） */
  listSupported(): readonly string[] {
    return RUNTIME_TYPES
  }
}

// ─── 全局单例 ───────────────────────────────────────────────────────────

let instance: RuntimeManager | undefined

export function getRuntimeManager(): RuntimeManager {
  if (!instance) {
    instance = new RuntimeManager()
  }
  return instance
}

/** 测试注入用 */
export function setRuntimeManager(mgr: RuntimeManager): void {
  instance = mgr
}

/** 测试清理用 */
export function resetRuntimeManager(): void {
  instance = undefined
}
