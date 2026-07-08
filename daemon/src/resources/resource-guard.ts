/**
 * ResourceGuard — 环境探测 + session scope 工厂
 *
 * 启动时探测 cgroup 环境，创建 session 级资源管控 scope。
 * 不可用时降级为 NoopResourceScope，开发环境不崩。
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CgroupResourceScope } from './cgroup-scope'
import type { FallbackReason, RuntimeCapabilities, RuntimeResourceScope } from './interface'
import { createNoopScope } from './noop-scope'
import { enableSubtreeControl, safeSessionId } from './utils'

/** 系统 cgroup v2 挂载点 */
const CGROUP_ROOT = '/sys/fs/cgroup'

/** session cgroup 默认资源限制 */
const GIB = 1024 * 1024 * 1024
const DEFAULT_LIMITS = {
  /** CPU 不设硬上限（默认无限，靠监控熔断） */
  cpuMax: 'max 100000',
  /** 内存软上限 4GB（字节） */
  memoryHigh: String(4 * GIB),
  /** 内存硬上限 8GB（字节） */
  memoryMax: String(8 * GIB),
  /** 最大进程数 */
  pidsMax: '512',
}

/** 用 process.env 控制是否显式禁用资源管控（测试/开发用） */
const EXPLICIT_DISABLE = process.env.BEECODEAI_DISABLE_RESOURCE_GUARD === '1'

export class ResourceGuard {
  private readonly delegatedRoot: string
  private _currentScope: RuntimeResourceScope | null = null
  private _isReady = false
  private _fallbackReason: FallbackReason | 'cgroup-ready' | null = null

  constructor(delegatedRoot?: string) {
    this.delegatedRoot = delegatedRoot || ''
  }

  /** 最近创建的 scope（供 factory 层使用） */
  get currentScope(): RuntimeResourceScope | null {
    return this._currentScope
  }

  /** 获取当前环境的资源管控能力声明 */
  getCapabilities(): RuntimeCapabilities {
    if (this._isReady) {
      return {
        processIsolation: 'attach-pid',
        hardKill: true,
        resourceStats: true,
      }
    }
    return {
      processIsolation: 'unsupported',
      hardKill: false,
      resourceStats: false,
    }
  }

  /** 降级原因（供 daemon/info 报告） */
  get fallbackReason(): string | null {
    return this._fallbackReason
  }

  /**
   * 探测 cgroup 环境。
   *
   * @returns 'cgroup-ready' 表示可用；否则返回降级原因
   */
  async detectEnvironment(): Promise<FallbackReason | 'cgroup-ready'> {
    // 显式禁用
    if (EXPLICIT_DISABLE) {
      this._fallbackReason = 'dev-explicit-disable'
      return this._fallbackReason
    }

    // 非 Linux
    if (process.platform !== 'linux') {
      this._fallbackReason = 'non-linux'
      return this._fallbackReason
    }

    // 确认系统是 cgroup v2（通过检查根 cgroup 的 controllers 文件）
    try {
      await readFile(join(CGROUP_ROOT, 'cgroup.controllers'), 'utf-8')
    } catch {
      this._fallbackReason = 'cgroup-v1'
      return this._fallbackReason
    }

    // 检查 delegated root 是否存在 controllers 文件（Delegate 后应有）
    try {
      await readFile(join(this.delegatedRoot, 'cgroup.controllers'), 'utf-8')
    } catch {
      this._fallbackReason = 'not-delegated'
      return this._fallbackReason
    }

    // 检查 subtree_control 是否可写（Delegate 后用户应可写）
    try {
      await writeFile(join(this.delegatedRoot, 'cgroup.subtree_control'), '')
    } catch {
      this._fallbackReason = 'not-delegated'
      return this._fallbackReason
    }

    this._fallbackReason = 'cgroup-ready'
    return this._fallbackReason
  }

  /**
   * 创建 session 资源 scope。
   *
   * 首次调用时自动启用 subtree_control（idempotent）。
   * 环境不可用时返回 NoopResourceScope。
   *
   * @param sessionId — DB sessions.id
   */
  async createScope(sessionId: string): Promise<RuntimeResourceScope> {
    // 探测环境（仅首次）
    if (this._fallbackReason === null) {
      await this.detectEnvironment()
    }

    if (this._fallbackReason !== 'cgroup-ready') {
      const scope = createNoopScope(sessionId, this._fallbackReason!)
      this._currentScope = scope
      return scope
    }

    // 启用 subtree_control（idempotent）
    if (!this._isReady) {
      try {
        await this.ensureSubtreeControl()
        this._isReady = true
      } catch {
        // controllers-unavailable → 降级 Noop
        this._fallbackReason = 'controllers-unavailable'
        const scope = createNoopScope(sessionId, this._fallbackReason)
        this._currentScope = scope
        return scope
      }
    }

    // 创建 session cgroup
    const safeId = safeSessionId(sessionId)
    const cgroupPath = join(this.delegatedRoot, `session-${safeId}`)
    await mkdir(cgroupPath)

    // 写入默认资源限制
    await this.writeDefaultLimits(cgroupPath)

    const scope = new CgroupResourceScope(cgroupPath, sessionId)
    this._currentScope = scope
    return scope
  }

  /** 启用 delegated root 的 subtree_control */
  private async ensureSubtreeControl(): Promise<void> {
    const available = await readFile(join(this.delegatedRoot, 'cgroup.controllers'), 'utf-8')
    const enable = enableSubtreeControl(available)
    if (!enable) {
      this._fallbackReason = 'controllers-unavailable'
      throw new Error('No required cgroup controllers available')
    }
    await writeFile(join(this.delegatedRoot, 'cgroup.subtree_control'), enable)
  }

  /** 写入 session cgroup 默认资源限制 */
  private async writeDefaultLimits(cgroupPath: string): Promise<void> {
    // 这些写入可能因控制器未启用而失败
    const limits: Array<[string, string]> = [
      ['cpu.max', DEFAULT_LIMITS.cpuMax],
      ['memory.high', DEFAULT_LIMITS.memoryHigh],
      ['memory.max', DEFAULT_LIMITS.memoryMax],
      ['pids.max', DEFAULT_LIMITS.pidsMax],
    ]
    let failures = 0
    for (const [file, value] of limits) {
      try {
        await writeFile(join(cgroupPath, file), value)
      } catch {
        failures++
      }
    }
    if (failures > 0) {
      console.warn(
        `[ResourceGuard] ${failures}/${limits.length} default limits failed for session cgroup ${cgroupPath}`,
      )
    }
  }
}
