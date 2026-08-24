/**
 * ResourceGuard — 环境探测 + session scope 工厂
 *
 * 启动时探测 cgroup 环境，创建 session 级资源管控 scope。
 * Linux 使用 cgroup v2，macOS 使用 PGID ownership scope，Windows 使用 native host Job
 * ownership scope；不可用时降级为 NoopResourceScope。
 *
 * 资源限额采用百分比配置，运行时按本机 /proc/meminfo + nproc 换算为绝对值。
 * - daemon 级：CPUQuota=80%, MemoryHigh=70%, MemoryMax=80%
 * - per-session 级：CPU=daemon×50%, Memory=daemon×30%
 */

import type { Dirent } from 'node:fs'
import { mkdir, readdir, readFile, rmdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  getCgroupPidsMax,
  getDaemonCpuQuotaPercent,
  getDaemonMemoryHighPercent,
  getDaemonMemoryMaxPercent,
  getHeavyQuotaOfDaemonPercent,
  getSessionCpuQuotaOfDaemonPercent,
  getSessionMemoryHighOfDaemonPercent,
  getSessionMemoryMaxOfDaemonPercent,
} from '../env-config'
import { CgroupResourceScope } from './cgroup-scope'
import type { FallbackReason, RuntimeCapabilities, RuntimeResourceScope } from './interface'
import { createNoopScope } from './noop-scope'
import { ProcessGroupResourceScope } from './process-group-scope'
import { computeCpuMax, computeMemoryBytes, getSystemInfo } from './system-info'
import { enableSubtreeControl, safeSessionId } from './utils'
import { WindowsNativeHostResourceScope } from './windows-native-host-scope'

/** 系统 cgroup v2 挂载点 */
const CGROUP_ROOT = '/sys/fs/cgroup'

/** per-session pids 硬上限（由 env 控制，默认 1024） */
function getPidsMax(): string {
  return String(getCgroupPidsMax())
}

/** 用 process.env 控制是否显式禁用资源管控（测试/开发用） */
const EXPLICIT_DISABLE = process.env.BEECODEAI_DISABLE_RESOURCE_GUARD === '1'

export class ResourceGuard {
  private readonly delegatedRoot: string
  private readonly platform: NodeJS.Platform
  private readonly _scopes = new Map<number, RuntimeResourceScope>()
  private _isReady = false
  private _sessionsReady = false
  private _fallbackReason: FallbackReason | 'cgroup-ready' | 'pgid-ready' | 'windows-ready' | null =
    null

  constructor(delegatedRoot?: string, options: { readonly platform?: NodeJS.Platform } = {}) {
    this.delegatedRoot = delegatedRoot || ''
    this.platform = options.platform ?? process.platform
  }

  /** delegated root cgroup 路径 */
  get daemonCgroupPath(): string {
    return this.delegatedRoot
  }

  /** session 聚合 cgroup 路径（只包含 session，不含 daemon/heavy） */
  get sessionsCgroupPath(): string {
    return join(this.delegatedRoot, 'sessions')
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
  getScope(sessionId: number): RuntimeResourceScope | undefined {
    return this._scopes.get(sessionId)
  }

  /** 列出所有活跃 scope */
  listActiveScopes(): RuntimeResourceScope[] {
    return [...this._scopes.values()]
  }

  /** 注销 scope（session 关闭时调用） */
  unregisterScope(sessionId: number): void {
    this._scopes.delete(sessionId)
  }

  /** 获取当前环境的资源管控能力声明 */
  getCapabilities(): RuntimeCapabilities {
    if (this._fallbackReason === 'pgid-ready' || this._fallbackReason === 'windows-ready') {
      return {
        processIsolation: 'attach-pid',
        hardKill: true,
        resourceStats: false,
      }
    }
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
   * @returns ready 状态表示平台 ownership 可用；否则返回降级原因
   */
  async detectEnvironment(): Promise<
    FallbackReason | 'cgroup-ready' | 'pgid-ready' | 'windows-ready'
  > {
    // 显式禁用
    if (EXPLICIT_DISABLE) {
      this._fallbackReason = 'dev-explicit-disable'
      return this._fallbackReason
    }

    if (this.platform === 'darwin') {
      this._fallbackReason = 'pgid-ready'
      return this._fallbackReason
    }

    if (this.platform === 'win32') {
      this._fallbackReason = 'windows-ready'
      return this._fallbackReason
    }

    // 非 Linux/macOS/Windows
    if (this.platform !== 'linux') {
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
  async createScope(sessionId: number): Promise<RuntimeResourceScope> {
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

    if (this._fallbackReason === 'pgid-ready') {
      const scope = new ProcessGroupResourceScope(sessionId)
      this._scopes.set(sessionId, scope)
      return scope
    }

    if (this._fallbackReason === 'windows-ready') {
      const scope = new WindowsNativeHostResourceScope(sessionId)
      this._scopes.set(sessionId, scope)
      return scope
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

    await this.ensureSessionsRoot()

    // 创建 session cgroup
    const safeId = safeSessionId(sessionId)
    const cgroupPath = join(this.sessionsCgroupPath, safeId)
    // 处理目录已存在的情况：daemon 崩溃恢复时 cgroup 目录残留
    // （close() 未执行），导致 mkdir 抛 EEXIST。
    //
    // 策略：
    // 1. 尝试 rmdir → 成功 = 空残留，重建
    // 2. rmdir 失败 = 目录非空 → 检查 cgroup.procs
    //    a. procs 为空 → 目录有文件但无活进程，删除重建
    //    b. procs 非空 → 有活进程，kill 后删除重建
    //       kill 失败 → fail-closed
    const cleaned = await this.tryCleanupStaleCgroup(cgroupPath)
    if (!cleaned) {
      throw new Error(
        `Cannot create session cgroup: "${cgroupPath}" exists with residual processes`,
      )
    }
    await mkdir(cgroupPath)

    // 写入默认资源限制
    await this.writeDefaultLimits(cgroupPath)

    const scope = new CgroupResourceScope(cgroupPath, sessionId)
    this._scopes.set(sessionId, scope)
    return scope
  }

  /** 检查 cgroup 目录是否仍有残留进程 */
  private async hasLiveProcesses(cgroupPath: string): Promise<boolean> {
    try {
      const procs = await readFile(join(cgroupPath, 'cgroup.procs'), 'utf-8')
      return procs.trim().length > 0
    } catch {
      return false // 文件不存在 = 无进程
    }
  }

  /**
   * 清理残留的空 session cgroup 目录。
   *
   * 残留成因：daemon 崩溃 / 未走正常 close() 时，session cgroup 目录未被 rmdir，
   * 进程虽已随重启（KillMode=control-group）清空，但空目录长期堆积。
   *
   * 边界保护（只删「确定安全」的）：
   * - sessions/ 下只处理 session 叶子；delegated root 下只兼容清理旧 `session-*` 目录；
   * - 只删 `cgroup.procs` 为空（无活进程）的目录；仍有活进程的一律跳过；
   * - rmdir 失败（如目录非空/竞态）计入 skipped，不抛。
   *
   * 仅在 daemon 启动、尚未重建任何 session scope 时调用（此时不会与活跃 session 竞态）。
   */
  async cleanupStaleSessionCgroups(): Promise<{ removed: number; skipped: number }> {
    if (this.platform !== 'linux') return { removed: 0, skipped: 0 }
    let removed = 0
    let skipped = 0
    const roots: Array<{ path: string; legacy: boolean }> = [
      { path: this.sessionsCgroupPath, legacy: false },
      { path: this.delegatedRoot, legacy: true },
    ]

    for (const root of roots) {
      let entries: Dirent[]
      try {
        entries = await readdir(root.path, { withFileTypes: true })
      } catch {
        continue
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        if (root.legacy && !entry.name.startsWith('session-')) continue
        const dir = join(root.path, entry.name)
        if (await this.hasLiveProcesses(dir)) {
          skipped++
          continue
        }
        try {
          await rmdir(dir)
          removed++
        } catch {
          skipped++ // 目录非空（残留控制文件外的内容）或竞态 → 保守跳过
        }
      }
    }
    return { removed, skipped }
  }

  /**
   * 尝试清理残留的 session cgroup 目录。
   *
   * @returns true = 目录已清理或不存在，可以 mkdir；false = 清理失败
   */
  private async tryCleanupStaleCgroup(cgroupPath: string): Promise<boolean> {
    try {
      await rmdir(cgroupPath)
      return true // 空目录，已清理
    } catch (e) {
      // ENOENT = 目录不存在，无需清理
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return true
    }
    // 目录非空 → 检查是否有活进程
    const hasProcs = await this.hasLiveProcesses(cgroupPath)
    if (hasProcs) {
      // 尝试 kill 残留进程
      try {
        await writeFile(join(cgroupPath, 'cgroup.kill'), '1')
        for (let i = 0; i < 30; i++) {
          await new Promise((r) => setTimeout(r, 100))
          if (!(await this.hasLiveProcesses(cgroupPath))) break
        }
      } catch {
        /* best-effort */
      }
      if (await this.hasLiveProcesses(cgroupPath)) {
        return false // kill 失败，目录仍有活进程
      }
    }
    // 进程已清空，rmdir 删除 cgroup 目录（内核处理伪文件清理）
    try {
      await rmdir(cgroupPath)
      return true
    } catch {
      return false
    }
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
   * 确保 sessions/ pressure domain 存在并向 session 叶子下放 controllers。
   *
   * 自包含，允许 daemon 启动时在尚无活跃 session 的情况下先创建聚合压力域。
   */
  async ensureSessionsRoot(): Promise<void> {
    if (this._sessionsReady) return

    if (this._fallbackReason === null) {
      await this.detectEnvironment()
    }
    if (this._fallbackReason !== 'cgroup-ready') return

    if (!this._isReady) {
      try {
        await this.ensureSubtreeControl()
        this._isReady = true
      } catch {
        this._fallbackReason = 'controllers-unavailable'
        return
      }
    }

    try {
      await mkdir(this.sessionsCgroupPath)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }

    const available = await readFile(join(this.delegatedRoot, 'cgroup.controllers'), 'utf-8')
    const enable = enableSubtreeControl(available)
    if (!enable) throw new Error('No required cgroup controllers available for sessions')
    await writeFile(join(this.sessionsCgroupPath, 'cgroup.subtree_control'), enable)
    this._sessionsReady = true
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
      ['pids.max', getPidsMax()],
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

  /**
   * 确保 heavy workload cgroup 存在并写入配额。
   *
   * heavy/ 是所有 heavy workload 的内部节点（domain cgroup），与 sessions/ 同级。
   * 启用 subtree_control 后不能直接放进程，子 cgroup 继承控制器和配额。
   * 配额 = daemon 配额的 HEAVY_QUOTA_PERCENT%（默认 80%）。
   *
   * 自包含：首次调用时自行触发环境探测和 subtree_control 初始化，
   * 不依赖 createScope() 先运行。
   */
  async ensureHeavyRoot(): Promise<void> {
    // 自包含环境探测（处理冷启动：Daemon.start 在首次 createScope 前调用）
    if (this._fallbackReason === null) {
      await this.detectEnvironment()
    }
    if (this._fallbackReason !== 'cgroup-ready') return

    // 确保 daemon root 的 subtree_control 已启用
    if (!this._isReady) {
      try {
        await this.ensureSubtreeControl()
        this._isReady = true
      } catch {
        this._fallbackReason = 'controllers-unavailable'
        return
      }
    }

    const heavyPath = join(this.delegatedRoot, 'heavy')

    // 创建目录（幂等）
    try {
      await mkdir(heavyPath)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }

    // 启用 subtree_control，让子 cgroup 能继承控制器（必须在地写入限额前）
    const available = await readFile(join(heavyPath, 'cgroup.controllers'), 'utf-8')
    const enable = enableSubtreeControl(available)
    if (enable) {
      try {
        await writeFile(join(heavyPath, 'cgroup.subtree_control'), enable)
      } catch {
        console.warn(`[ResourceGuard] heavy subtree_control write failed`)
      }
    }

    const sysInfo = await getSystemInfo()
    const daemonCpuPercent = getDaemonCpuQuotaPercent()
    const daemonMemHighPercent = getDaemonMemoryHighPercent()
    const daemonMemMaxPercent = getDaemonMemoryMaxPercent()
    const heavyPercent = getHeavyQuotaOfDaemonPercent()

    const effectiveCpuPercent = (daemonCpuPercent * heavyPercent) / 100
    const cpuMax = computeCpuMax(effectiveCpuPercent, sysInfo.cpuCores)

    const effectiveMemHighPercent = (daemonMemHighPercent * heavyPercent) / 100
    const effectiveMemMaxPercent = (daemonMemMaxPercent * heavyPercent) / 100
    const memoryHigh = computeMemoryBytes(effectiveMemHighPercent, sysInfo.memTotalBytes)
    const memoryMax = computeMemoryBytes(effectiveMemMaxPercent, sysInfo.memTotalBytes)

    const limits: Array<[string, string]> = [
      ['cpu.max', cpuMax],
      ['memory.high', memoryHigh],
      ['memory.max', memoryMax],
      ['pids.max', getPidsMax()],
      ['memory.oom.group', '1'],
    ]

    let failures = 0
    for (const [file, value] of limits) {
      try {
        await writeFile(join(heavyPath, file), value)
      } catch {
        failures++
      }
    }
    if (failures > 0) {
      console.warn(
        `[ResourceGuard] ${failures}/${limits.length} heavy limits failed for ${heavyPath}`,
      )
    } else {
      console.log(`[ResourceGuard] heavy root ready: cpu=${cpuMax} memory=${memoryMax}`)
    }
  }

  /** heavy cgroup 根路径（仅供 Daemon 本机 owner 使用） */
  get heavyRootPath(): string {
    return join(this.delegatedRoot, 'heavy')
  }
}
