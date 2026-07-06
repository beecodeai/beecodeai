/**
 * HTTP + WebSocket 服务器 — Hono 实现（v4.1 协议）
 *
 * - GET  /api/status                — 健康检查 + SDK 版本（唯一 GET 端点特例）
 * - POST /api/{module}/{action}     — 所有 RPC 入口；module ∈ daemon|agent|project|query|session|subagent
 * - GET  /ws/stream                 — WebSocket 流式推送端点（按 sessionId 订阅）
 * - CORS 全开（局域网环境）
 * - WebSocket 心跳检测（60s 间隔）
 */

import { createServer, type Server } from 'node:http'
// 从 package.json 读取版本号
import { createRequire } from 'node:module'
import { WebSocketServer } from 'ws'
import { buildApp } from './app-builder'
import { listAgents } from './db/agents'
import { closeDatabase, getDatabase } from './db/database'
import { listModelProviders } from './db/model-providers'
import { closeSession, getSession, listUnfinishedSessions } from './db/sessions'
import { getRecurringSchedulerIntervalMs, isRecurringSchedulerEnabled } from './env-config'
import { broadcastSessionUpdated } from './handlers/broadcast'
import { handleStreamWebSocket } from './handlers/ws-stream'
import { MAX_BODY_BYTES, toNodeHandler } from './http-bridge'
import type { Router } from './router'
import { createRouter } from './router-setup'
import { makeHandlerCtx } from './rpc'
import { ClaudeRuntime } from './runtime/claude/ClaudeRuntime'
import { CodeBuddyRuntime } from './runtime/codebuddy/CodeBuddyRuntime'
import { CodexRuntime } from './runtime/codex/CodexRuntime'
import { GooseRuntime } from './runtime/goose/GooseRuntime'
import { getRuntimeManager, runtimeToServeCommand } from './runtime/manager'
import { MimoRuntime } from './runtime/mimo/MimoRuntime'
import { OpenCodeRuntime } from './runtime/opencode/OpenCodeRuntime'
import { QwenCodeRuntime } from './runtime/qwencode/QwenCodeRuntime'
import {
  buildOpencodeProviders,
  closeOpencodeServer,
  initOpencodeServer,
} from './services/opencode-server'
import { startRecurringScheduler, stopRecurringScheduler } from './services/recurring-scheduler'
import { ensureSessionOpen } from './services/session-lifecycle'
import { toSessionRowOut } from './services/session-status'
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

  constructor(config?: Partial<ServerConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config }
    const registryOpts: ConstructorParameters<typeof SessionRegistry>[0] = {}
    if (this.config.idleTimeoutMs !== undefined) {
      registryOpts.idleTimeoutMs = this.config.idleTimeoutMs
    }
    // SDK 死亡时关闭 session（设置 ended_at + 广播）
    registryOpts.onSessionDead = (sessionId, _error) => {
      try {
        const db = getDatabase()
        const updated = closeSession(db, sessionId)
        if (updated) {
          broadcastSessionUpdated(toSessionRowOut(this.registry, updated))
        }
        console.log(`[server] session ${sessionId} closed in DB after SDK death`)
      } catch (e) {
        console.error(`[server] Failed to clean up dead session ${sessionId}:`, e)
      }
    }
    // 显式关闭或 idle 超时关闭时设置 ended_at + 广播
    registryOpts.onSessionClosed = (sessionId) => {
      try {
        const db = getDatabase()
        const updated = closeSession(db, sessionId)
        if (updated) {
          broadcastSessionUpdated(toSessionRowOut(this.registry, updated))
        }
        console.log(`[server] session ${sessionId} closed in DB after explicit/idle close`)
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
      const { KimiCodeRuntime } = require('./runtime/kimicode/KimiCodeRuntime')
      getRuntimeManager().register(new KimiCodeRuntime())
      console.log('[server] Registered KimiCodeRuntime to RuntimeManager')
    } catch (e) {
      console.warn('[server] Failed to register KimiCodeRuntime:', e)
    }

    const app = buildApp({
      registry: this.registry,
      router: this.router,
      pkg,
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

    await new Promise<void>((resolve) => {
      this.httpServer.listen(this.config.port, this.config.host, () => {
        console.log(`Agent daemon listening on http://${this.config.host}:${this.config.port}`)
        this.startKeepalive()
        resolve()
      })
    })

    // 初始化 opencode server 单例（lazy，首次 opencode session 时才真正启动）
    // 必须在 restoreUnfinishedSessions() 之前，否则 opencode session 恢复时会因
    // server 未初始化而失败，导致 session 卡在 opening 状态（entry 残留、ended_at 未设）。
    this.initOpencodeServerSingleton()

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
    closeDatabase()
    await closeOpencodeServer()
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

  // ── OpenCode Server 单例 ────────────────────────────────────────

  /**
   * 初始化 opencode 协议族 server pool。
   *
   * 收集所有 opencode / mimo agent 绑定的 provider 配置，
   * 按 serveCommand 分组，分别传给 initOpencodeServer()。
   * 实际 server 在首次 session 创建时才启动（lazy）。
   */
  private initOpencodeServerSingleton(): void {
    try {
      const db = getDatabase()
      const agents = listAgents(db)
      const providers = listModelProviders(db)

      // runtime_type → serveCommand 映射（mimocode→mimo, opencode→opencode）
      const opencodeFamilyTypes = ['opencode', 'mimocode'] as const

      for (const rt of opencodeFamilyTypes) {
        const serveCommand = runtimeToServeCommand(rt)
        const agentProviderIds = new Set<string>()
        for (const a of agents) {
          if (a.runtime_type === rt && a.provider_id) {
            agentProviderIds.add(a.provider_id)
          }
        }

        if (agentProviderIds.size === 0) {
          console.log(`[server] No "${rt}" agents found, skipping server init`)
          continue
        }

        const configs = buildOpencodeProviders(providers, agentProviderIds)
        if (configs.length === 0) {
          console.log(`[server] No "${rt}" provider configs built, skipping server init`)
          continue
        }

        initOpencodeServer(serveCommand, configs)
        console.log(
          `[server] "${serveCommand}" server initialized with ${configs.length} provider(s): ${configs.map((p) => p.providerId).join(', ')}`,
        )
      }
    } catch (e) {
      console.warn('[server] Failed to init opencode server pool:', e)
    }
  }

  // ── 心跳 ─────────────────────────────────────────────────────────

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
}
