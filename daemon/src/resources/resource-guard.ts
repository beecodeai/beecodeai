/**
 * ResourceGuard — 环境探测 + session scope 工厂
 *
 * 启动时探测 cgroup 环境，创建 session 级资源管控 scope。
 * 不可用时降级为 NoopResourceScope，开发环境不崩。
 *
 * 资源限额采用百分比配置，运行时按本机 /proc/meminfo + nproc 换算为绝对值。
 * - daemon 级：CPUQuota=70%, MemoryHigh=50%, MemoryMax=60%
 * - per-session 级：CPU=daemon×50%, Memory=daemon×30%
 */

import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getDaemonCpuQuotaPercent,
  getDaemonMemoryHighPercent,
  getDaemonMemoryMaxPercent,
  getSessionCpuQuotaOfDaemonPercent,
  getSessionMemoryHighOfDaemonPercent,
  getSessionMemoryMaxOfDaemonPercent,
} from '../env-config'
import { CgroupResourceScope } from './cgroup-scope'
import type { FallbackReason, RuntimeCapabilities, RuntimeResourceScope } from './interface'
import { createNoopScope } from './noop-scope'
import { computeCpuMax, computeMemoryBytes, getSystemInfo } from './system-info'
import { enableSubtreeControl, safeSessionId } from './utils'

/** 系统 cgroup v2 挂载点 */
const CGROUP_ROOT = '/sys/fs/cgroup'

/** per-session pids 硬上限（固定护栏，非百分比） */
const PIDS_MAX = '512'

/** 用 process.env 控制是否显式禁用资源管控（测试/开发用） */
const EXPLICIT_DISABLE = process.env.BEECODEAI_DISABLE_RESOURCE_GUARD === '1'

export class ResourceGuard {
  private readonly delegatedRoot: string
  private readonly _scopes = new Map<string, RuntimeResourceScope>()
  private _isReady = false
  private _fallbackReason: FallbackReason | 'cgroup-ready' | null = null

  constructor(delegatedRoot?: string) {
    this.delegatedRoot = delegatedRoot || ''
  }

  /** delegated root cgroup 路径（供 monitor 读 daemon 级 PSI） */
  get daemonCgroupPath(): string {
    return this.delegatedRoot
  }

  /** 最近创建的 scope（供 factory 层向后兼容） */
  get currentScope(): RuntimeResourceScope | null {
    const entries = [...this._scopes.values()]
    return entries.length > 0 ? entries[entries.length - 1] : null
  }

  /** 当前活跃 scope 数量 */
  get activeScopeCount(): number {
    return this._scopes.size
  }

  /** 获取指定 session 的 scope */
  getScope(sessionId: string): RuntimeResourceScope | undefined {
    return this._scopes.get(sessionId)
  }

  /** 列出所有活跃 scope */
  listActiveScopes(): RuntimeResourceScope[] {
    return [...this._scopes.values()]
  }

  /** 注销 scope（session 关闭时调用） */
  unregisterScope(sessionId: string): void {
    this._scopes.delete(sessionId)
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
    // 幂等：已存在 scope 时先检查 alive，stale 则移除重新创建
    const existing = this._scopes.get(sessionId)
    if (existing) {
      if (await existing.isAlive()) {
        return existing
      }
      this._scopes.delete(sessionId)
    }

    // 探测环境（仅首次）
    if (this._fallbackReason === null) {
      await this.detectEnvironment()
    }

    if (this._fallbackReason !== 'cgroup-ready') {
      const scope = createNoopScope(sessionId, this._fallbackReason!)
      this._scopes.set(sessionId, scope)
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
        this._scopes.set(sessionId, scope)
        return scope
      }
    }

    // 创建 session cgroup
    const safeId = safeSessionId(sessionId)
    const cgroupPath = join(this.delegatedRoot, `session-${safeId}`)
    // 处理目录已存在的情况：daemon 崩溃恢复时 cgroup 目录残留
    // （close() 未执行），导致 mkdir 抛 EEXIST。先尝试 rmdir（仅当空目录时成功），
    // 再 mkdir。rmdir 失败则复用已有目录（可能是同一 session 重入）。
    try {
      await rmdir(cgroupPath)
    } catch {
      // 目录非空或不存在 → 忽略
    }
    try {
      await mkdir(cgroupPath)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      // 目录已存在且非空（session 重入）→ 复用
      console.warn(`[ResourceGuard] reusing existing cgroup: ${cgroupPath}`)
    }

    // 写入默认资源限制
    await this.writeDefaultLimits(cgroupPath)

    const scope = new CgroupResourceScope(cgroupPath, sessionId)
    this._scopes.set(sessionId, scope)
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

  /**
   * 写入 session cgroup 默认资源限制（百分比 → 运行时换算）。
   *
   * 换算逻辑：
   * - CPU: daemon CPUQuota% × session% → cpu.max quota/period
   * - 内存: 物理内存 × daemon% × session% → memory.high/max 字节
   * - pids: 固定 512
   * - oom.group: 1（整组干净杀）
   */
  private async writeDefaultLimits(cgroupPath: string): Promise<void> {
    const sysInfo = await getSystemInfo()

    // daemon 级百分比
    const daemonCpuPercent = getDaemonCpuQuotaPercent()
    const daemonMemHighPercent = getDaemonMemoryHighPercent()
    const daemonMemMaxPercent = getDaemonMemoryMaxPercent()

    // per-session 占 daemon 的百分比
    const sessionCpuPercent = getSessionCpuQuotaOfDaemonPercent()
    const sessionMemHighPercent = getSessionMemoryHighOfDaemonPercent()
    const sessionMemMaxPercent = getSessionMemoryMaxOfDaemonPercent()

    // 换算为绝对值
    // CPU: daemon 的 CPUQuota% 的 session%
    const effectiveCpuPercent = (daemonCpuPercent * sessionCpuPercent) / 100
    const cpuMax = computeCpuMax(effectiveCpuPercent, sysInfo.cpuCores)

    // 内存: 物理内存 × daemon% × session%
    const effectiveMemHighPercent = (daemonMemHighPercent * sessionMemHighPercent) / 100
    const effectiveMemMaxPercent = (daemonMemMaxPercent * sessionMemMaxPercent) / 100
    const memoryHigh = computeMemoryBytes(effectiveMemHighPercent, sysInfo.memTotalBytes)
    const memoryMax = computeMemoryBytes(effectiveMemMaxPercent, sysInfo.memTotalBytes)

    const limits: Array<[string, string]> = [
      ['cpu.max', cpuMax],
      ['memory.high', memoryHigh],
      ['memory.max', memoryMax],
      ['pids.max', PIDS_MAX],
      ['memory.oom.group', '1'],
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
