/**
 * SessionManager 的对外类型契约。
 *
 * 会话管理对 daemon 其它模块暴露的入参/出参与选项都定义在这里；实现见 session-manager.ts，
 * 消息视图与查询分别在 session-messages.ts / session-queries.ts。
 */

import type { SessionCheckpoint } from '../db/session-checkpoints'
import type { RuntimeContextUsageResult, SessionRuntimeInfo } from '../runtime/interface'
import type { SessionStreamBuffer } from '../session/buffer'
import type { RepoType } from '../utils/repo-type'
import type { LocalDataAction } from './session-local-data'
import type { SessionRecoveryClassification } from './session-resume'

export type PublicSessionStatus =
  | 'not_running'
  | 'preparing'
  | 'idle'
  | 'turn_running'
  | 'turn_error'
  | 'background_running'
  | 'ended'
  | 'failed'

export type SessionStatusCheckpoint = Omit<SessionCheckpoint, 'sessionId'> | null

export interface PreparedRuntime {
  workdir: string
  runtimeType?: string
  close(reason: string): Promise<void>
  interrupt?(): Promise<void>
  getContextUsage?(): Promise<RuntimeContextUsageResult>
  getRuntimeInfo?(): Promise<SessionRuntimeInfo>
  status(): 'idle' | 'turn_running' | 'turn_error' | 'background_running'
  /** Runtime 已进入不可逆的关闭边界；此时 ensure 不能回答 already_exists。 */
  isClosing?(): boolean
}

export interface EnsureSessionRequest {
  sessionId: number
  taskId: number
  agentId: number
  /**
   * 服务端会话的 createdAt（内部字段，由服务端的 ensure 下发）。
   * 缺失表示不知道（旧 Server / 内部恢复），此时不做身份比对。
   */
  createdAt?: number
  /** Daemon 本地资源熔断恢复：prepare 时校验任务/Agent 仍有效（内部字段，不走服务端协议）。 */
  recovery?: boolean
}

export interface EnsureSessionOptions {
  /** 跳过恢复分类，直接物化 runtime（Daemon 本地资源熔断恢复用）。 */
  force?: boolean
}

export interface StopSessionRequest {
  sessionId: number
  reason: string
}

export interface SessionEntry extends EnsureSessionRequest {
  /** 启动前要落地的本机数据动作（分类结果）；落地后清空。 */
  localDataAction?: LocalDataAction
  state: 'preparing' | 'active' | 'stopping' | 'terminal'
  runtime: PreparedRuntime | null
  background: Promise<void>
  stopPromise: Promise<{ status: 'stopped' }> | null
  abort: AbortController
  stoppingTerminal: 'ended' | 'failed' | null
  terminal: null | {
    lastStatus: 'ended' | 'failed'
    endedAt: number
    endedReason: string
    /** 资源熔断/停滞恢复中：status() 对外报 preparing，直到重启或收敛。 */
    recoveryPending?: boolean
  }
}

export interface SessionUnread {
  text: string
  count: number
  /** gating 事件中已进入 runtime 上下文（id <= durable 水位）的数量；这些不重复打印正文。 */
  injectedCount: number
  throughEventId: number
}

export interface CredentialUseResult {
  credentialId: number
  name: string
  instructions: string
  envKeys: string[]
  envFile: string | null
  files: Array<{ name: string; path: string }>
}

/** repoUse 请求：元数据由 CLI 先行的 repo/get（Server 权限门）提供。 */
export interface RepoUseParams {
  repoId: number
  name: string
  repoType: RepoType
  gitUrl: string | null
  branch: string | null
  localPath: string | null
  computerId: number | null
}

export interface RepoUseResult {
  repoId: number
  name: string
  path: string
}

export interface SessionManagerOptions {
  prepare(request: EnsureSessionRequest, signal: AbortSignal): Promise<PreparedRuntime>
  now?: () => number
  onStatusChanged?(sessionId: number, status: PublicSessionStatus): void
  onEventsAvailable?(request: EnsureSessionRequest): void
  /**
   * prepare 失败（非用户主动停止）时回调，用于把失败原因落成会话内的服务消息。
   * 实现必须自行兜底、不得抛出，否则会打断 failed 终态的收口路径。
   */
  onPrepareFailed?(request: EnsureSessionRequest, error: unknown): void
  readUnread?(sessionId: number): Promise<SessionUnread>
  /** 登记「本轮结束后重置」：只写会话内存标记，不结束会话。 */
  requestReset?(sessionId: number): void
  credentialUse?(sessionId: number, credentialId: number): Promise<CredentialUseResult>
  credentialCleanup?(taskId: number, credentialId: number): Promise<number>
  repoUse?(sessionId: number, params: RepoUseParams): Promise<RepoUseResult>
  onSessionClosing?(sessionId: number): void
  resolveMessageStorePath?(sessionId: number, relationship?: EnsureSessionRequest): Promise<string>
  resolveLiveBuffer?(sessionId: number): SessionStreamBuffer | undefined
  resolveGitStatus?(sessionId: number, relationship?: EnsureSessionRequest): Promise<unknown>
  resolveWorkdir?(sessionId: number, relationship?: EnsureSessionRequest): Promise<string>
  resolveCheckpoint?(sessionId: number): SessionCheckpoint | undefined
  /**
   * 恢复前分类：返回 true 表示该会话有真实工作（未收口 turn 或未消费 Task Event），
   * 需要物化 runtime；false 表示可以 no-op 直接确认。未注入时一律按 true（照常 prepare）。
   */
  classifyRecovery?(request: EnsureSessionRequest): Promise<SessionRecoveryClassification>
  /** 读消息前的本机数据可信性检查：返回提示文案表示不可读，null 表示可读。只读。 */
  messageReadIssue?(sessionId: number): Promise<string | null>
  /** 落地分类给出的本机数据动作（改名让位 / 删断点 / 下调游标）。 */
  reconcileLocalData?(params: {
    sessionId: number
    taskId: number
    action: LocalDataAction
    staleLabel?: number | null
  }): void
  operationDeadlineMs?: number
  messageStoreBusyTimeoutMs?: number
}
