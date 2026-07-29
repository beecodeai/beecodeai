/**
 * HTTP + WebSocket 服务器 — Hono 实现（v4.1 协议）
 *
 * - GET  /api/status                — 健康检查 + SDK 版本（唯一 GET 端点特例）
 * - POST /api/{module}/{action}     — 所有 RPC 入口；module ∈ daemon|agent|project|query|session
 * - GET  /ws/stream                 — WebSocket 流式推送端点（按 sessionId 订阅）
 * - CORS 全开（局域网环境）
 * - WebSocket 心跳检测（60s 间隔）
 */

import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
// 从 package.json 读取版本号
import { cpus } from 'node:os'
import { WebSocketServer } from 'ws'
import { buildApp } from './app-builder'
import { getAgent } from './db/agents'
import { closeDatabase, getDatabase } from './db/database'
import { closeSession, getSession, listUnfinishedSessions, updateEndedReason } from './db/sessions'
import {
  getCpuSustainedWindowMs,
  getDaemonCpuQuotaPercent,
  getRecurringSchedulerIntervalMs,
  getResourceMonitorIntervalMs,
  getSessionCpuQuotaOfDaemonPercent,
  getStallDetectorCpuHotPercent,
  getStallDetectorGraceMs,
  getStallDetectorIntervalMs,
  getStallDetectorMinTurnAgeMs,
  getStallDetectorQuietHotMaxStrikes,
  getStallDetectorQuietHotOutputStallMs,
  getStallDetectorSpamHotAutoKillEnabled,
  getStallDetectorSpamHotMaxStrikes,
  getStallDetectorSpamHotWindowMs,
  getStallDetectorSpamRateThreshold,
  getTaskDataCleanupIntervalMs,
  isRecurringSchedulerEnabled,
} from './env-config'
import { broadcastSessionUpdated } from './handlers/broadcast'
import { handleTaskEvent } from './handlers/task-event'
import { handleStreamWebSocket } from './handlers/ws-stream'
import { MAX_BODY_BYTES, toNodeHandler } from './http-bridge'
import { CircuitBreakerCoordinator } from './resources/coordinator'
import type { ResourceGuard } from './resources/resource-guard'
import { getResourceGuard } from './resources/resource-guard-singleton'
import { type AuditInfo, ResourceMonitor } from './resources/resource-monitor'
import { setResourceMonitor } from './resources/resource-monitor-singleton'
import { StallDetector } from './resources/stall-detector'
import type { Router } from './router'
import { createRouter } from './router-setup'
import { makeHandlerCtx } from './rpc'
import { ClaudeRuntime } from './runtime/claude/ClaudeRuntime'
import { CodeBuddyRuntime } from './runtime/codebuddy/CodeBuddyRuntime'
import { CodexRuntime } from './runtime/codex/CodexRuntime'
import { GooseRuntime } from './runtime/goose/GooseRuntime'
import { getKimiVersion } from './runtime/kimicode/version'
import { getRuntimeManager } from './runtime/manager'
import { MimoRuntime } from './runtime/mimo/MimoRuntime'
import { OpenCodeRuntime } from './runtime/opencode/OpenCodeRuntime'
import { getPiVersion } from './runtime/pi/config'
import { QwenCodeRuntime } from './runtime/qwencode/QwenCodeRuntime'
import { setRuntimeWorkerDaemonBaseUrl } from './runtime/worker/pi-worker-runtime'
import { renderGuardWrappers, WRAPPERS_DIR } from './services/real-bin'
import { startRecurringScheduler, stopRecurringScheduler } from './services/recurring-scheduler'
import { ensureSessionOpen } from './services/session-lifecycle'
import { toSessionRowOut } from './services/session-status'
import { startTaskDataCleaner, stopTaskDataCleaner } from './services/task-data-cleaner'
import type { SessionRegistry } from './session/registry'
import { initRegistry } from './session/registry-instance'

const require = createRequire(import.meta.url)
const pkg = require('../package.json') as { version: string; dependencies: Record<string, string> }

export interface ServerConfig {
  port: number
  host: string
  /** idle 自动关闭超时（ms）；未指定时从 env BEECODEAI_IDLE_TIMEOUT_MS 读取；<=0 关闭 idle TTL */
  idleTimeoutMs?: number
}

const DEFAULT_CONFIG: Pick<ServerConfig, 'port' | 'host'> = {
  port: 9628,
  host: '0.0.0.0',
}

const KEEPALIVE_INTERVAL_MS = 60_000

export class AgentServer {
  private config: ServerConfig
  private httpServer: Server
  private streamWss: WebSocketServer
  private registry: SessionRegistry
  private router: Router
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null
  private resourceMonitor: ResourceMonitor | null = null
  private coordinator: CircuitBreakerCoordinator | null = null
  private stallDetector: StallDetector | null = null
  constructor(config?: Partial<ServerConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    const registryOpts: ConstructorParameters<typeof SessionRegistry>[0] = {}
    if (this.config.idleTimeoutMs !== undefined) {
      registryOpts.idleTimeoutMs = this.config.idleTimeoutMs
    }
    // SDK 死亡时关闭 session（设置 ended_at + 广播）。
    // 错误信息已写入 session message store（sink-factory terminal event），
    // 不写任务评论——任务评论保留给人工讨论。
    registryOpts.onSessionDead = (sessionId, error) => {
      try {
        const db = getDatabase()
        const updated = closeSession(db, sessionId)
        if (updated) {
          updateEndedReason(db, sessionId, 'failed')
          broadcastSessionUpdated(
            toSessionRowOut(this.registry, { ...updated, ended_reason: 'failed' }),
          )
        }
        console.log(`[server] session ${sessionId} closed in DB after SDK death: ${error.message}`)
      } catch (e) {
        console.error(`[server] Failed to clean up dead session ${sessionId}:`, e)
      }
    }
    // 运行中 turn 出错（如 Provider 400 / 模型不支持图片）。
    // 错误信息已在 session message store 中（turn-error status），
    // 不写任务评论——任务评论保留给人工讨论。
    registryOpts.onTurnError = (sessionId, error) => {
      console.error(`[server] session ${sessionId} turn error: ${error.message}`)
    }
    // 显式关闭或 idle 超时关闭时设置 ended_at + 广播
    registryOpts.onSessionClosed = (sessionId, closeInfo) => {
      try {
        const db = getDatabase()
        const updated = closeSession(db, sessionId)
        if (updated) {
          broadcastSessionUpdated(toSessionRowOut(this.registry, updated))
        }
        console.log(
          `[server] session ${sessionId} closed in DB cause=${closeInfo.closeCause} status=${closeInfo.status} lastActiveAt=${closeInfo.lastActiveAt} lastTurnAt=${closeInfo.lastTurnAt ?? 'none'} lastRuntimeOutputAt=${closeInfo.lastRuntimeOutputAt}`,
        )
      } catch (e) {
        console.error(`[server] Failed to close session ${sessionId} in DB:`, e)
      }
    }
    // 状态变更时广播 session.updated（覆盖所有 registry 状态转换）
    registryOpts.onStatusChange = (sessionId) => {
      try {
        const db = getDatabase()
        const session = getSession(db, sessionId)
        if (session) {
          broadcastSessionUpdated(toSessionRowOut(this.registry, session))
        }
      } catch (e) {
        console.error(`[server] Failed to broadcast status change for ${sessionId}:`, e)
      }
    }
    this.registry = initRegistry(registryOpts)
    this.router = createRouter()

    // 注册 ClaudeRuntime、CodexRuntime、OpenCodeRuntime 和 CodeBuddyRuntime 单例到 RuntimeManager
    try {
      getRuntimeManager().register(new ClaudeRuntime())
      console.log('[server] Registered ClaudeRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register ClaudeRuntime:', e)
    }
    try {
      getRuntimeManager().register(new CodexRuntime())
      console.log('[server] Registered CodexRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register CodexRuntime:', e)
    }
    try {
      getRuntimeManager().register(new OpenCodeRuntime())
      console.log('[server] Registered OpenCodeRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register OpenCodeRuntime:', e)
    }
    try {
      getRuntimeManager().register(new CodeBuddyRuntime())
      console.log('[server] Registered CodeBuddyRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register CodeBuddyRuntime:', e)
    }
    try {
      getRuntimeManager().register(new GooseRuntime())
      console.log('[server] Registered GooseRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register GooseRuntime:', e)
    }
    try {
      getRuntimeManager().register(new MimoRuntime())
      console.log('[server] Registered MimoRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register MimoRuntime:', e)
    }
    try {
      getRuntimeManager().register(new QwenCodeRuntime())
      console.log('[server] Registered QwenCodeRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register QwenCodeRuntime:', e)
    }
    try {
      getRuntimeManager().registerManaged('kimicode', getKimiVersion)
      console.log('[server] Registered managed Kimi Code runtime metadata')
    } catch (e) {
      console.warn('[server] Failed to register managed Kimi Code runtime metadata:', e)
    }
    try {
      getRuntimeManager().registerManaged('pi', getPiVersion)
      console.log('[server] Registered managed Pi runtime metadata')
    } catch (e) {
      console.warn('[server] Failed to register managed Pi runtime metadata:', e)
    }
    const app = buildApp({
      registry: this.registry,
      router: this.router,
      pkg,
      getResourceMonitorHealth: () => this.resourceMonitor?.getPsiHealth() ?? null,
    })

    this.httpServer = createServer(toNodeHandler(app))

    // 流式 WS 端点（沿用 ws-stream handler，挂在同一个 http server 上）
    this.streamWss = new WebSocketServer({
      server: this.httpServer,
      path: '/ws/stream',
      maxPayload: MAX_BODY_BYTES,
    })
    this.streamWss.on('connection', (ws, req) => {
      handleStreamWebSocket(ws, req, this.registry)
    })
  }

  /** 启动服务器 */
  async start(): Promise<void> {
    // 初始化数据库（同步，在 listen 之前完成）
    getDatabase()

    await new Promise<void>((resolve, reject) => {
      this.httpServer.listen(this.config.port, this.config.host, () => {
        const address = this.httpServer.address()
        if (!address || typeof address === 'string') {
          reject(new Error('daemon HTTP server did not expose a TCP address'))
          return
        }
        setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${address.port}`)
        console.log(`Agent daemon listening on http://${this.config.host}:${this.config.port}`)
        this.startKeepalive()
        resolve()
      })
    })

    // per-session server 在 session 创建时自动启动，无需预初始化

    // 先创建 sessions/ 聚合压力域，即使当前没有 session，monitor 也能稳定读取 PSI。
    try {
      await getResourceGuard().ensureSessionsRoot()
    } catch (err) {
      console.error(
        `[startup] sessions root init failed: ${err instanceof Error ? err.message : err}`,
      )
    }

    // 启动清理：移除上次运行遗留的空 session cgroup 目录（daemon 崩溃/未走 close 时残留）。
    // 必须在 restoreUnfinishedSessions 重建 scope 之前执行，避免与活跃 session 竞态。
    try {
      const { removed, skipped } = await getResourceGuard().cleanupStaleSessionCgroups()
      if (removed > 0 || skipped > 0) {
        console.log(
          `[startup] stale session cgroup cleanup: removed=${removed}, skipped=${skipped}`,
        )
      }
    } catch (err) {
      console.error(
        `[startup] stale session cgroup cleanup failed: ${err instanceof Error ? err.message : err}`,
      )
    }

    // 确保 heavy workload cgroup 存在并写入配额
    try {
      await getResourceGuard().ensureHeavyRoot()
    } catch (err) {
      console.error(`[startup] heavy root init failed: ${err instanceof Error ? err.message : err}`)
    }

    // 渲染 guard wrapper 到 CACHE_DIR/wrappers/，并将该目录前置到 PATH。
    // 必须在 restoreUnfinishedSessions 之前执行：恢复 session 会 spawn agent 子进程，
    // agent 的 git/gh/glab/mcporter 调用需命中渲染后的 wrapper。
    this.renderWrappers()

    // 启动恢复：daemon 重启后，DB 中 ended_at IS NULL 的 session 内存已清空
    // 按 (agent_id, task_id) 分组，每组只恢复最新的 session
    await this.restoreUnfinishedSessions()

    // 启动重复任务调度器（默认关闭，等稳定后再通过环境变量开启）
    if (isRecurringSchedulerEnabled()) {
      const interval = getRecurringSchedulerIntervalMs()
      const schedulerCtx = makeHandlerCtx(this.registry, 'recurring-scheduler')
      startRecurringScheduler(schedulerCtx, interval)
    } else {
      console.log(
        '[server] Recurring scheduler disabled (set BEECODEAI_RECURRING_SCHEDULER_ENABLED=1 to enable)',
      )
    }

    // 启动 task 数据 TTL 清理器（默认启用；BEECODEAI_TASK_DATA_TTL_MS=0 时内部自动禁用）
    startTaskDataCleaner(getTaskDataCleanupIntervalMs())

    // 启动资源监控（采样 + CPU 熔断）
    this.startResourceMonitor()
  }

  /**
   * 恢复 DB 中未结束的 session（ended_at IS NULL）。
   *
   * 按 (agent_id, task_id) 分组，每组只恢复最新的 session（created_at 最大）。
   * 旧 session 不恢复（它们可能已过时）。
   * 恢复失败只记录日志，不修改 DB。
   */
  private async restoreUnfinishedSessions(): Promise<void> {
    const db = getDatabase()
    const sessions = listUnfinishedSessions(db)
    if (sessions.length === 0) return

    // 按 (agent_id, task_id) 分组，每组取最新
    const groups = new Map<string, typeof sessions>()
    for (const s of sessions) {
      const key = `${s.agent_id}:${s.task_id}`
      const group = groups.get(key)
      if (!group) {
        groups.set(key, [s])
      } else {
        // 已按 created_at DESC 排序，第一个就是最新的
        // 但保险起见还是比较一下
        if (s.created_at > group[0].created_at) {
          group.unshift(s)
        } else {
          group.push(s)
        }
      }
    }

    const toRestore = [...groups.values()].map((g) => g[0])
    console.log(`[startup] Restoring ${toRestore.length} unfinished session(s)`)

    for (const session of toRestore) {
      try {
        await ensureSessionOpen(this.registry, session.id)
        console.log(`[startup] Restored session ${session.id}`)
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e)
        console.error(`[startup] Failed to restore session ${session.id}: ${errMsg}`)
        // ensureSessionOpen 内部已调用 markSessionFailed（设置 ended_at + 清理 entry + 写 system comment）。
        // 这里只需记录日志，不再重复处理。
      }
    }
  }

  /** 停止服务器 */
  async stop(): Promise<void> {
    this.stopKeepalive()
    stopRecurringScheduler()
    stopTaskDataCleaner()
    this.coordinator?.stop()
    try {
      await this.registry.closeAll({ closeCause: 'daemon_shutdown' })
    } catch (error) {
      console.error('[server] failed to close all sessions during shutdown:', error)
    }
    closeDatabase()
    return new Promise((resolve, reject) => {
      for (const ws of this.streamWss.clients) {
        ws.terminate()
      }
      this.streamWss.close((err) => {
        if (err) console.error('Stream WSS close error:', err.message)
      })
      this.httpServer.close((err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  }

  private startKeepalive(): void {
    this.keepaliveTimer = setInterval(() => {
      for (const ws of this.streamWss.clients) {
        if (ws.readyState === ws.OPEN) {
          ws.ping()
        }
      }
    }, KEEPALIVE_INTERVAL_MS)
  }

  private stopKeepalive(): void {
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer)
      this.keepaliveTimer = null
    }
  }

  /**
   * 渲染 guard wrapper 到 CACHE_DIR/wrappers/ 并前置到 PATH。
   *
   * 渲染后的 wrapper 内 bake 了真实二进制路径，agent 子进程通过 PATH 命中渲染产物。
   * 渲染失败时打错误日志，不阻塞 daemon 启动——git 命令会由 BIN_DIR stub 兜底报错。
   */
  private renderWrappers(): void {
    try {
      renderGuardWrappers()
      process.env.PATH = `${WRAPPERS_DIR}:${process.env.PATH}`
    } catch (err) {
      console.error(
        `[startup] guard wrapper render failed: ${err instanceof Error ? err.message : err}`,
      )
    }
  }

  /** 启动资源监控（总是启动，monitor 内部跳过 Noop/无 active scope） */
  private startResourceMonitor(): void {
    const resourceGuard = getResourceGuard()

    const auditCallback = async (info: AuditInfo): Promise<void> => {
      const dimensionLabels: Record<string, string> = {
        cpu: 'CPU 持续满载',
        memory: '内存持续高压',
        io: 'IO 持续高压',
        pids: '进程数接近上限',
      }
      const label = dimensionLabels[info.dimension] || info.dimension

      const metricLines = Object.entries(info.metrics)
        .map(([k, v]) => `- ${k}: ${typeof v === 'number' ? v.toFixed(1) : v}`)
        .join('\n')

      const cleanupLabel =
        info.cleanupOutcome === 'drained'
          ? '未执行（drain 窗口内自行退出）'
          : info.cleanupOutcome === 'hard-kill-succeeded'
            ? '是'
            : info.cleanupOutcome === 'hard-kill-failed'
              ? '否'
              : '未知'
      const sectionHeader = `⚠️ 资源熔断：你的会话因 **${label}** 被系统终止。`
      const actionLines = [`**处置动作**`, `- 动作: ${info.action}`, `- hard kill: ${cleanupLabel}`]
      const footerLines = [
        `请检查是否有死循环、无限递归、内存泄漏、或资源密集型操作未正常结束。`,
        `修复后重新启动会话即可继续。`,
      ]

      const msg = [
        sectionHeader,
        ``,
        `**会话信息**`,
        `- sessionId: ${info.sessionId}`,
        `- taskId: ${info.taskId}`,
        `- agentId: ${info.agentId}`,
        `- runtime: ${info.runtimeType}`,
        ``,
        `**触发指标**`,
        `- 维度: ${info.dimension}`,
        metricLines,
        `- 持续时长: ${(info.sustainedMs / 1000).toFixed(1)}s`,
        ``,
        ...actionLines,
        ``,
        ...footerLines,
      ].join('\n')

      this.writeResourceBreakerComment(msg, info.taskId)
    }

    this.resourceMonitor = new ResourceMonitor(
      resourceGuard,
      this.registry,
      {
        cpuSustainedWindowMs: getCpuSustainedWindowMs(),
        cpuMaxQuotaCores: this.getCpuMaxQuotaCores(resourceGuard),
      },
      {
        onAudit: auditCallback,
        onLog: (msg) => console.log(msg),
        getRuntimeType: (sessionId) => this.getRuntimeType(sessionId),
      },
    )

    setResourceMonitor(this.resourceMonitor)

    // 创建 StallDetector（进度停滞检测）并设置 kill 审计回调
    this.stallDetector = new StallDetector(this.registry, resourceGuard, {
      sampleIntervalMs: getStallDetectorIntervalMs(),
      minTurnAgeMs: getStallDetectorMinTurnAgeMs(),
      cpuHotPercent: getStallDetectorCpuHotPercent(),
      spamRateThreshold: getStallDetectorSpamRateThreshold(),
      spamHotWindowMs: getStallDetectorSpamHotWindowMs(),
      spamHotMaxStrikes: getStallDetectorSpamHotMaxStrikes(),
      spamHotAutoKillEnabled: getStallDetectorSpamHotAutoKillEnabled(),
      quietHotOutputStallMs: getStallDetectorQuietHotOutputStallMs(),
      quietHotMaxStrikes: getStallDetectorQuietHotMaxStrikes(),
      graceMs: getStallDetectorGraceMs(),
    })
    this.stallDetector.setOnKillAudit(async (sessionId, metrics) => {
      try {
        const db = getDatabase()
        const session = getSession(db, sessionId)
        if (!session) return
        const stallType = (metrics.stallType as string) || 'unknown'
        const msg = [
          '⏸️ 进度停滞：你的会话 turn 长时间无可观测进展，已被系统终止。',
          '',
          `**会话信息**`,
          `- sessionId: ${sessionId}`,
          `- taskId: ${session.task_id}`,
          `- agentId: ${session.agent_id}`,
          '',
          `**触发信息**`,
          `- 停滞类型: ${stallType}`,
          `- hard kill: ${
            metrics.cleanupOutcome === 'drained'
              ? '未执行（drain 窗口内自行退出）'
              : metrics.cleanupOutcome === 'hard-kill-succeeded'
                ? '是'
                : metrics.cleanupOutcome === 'hard-kill-failed'
                  ? '否'
                  : '未知'
          }`,
          `- 最后 RuntimeOutput: ${metrics.lastRuntimeOutputAt || '无'}`,
          `- 无 RuntimeOutput 时长: ${metrics.outputAgeMs ?? '未知'}ms`,
          `- 来源: stall-detector`,
          '',
          '系统不会自动恢复；你可以在检查 raw messages 后主动 reopen 此会话。',
        ].join('\n')
        void handleTaskEvent(
          {
            id: 0,
            task_id: session.task_id,
            type: 'comment',
            author_id: null,
            author_type: 'system',
            author_task_id: null,
            created_at: Date.now(),
            content: msg,
          },
          { skipReopen: true },
        ).catch(() => {
          /* best-effort */
        })
      } catch {
        /* best-effort */
      }
    })

    // 创建 Coordinator 并注册两个检测器
    this.coordinator = new CircuitBreakerCoordinator(this.registry, {
      onLog: (msg) => console.log(msg),
    })
    this.coordinator.registerDetector(this.resourceMonitor)
    this.coordinator.registerDetector(this.stallDetector)

    // Coordinator 统一调度所有检测器（替代各自的独立 timer）
    this.coordinator.start(getResourceMonitorIntervalMs())
  }

  /** 从 env-config 百分比换算 session CPU 配额核数（daemon% × session% × nproc） */
  private getCpuMaxQuotaCores(_resourceGuard: ResourceGuard): number {
    const daemonPct = getDaemonCpuQuotaPercent()
    const sessionPct = getSessionCpuQuotaOfDaemonPercent()
    return cpus().length * (daemonPct / 100) * (sessionPct / 100)
  }

  /** 获取 session 的 runtimeType（从 DB 查 agent） */
  private getRuntimeType(sessionId: string): string {
    try {
      const db = getDatabase()
      const session = getSession(db, sessionId)
      if (!session) return 'unknown'
      const agent = getAgent(db, session.agent_id)
      return agent?.runtime_type || 'claude'
    } catch {
      return 'unknown'
    }
  }

  /**
   * 写资源熔断审计评论到任务时间线。
   *
   * 专用路径：不复用 markSessionFailed（那有"启动失败"语义）。
   * 走 handleTaskEvent(author_type=system) + closeSession + 广播。
   */
  private writeResourceBreakerComment(content: string, taskId: string): void {
    try {
      void handleTaskEvent(
        {
          id: 0,
          task_id: taskId,
          type: 'comment',
          author_id: null,
          author_type: 'system',
          author_task_id: null,
          created_at: Date.now(),
          content,
        },
        { skipReopen: true },
      ).catch(() => {
        /* best-effort */
      })
    } catch {
      /* best-effort */
    }
  }
}
