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

// ─── Runtime 元数据（单一真相源）───────────────────────────────────────────
//
// 所有 runtime 的 type / 显示名称 / 内置模型支持 / 默认值 统一在此定义。
// RUNTIME_TYPES / BUILTIN_MODEL_RUNTIME_TYPES / API 的 runtimeInfos 全部从此派生。
// 新增 Runtime 只需在此加一条记录。

export interface RuntimeInfo {
  type: string
  name: string
  supportsBuiltinModels: boolean
  /** 当前 daemon 实例是否已成功注册该 runtime */
  registered: boolean
  /** Runtime SDK/CLI 版本号，未获取到时为 undefined */
  version?: string
}

/** Runtime 静态元数据（与实例无关，registered 由 RuntimeManager 运行时计算） */
interface RuntimeMeta {
  name: string
  supportsBuiltinModels: boolean
}

const RUNTIME_METADATA: Record<string, RuntimeMeta> = {
  claude: { name: 'Claude Code', supportsBuiltinModels: false },
  codex: { name: 'Codex', supportsBuiltinModels: false },
  opencode: { name: 'OpenCode', supportsBuiltinModels: false },
  codebuddy: { name: 'CodeBuddy', supportsBuiltinModels: true },
  goose: { name: 'Goose', supportsBuiltinModels: false },
  mimocode: { name: 'MiMo Code', supportsBuiltinModels: false },
  qwencode: { name: 'Qwen Code', supportsBuiltinModels: false },
  kimicode: { name: 'Kimi Code', supportsBuiltinModels: false },
  pi: { name: 'Pi', supportsBuiltinModels: false },
}

/** 当前已实现的 runtime 类型列表（从 RUNTIME_METADATA 派生） */
export const RUNTIME_TYPES = Object.keys(RUNTIME_METADATA) as string[]
export type RuntimeType = (typeof RUNTIME_TYPES)[number]

/** 支持内置模型（无需外部 Provider）的 runtime type 集合（从 RUNTIME_METADATA 派生） */
export const BUILTIN_MODEL_RUNTIME_TYPES: ReadonlySet<string> = new Set(
  Object.entries(RUNTIME_METADATA)
    .filter(([, m]) => m.supportsBuiltinModels)
    .map(([t]) => t),
)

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
  private readonly managedRuntimes = new Map<
    string,
    (() => Promise<string | undefined>) | undefined
  >()

  /**
   * 注册 Runtime 实例。
   *
   * ClaudeRuntime 等无状态 Runtime 在 daemon 启动时注册为单例。
   * CodexRuntime 等需要按 session 创建的回调型 Runtime，由调用方
   * 直接 new 实例，不经过 register()。
   */
  register(runtime: IRuntime): void {
    if (this.runtimes.has(runtime.id) || this.managedRuntimes.has(runtime.id)) {
      throw new Error(`Runtime "${runtime.id}" is already registered`)
    }
    this.runtimes.set(runtime.id, runtime)
  }

  /** Register a runtime whose execution implementation lives only in a managed Worker. */
  registerManaged(type: string, getVersion?: () => Promise<string | undefined>): void {
    this.requireSupported(type)
    if (this.runtimes.has(type) || this.managedRuntimes.has(type)) {
      throw new Error(`Runtime "${type}" is already registered`)
    }
    this.managedRuntimes.set(type, getVersion)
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
    return [...this.runtimes.keys(), ...this.managedRuntimes.keys()]
  }

  /** 列出所有受支持的 runtime type（含已实现但按需创建的） */
  listSupported(): readonly string[] {
    return RUNTIME_TYPES
  }

  /** 列出所有 runtime 元数据（含是否已注册和版本号） */
  async listRuntimeInfos(): Promise<RuntimeInfo[]> {
    const registered = new Set(this.listRegistered())
    // 并行获取所有已注册 runtime 的版本号
    const versionLoaders: Array<
      readonly [string, (() => Promise<string | undefined>) | undefined]
    > = [
      ...[...this.runtimes.entries()].map(
        ([type, runtime]) => [type, runtime.getVersion?.bind(runtime)] as const,
      ),
      ...this.managedRuntimes.entries(),
    ]
    const versions = new Map(
      await Promise.all(
        versionLoaders.map(async ([type, getVersion]) => {
          if (!getVersion) return [type, undefined] as const
          try {
            return [type, await getVersion()] as const
          } catch {
            return [type, undefined] as const
          }
        }),
      ),
    )
    return Object.entries(RUNTIME_METADATA).map(([type, info]) => ({
      type,
      ...info,
      registered: registered.has(type),
      version: versions.get(type),
    }))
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
