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
import { clearOpenCodeAvailabilityCache } from './opencode/product'
import { isRuntimeInstalled } from './presence'

// ─── Runtime 元数据（单一真相源）───────────────────────────────────────────
//
// 所有 runtime 的 type / 内置模型支持 / 默认值 统一在此定义（展示名只在 Server 侧维护）。
// RUNTIME_TYPES / BUILTIN_MODEL_RUNTIME_TYPES / API 的 runtimeInfos 全部从此派生。
// 新增 Runtime 只需在此加一条记录。

export interface RuntimeInfo {
  type: string
  supportsBuiltinModels: boolean
  /** 当前正式构建是否包含 Worker adapter */
  included: boolean
  deliveryLevel: 'required' | 'bestEffort'
  execution: 'embedded' | 'externalProduct'
  /** 当前 daemon 实例是否已成功注册该 runtime */
  registered: boolean
  availability: 'available' | 'unavailable'
  /** 本机平台能否运行该引擎（与是否安装无关）；由 handler 用 installer.isSupported 填。 */
  supported?: boolean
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

/** 版本探测结果的缓存时长；runtimeInfo 会被 App 高频轮询，不能每次都起探测进程。 */
const VERSION_CACHE_TTL_MS = 60_000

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
  private readonly versionCache = new Map<
    string,
    { at: number; result: { version?: string; unavailableReason?: string } }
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

  /** 安装完成后调用，让下一次 runtimeInfo 重新探测版本。 */
  invalidateVersions(): void {
    this.versionCache.clear()
    clearOpenCodeAvailabilityCache()
  }

  /** 带 TTL 缓存地并行加载各 runtime 版本；缓存仅存结果，注册态每次实时计算。 */
  private async loadVersions(
    loaders: ReadonlyArray<readonly [string, (() => Promise<string | undefined>) | undefined]>,
  ): Promise<Map<string, { version?: string; unavailableReason?: string }>> {
    const result = new Map<string, { version?: string; unavailableReason?: string }>()
    await Promise.all(
      loaders.map(async ([type, getVersion]) => {
        const cached = this.versionCache.get(type)
        if (cached && Date.now() - cached.at < VERSION_CACHE_TTL_MS) {
          result.set(type, cached.result)
          return
        }
        let entry: { version?: string; unavailableReason?: string }
        if (!getVersion) {
          entry = {}
        } else {
          try {
            entry = { version: await getVersion() }
          } catch (error) {
            entry = { unavailableReason: error instanceof Error ? error.message : String(error) }
          }
        }
        this.versionCache.set(type, { at: Date.now(), result: entry })
        result.set(type, entry)
      }),
    )
    return result
  }

  /**
   * status 视图：只按"是否安装"判定可用性。
   *
   * 不探测版本、不联网、不起子进程；searchPath 由调用方从登录环境算好传入，
   * 保证和 worker 启动用的是同一份 PATH。只返回构建包含且已注册的 runtime，
   * 平台支持与否由 handler 用 installer.isSupported 过滤。
   */
  listInstalledInfos(searchPath: string): RuntimeInfo[] {
    const registered = new Set(this.listRegistered())
    return Object.entries(MANAGED_RUNTIME_MANIFEST)
      .filter(([type, info]) => info.included && registered.has(type))
      .map(([type, info]) => {
        const installed = isRuntimeInstalled(type as ManagedRuntimeType, { searchPath })
        return {
          type,
          supportsBuiltinModels: info.supportsBuiltinModels,
          included: info.included,
          deliveryLevel: info.deliveryLevel,
          execution: info.execution,
          registered: true,
          availability: installed ? ('available' as const) : ('unavailable' as const),
          unavailableReason: installed ? undefined : '未安装',
        }
      })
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
    const versions = await this.loadVersions(versionLoaders)
    return Object.entries(MANAGED_RUNTIME_MANIFEST).map(([type, info]) => {
      const isRegistered = registered.has(type)
      const versionResult = versions.get(type)
      const version = versionResult?.version
      const available = info.included && isRegistered && version !== undefined
      return {
        type,
        supportsBuiltinModels: info.supportsBuiltinModels,
        included: info.included,
        deliveryLevel: info.deliveryLevel,
        execution: info.execution,
        registered: isRegistered,
        availability: available ? ('available' as const) : ('unavailable' as const),
        unavailableReason: available
          ? undefined
          : !info.included
            ? '此版本未包含该 Runtime 适配器'
            : !isRegistered
              ? 'Runtime 适配器注册失败'
              : versionResult?.unavailableReason
                ? versionResult.unavailableReason
                : info.execution === 'externalProduct'
                  ? `${info.command} 未安装或无法启动`
                  : 'Runtime 不可用',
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

/** 测试清理用 */
export function resetRuntimeManager(): void {
  instance = undefined
}
