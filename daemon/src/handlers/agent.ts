/**
 * RPC Handlers — Agent CRUD + Self-Test
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 * - 仅 handleAgentCreate 保留 try-catch：把 SQLite 主键冲突转 AgentExists + 失败回滚目录
 */
import { mkdirSync, rmSync } from 'node:fs'
import { beeDir, parseInbound } from '../api-helpers'
import {
  createAgent,
  deleteAgent,
  getAgent,
  listAgents,
  updateAgent,
  validateSlug,
} from '../db/agents'
import { getDatabase } from '../db/database'
import { createRepo, getRepo } from '../db/repos'
import { listSessions } from '../db/sessions'
import { closeTask, createTask } from '../db/tasks'
import { errorMessage } from '../error-utils'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { TaskEvent } from '../schemas/task-events'
import {
  AgentCreateParamsSchema,
  AgentDeleteParamsSchema,
  AgentGetParamsSchema,
  AgentListParamsSchema,
  AgentSelfTestParamsSchema,
  AgentTestMessageDeliveryParamsSchema,
  AgentUpdateParamsSchema,
} from '../schemas/wire-inbound/agent'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'
import {
  EXTERNAL_RUNTIME_TYPE,
  isExternalAgent,
  validateExternalAgentUpdate,
} from '../services/external-agent'
import { runMessageDeliveryScript } from '../services/external-agent-delivery'
import { sessionFailedEmitter } from '../services/session-failure'
import { getTaskSessionCoordinator } from '../services/task-session-coordinator'
import type { ProjectedSessionLifecycleEvent } from '../session/registry'
import { handleCommentCreate } from './comment'
import { registerTaskEventListener, unregisterTaskEventListener } from './ws-stream'

export const handleAgentList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('agent/list', AgentListParamsSchema, rawParams)
  return listAgents(getDatabase())
}

export const handleAgentGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/get', AgentGetParamsSchema, rawParams)
  const agent = getAgent(getDatabase(), params.id)
  if (!agent) {
    throw new RpcError('AgentNotFound', 'Agent 不存在')
  }
  return agent
}

export const handleAgentCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/create', AgentCreateParamsSchema, rawParams)
  const {
    id,
    display_name,
    provider_id,
    builtin_model,
    description,
    runtime_type,
    message_delivery_script,
    order,
  } = params

  const slugErr = validateSlug(id)
  if (slugErr) {
    throw new RpcError('InvalidParams', slugErr)
  }

  const isExternal = isExternalAgent(params)

  // provider_id 和 builtin_model 互斥校验
  if (!isExternal && provider_id && builtin_model) {
    throw new RpcError('InvalidParams', 'provider_id 和 builtin_model 不能同时设置')
  }

  const dir = beeDir(id)
  if (!isExternal) mkdirSync(dir, { recursive: true })

  try {
    return createAgent(getDatabase(), {
      id,
      display_name,
      provider_id: isExternal ? '' : provider_id,
      builtin_model: isExternal ? '' : builtin_model,
      description,
      runtime_type: isExternal ? EXTERNAL_RUNTIME_TYPE : runtime_type,
      message_delivery_script: isExternal ? message_delivery_script?.trim() : null,
      order,
    })
  } catch (e: unknown) {
    try {
      if (!isExternal) rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
    const err = e as { code?: string }
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      throw new RpcError('AgentExists', `Agent "${id}" 已存在`)
    }
    throw new RpcError('InternalError', errorMessage(e))
  }
}

export const handleAgentUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/update', AgentUpdateParamsSchema, rawParams)

  const updatesExternalConfig =
    params.message_delivery_script !== undefined ||
    params.provider_id !== undefined ||
    params.builtin_model !== undefined
  const existing = updatesExternalConfig ? getAgent(getDatabase(), params.id) : undefined
  if (updatesExternalConfig && !existing) throw new RpcError('AgentNotFound', 'Agent 不存在')
  if (existing) {
    const issue = validateExternalAgentUpdate(existing, params)
    if (issue) throw new RpcError('InvalidParams', issue)
  }

  // provider_id 和 builtin_model 互斥校验（合并当前值后检查）
  if (params.provider_id !== undefined || params.builtin_model !== undefined) {
    const current = existing!
    const finalProviderId =
      params.provider_id !== undefined ? params.provider_id : current.provider_id
    const finalBuiltinModel =
      params.builtin_model !== undefined ? params.builtin_model : current.builtin_model
    if (finalProviderId && finalBuiltinModel) {
      throw new RpcError('InvalidParams', 'provider_id 和 builtin_model 不能同时设置')
    }
  }

  const cleanUpdates: Record<string, unknown> = {}
  if (params.display_name !== undefined) cleanUpdates.display_name = params.display_name
  if (params.provider_id !== undefined) cleanUpdates.provider_id = params.provider_id
  if (params.builtin_model !== undefined) cleanUpdates.builtin_model = params.builtin_model
  if (params.description !== undefined) cleanUpdates.description = params.description
  if (params.message_delivery_script !== undefined) {
    cleanUpdates.message_delivery_script = params.message_delivery_script.trim()
  }
  if (params.order !== undefined) cleanUpdates.order = params.order
  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const agent = updateAgent(
    getDatabase(),
    params.id,
    cleanUpdates as Parameters<typeof updateAgent>[2],
  )
  if (!agent) {
    throw new RpcError('AgentNotFound', 'Agent 不存在')
  }
  return agent
}

export const handleAgentDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('agent/delete', AgentDeleteParamsSchema, rawParams)

  const deleted = deleteAgent(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('AgentNotFound', 'Agent 不存在')
  }
  try {
    const dir = beeDir(params.id)
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // best-effort
  }
  return AckDeletedSchema.parse({ deleted: true })
}

export const handleAgentTestMessageDelivery: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound(
    'agent/testMessageDelivery',
    AgentTestMessageDeliveryParamsSchema,
    rawParams,
  )
  const startedAt = Date.now()
  try {
    await runMessageDeliveryScript(params.message_delivery_script, {
      id: startedAt,
      content: '这是一条 BeeCodeAI 外部 Agent 测试消息。',
      createdAt: new Date(startedAt).toISOString(),
      taskId: 'beecodeai-test_1',
      taskTitle: '外部 Agent 消息投递测试',
      repoId: 'beecodeai-test',
      authorId: 'boss',
    })
    return { ok: true, duration_ms: Date.now() - startedAt }
  } catch (error) {
    return {
      ok: false,
      error: errorMessage(error),
      duration_ms: Date.now() - startedAt,
    }
  }
}

// ─── Self-Test ──────────────────────────────────────────────────────────

/** sessionFailedEmitter 触发的失败事件 */
interface SessionFailedEvent {
  sessionId: string
  taskId: string | null
  errorMessage: string
}

/** 系统自检用 Repo ID */
const SELF_TEST_REPO_ID = '__system_test__'

/** 自检超时时间（ms），小于前端 HTTP 超时 60s，为后端 Session/Task 清理留出时间 */
const SELF_TEST_TIMEOUT_MS = 45_000

/** 并发保护：同一 Agent 同时只能有一个自检 */
const selfTestInFlight = new Set<string>()

export const handleAgentSelfTest: RpcHandler = async (ctx, rawParams) => {
  const params = parseInbound('agent/selfTest', AgentSelfTestParamsSchema, rawParams)
  const db = getDatabase()

  // 1. 校验 Agent
  const agent = getAgent(db, params.agent_id)
  if (!agent) {
    throw new RpcError('AgentNotFound', 'Agent 不存在')
  }
  if (!agent.provider_id && !agent.builtin_model) {
    // 内置模型默认（builtin_model=""）也是有效配置；完全没配 provider 也没配模型才报错
    const { BUILTIN_MODEL_RUNTIME_TYPES } = await import('../runtime/manager')
    if (!BUILTIN_MODEL_RUNTIME_TYPES.has(agent.runtime_type)) {
      throw new RpcError('InvalidParams', 'Agent 未配置 Provider，请先在 Agent 编辑页绑定 Provider')
    }
  }

  // 并发保护
  if (selfTestInFlight.has(agent.id)) {
    throw new RpcError('InvalidParams', '该 Agent 正在进行自检，请等待完成后再试')
  }
  selfTestInFlight.add(agent.id)

  // 外层作用域声明，确保 finally 可访问做 best-effort 清理
  let task: ReturnType<typeof createTask> | undefined
  let sessionId: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let taskListener: ((event: TaskEvent) => void) | undefined
  let emitterListener: ((e: SessionFailedEvent) => void) | undefined
  let unsubscribeProjectedLifecycle: (() => void) | undefined

  try {
    // 2. 确保 test repo 存在（幂等，处理并发竞态）
    let testRepo = getRepo(db, SELF_TEST_REPO_ID)
    if (!testRepo) {
      try {
        testRepo = createRepo(db, {
          id: SELF_TEST_REPO_ID,
          repo_type: 'test',
          description: '系统自检代码库',
        })
      } catch (e) {
        // 并发竞态：另一个自检已创建 → 重新读取
        if ((e as { code?: string }).code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
          testRepo = getRepo(db, SELF_TEST_REPO_ID)!
        } else {
          throw e
        }
      }
    }

    // 3. 创建自检 Task
    task = createTask(db, {
      repo_id: SELF_TEST_REPO_ID,
      title: `[自检] ${agent.display_name}`,
    })

    const startedAt = Date.now()
    let settled = false
    let agentComment: string | undefined
    let cleanResult = false
    let cleanTerminalSeq: number | undefined
    let finish:
      | ((result: {
          ok: boolean
          agent_comment?: string
          error?: string
          failure_reason?: string
          comment_received: boolean
          clean_completion: boolean
          turn_result: 'none' | 'success' | 'error' | 'aborted'
          turn_terminal_seq?: number
        }) => void)
      | undefined
    let turnResult: 'none' | 'success' | 'error' | 'aborted' = 'none'

    type SelfTestResult = Parameters<NonNullable<typeof finish>>[0]

    function settle(
      result: Omit<SelfTestResult, 'comment_received' | 'clean_completion' | 'turn_result'>,
    ): void {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      finish?.({
        ...result,
        comment_received: agentComment !== undefined,
        clean_completion: cleanResult && cleanTerminalSeq !== undefined,
        turn_result: turnResult,
        ...(cleanTerminalSeq === undefined ? {} : { turn_terminal_seq: cleanTerminalSeq }),
      })
    }

    function trySettleSuccess(): void {
      if (agentComment === undefined || !cleanResult || cleanTerminalSeq === undefined) return
      settle({ ok: true, agent_comment: agentComment })
    }

    function resultError(data: Record<string, unknown>): string {
      if (Array.isArray(data.errors)) {
        const errors = data.errors.filter(
          (item): item is string => typeof item === 'string' && item.length > 0,
        )
        if (errors.length > 0) return errors.join('; ')
      }
      return typeof data.result === 'string' && data.result.length > 0
        ? data.result
        : 'Agent 执行出错'
    }

    // 4. 预订阅 sessionFailedEmitter（在 handleCommentCreate 之前，捕获同步启动失败）
    emitterListener = (e: SessionFailedEvent) => {
      if (e.taskId !== task!.id) return
      sessionId ??= e.sessionId
      settle({
        ok: false,
        failure_reason: 'startup_failed',
        error: `Agent session 启动失败：${e.errorMessage}`,
      })
    }
    sessionFailedEmitter.on('failed', emitterListener!)

    // 5. 注册 task 事件监听 + 超时
    const resultPromise = new Promise<{
      ok: boolean
      agent_comment?: string
      error?: string
      failure_reason?: string
      comment_received: boolean
      clean_completion: boolean
      turn_result: 'none' | 'success' | 'error' | 'aborted'
      turn_terminal_seq?: number
    }>((resolve) => {
      finish = resolve
      timer = setTimeout(() => {
        const sessionState = sessionId ? ctx.registry.get(sessionId)?.status : 'unknown'
        const hasCleanCompletion = cleanResult && cleanTerminalSeq !== undefined
        const failureReason =
          agentComment === undefined && !hasCleanCompletion
            ? 'timeout_missing_comment_and_completion'
            : agentComment === undefined
              ? 'timeout_missing_comment'
              : 'timeout_missing_clean_completion'
        settle({
          ok: false,
          failure_reason: failureReason,
          error: `超时：Agent 在 ${SELF_TEST_TIMEOUT_MS / 1000} 秒内未同时完成目标评论与 clean turn completion (session: ${sessionState})`,
        })
      }, SELF_TEST_TIMEOUT_MS)

      taskListener = (event: TaskEvent) => {
        if (
          event.type === 'comment' &&
          event.author_type === 'agent' &&
          event.author_id === agent.id
        ) {
          agentComment ??= event.content || ''
          trySettleSuccess()
        }
        // system comment 不再在此判断失败——启动失败由 sessionFailedEmitter 处理，
        // writeSystemComment 的非致命警告不会触发 markSessionFailed → 不会误判
      }
    })

    try {
      registerTaskEventListener(task!.id, taskListener!)
      unsubscribeProjectedLifecycle = ctx.registry.subscribeProjectedLifecycle(
        (event: ProjectedSessionLifecycleEvent) => {
          if (event.taskId !== task!.id || event.agentId !== agent.id) return
          sessionId ??= event.sessionId
          if (sessionId !== event.sessionId) return

          if (event.type === 'session-terminal') {
            if (event.fact.reason === 'dead') {
              turnResult = 'error'
              settle({
                ok: false,
                failure_reason: 'session_dead',
                error: event.fact.message || 'Session 进程异常终止',
              })
            }
            return
          }

          if (event.type === 'result') {
            const data =
              event.data !== null && typeof event.data === 'object' && !Array.isArray(event.data)
                ? (event.data as Record<string, unknown>)
                : {}
            const terminalReason = data.terminal_reason
            if (terminalReason === 'aborted_streaming' || terminalReason === 'aborted_tools') {
              turnResult = 'aborted'
              settle({
                ok: false,
                failure_reason: 'turn_aborted',
                error: `Agent 回合被中断：${terminalReason}`,
              })
              return
            }
            if (data.is_error === true || data.subtype !== 'success') {
              turnResult = 'error'
              settle({
                ok: false,
                failure_reason: 'turn_error',
                error: resultError(data),
              })
              return
            }
            if (terminalReason !== undefined && terminalReason !== 'completed') {
              turnResult = 'error'
              settle({
                ok: false,
                failure_reason: 'unclean_turn_completion',
                error: `Agent 回合未 clean completion：${String(terminalReason)}`,
              })
              return
            }
            turnResult = 'success'
            cleanResult = true
            trySettleSuccess()
            return
          }

          if (event.fact.outcome === 'turn-error') {
            turnResult = 'error'
            settle({
              ok: false,
              failure_reason: 'turn_error',
              error: event.fact.errorMessage || 'Agent 执行出错',
            })
            return
          }
          cleanTerminalSeq ??= event.seq
          trySettleSuccess()
        },
      )
    } catch (error) {
      settle({
        ok: false,
        failure_reason: 'listener_registration_failed',
        error: `自检监听注册失败: ${error instanceof Error ? error.message : String(error)}`,
      })
    }

    if (settled) {
      const result = await resultPromise
      return { ...result, duration_ms: Date.now() - startedAt, task_id: task.id }
    }

    // 6. 触发：@Agent + 发评论，再显式等待自检所需的 Session 就绪
    try {
      await handleCommentCreate(ctx, {
        task_id: task!.id,
        content: `[@${agent.id}](mention://agent/${agent.id}) 请评论回复"收到"`,
        author_type: 'human',
      })
      await getTaskSessionCoordinator(ctx.registry).ensureAgentSessionReady(task!.id, agent.id)
    } catch (e) {
      settle({
        ok: false,
        failure_reason: 'startup_failed',
        error: `自检启动失败: ${e instanceof Error ? e.message : String(e)}`,
      })
    }

    // 7. 找到 session，供结果证据和 finally 清理使用。投影监听已在触发前注册。
    const sessions = listSessions(db, { taskId: task!.id, agentId: agent.id })
    const session = sessions.find((s) => s.ended_at === null)
    if (session) sessionId ??= session.id

    // 8. 等待结果
    const result = await resultPromise
    return {
      ...result,
      duration_ms: Date.now() - startedAt,
      task_id: task!.id,
      session_id: sessionId,
    }
  } finally {
    // best-effort 清理，每一步独立 try/catch，确保 selfTestInFlight 一定释放
    try {
      if (timer) clearTimeout(timer)
    } catch {
      /* best-effort */
    }
    try {
      if (taskListener && task) unregisterTaskEventListener(task.id, taskListener)
    } catch {
      /* best-effort */
    }
    try {
      if (emitterListener) sessionFailedEmitter.off('failed', emitterListener)
    } catch {
      /* best-effort */
    }
    try {
      unsubscribeProjectedLifecycle?.()
    } catch {
      /* best-effort */
    }
    try {
      if (sessionId) {
        await getTaskSessionCoordinator(ctx.registry).stopSession(sessionId, 'close')
      }
    } catch {
      /* best-effort */
    }
    try {
      if (task) closeTask(db, task.id)
    } catch {
      /* best-effort */
    }
    selfTestInFlight.delete(agent.id)
  }
}
