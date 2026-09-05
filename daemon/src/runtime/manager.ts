/**
 * RuntimeManager — 多 Runtime 注册与路由
 *
 * 职责：
 * - 注册 daemon-local IRuntime 实现和 managed Worker runtime 元数据
 * - 按 runtimeType 路由到对应 IRuntime
 * - 提供受支持的 runtime type 列表（前端下拉选项用）
 *
 * Session 执行位于 Worker 的 runtime 只在这里注册元数据和版本查询，Daemon
 * 不加载它们的客户端或持有子进程。
 */

import type { IRuntime } from './interface'
import {
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from './managed-runtime-manifest'

// ─── Runtime 元数据（单一真相源）───────────────────────────────────────────
//
// 所有 runtime 的 type / 显示名称 / 内置模型支持 / 默认值 统一在此定义。
// RUNTIME_TYPES / BUILTIN_MODEL_RUNTIME_TYPES / API 的 runtimeInfos 全部从此派生。
// 新增 Runtime 只需在此加一条记录。

export interface RuntimeInfo {
  type: string
  name: string
  supportsBuiltinModels: boolean
  /** 当前正式构建是否包含 Worker adapter */
  included: boolean
  execution: 'embedded' | 'externalProduct'
  /** 当前 daemon 实例是否已成功注册该 runtime */
  registered: boolean
  availability: 'available' | 'unavailable'
  unavailableReason?: string
  /** Runtime SDK/CLI 版本号，未获取到时为 undefined */
  version?: string
}

/** Runtime 静态元数据（与实例无关，registered 由 RuntimeManager 运行时计算） */
/** 当前已实现的 runtime 类型列表（从 managed Runtime manifest 派生） */
export const RUNTIME_TYPES = MANAGED_RUNTIME_TYPES
export type RuntimeType = ManagedRuntimeType

/** 支持内置模型（无需外部 Provider）的 runtime type 集合（从 RUNTIME_METADATA 派生） */
export const BUILTIN_MODEL_RUNTIME_TYPES: ReadonlySet<string> = new Set(
  Object.entries(MANAGED_RUNTIME_MANIFEST)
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

/** runtimeType → serveCommand 映射（mimocode→mimo，其余 1:1） */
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
   * 仅 daemon-local Runtime 在 daemon 启动时注册实例；managed Worker
   * Runtime 使用 registerManaged()。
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

  /** 按类型获取已注册的 daemon-local Runtime 实例。 */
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
    const versions = new Map<string, { version?: string; unavailableReason?: string }>(
      await Promise.all(
        versionLoaders.map(async ([type, getVersion]) => {
          if (!getVersion) return [type, {}] as const
          try {
            return [type, { version: await getVersion() }] as const
          } catch (error) {
            return [
              type,
              { unavailableReason: error instanceof Error ? error.message : String(error) },
            ] as const
          }
        }),
      ),
    )
    return Object.entries(MANAGED_RUNTIME_MANIFEST).map(([type, info]) => {
      const isRegistered = registered.has(type)
      const versionResult = versions.get(type)
      const version = versionResult?.version
      const available = info.included && isRegistered && version !== undefined
      return {
        type,
        name: info.name,
        supportsBuiltinModels: info.supportsBuiltinModels,
        included: info.included,
        deliveryLevel: info.deliveryLevel,
        execution: info.execution,
        registered: isRegistered,
        availability: available ? ('available' as const) : ('unavailable' as const),
        unavailableReason: available
          ? undefined
          : !info.included
            ? 'Runtime adapter is not included in this build'
            : !isRegistered
              ? 'Runtime adapter failed to register'
              : versionResult?.unavailableReason
                ? versionResult.unavailableReason
                : info.execution === 'externalProduct'
                  ? `${info.command} is not installed or could not be started`
                  : 'Runtime is unavailable',
        version,
      }
    })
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
