import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import { upsertPullRequestSnapshot } from '../db/pull-requests'
import { getTask } from '../db/tasks'
import { ErrorCode, RpcError, type RpcHandler } from '../rpc'
import {
  PullRequestMergeParamsSchema,
  PullRequestViewParamsSchema,
} from '../schemas/wire-inbound/pull-request'
import {
  PullRequestMergeResponseSchema,
  PullRequestMergeResultSchema,
  PullRequestSnapshotResponseSchema,
  PullRequestSnapshotSchema,
} from '../schemas/wire-outbound/pull-request'
import { isMainBranchRefspec } from '../services/command-guard-git'
import {
  createPullRequestAdapterRegistry,
  PullRequestCliUnavailableError,
  PullRequestCommandError,
  runPullRequestCommand,
} from '../services/pull-request-adapters'
import { resolvePullRequestUrl } from '../services/pull-request-links'
import {
  PullRequestMergeService,
  PullRequestPostViewError,
  UnsupportedPullRequestMergeUrlError,
} from '../services/pull-request-merge'
import {
  PullRequestViewService,
  UnsupportedPullRequestUrlError,
} from '../services/pull-request-view'
import { handleTaskEvent } from './task-event'

const pullRequestViewService = new PullRequestViewService()
const pullRequestMergeService = new PullRequestMergeService({
  registry: createPullRequestAdapterRegistry({
    command: runPullRequestCommand,
  }),
  writeAudit: async (taskId, content) => {
    await handleTaskEvent({
      id: 0,
      task_id: taskId,
      type: 'comment',
      author_id: null,
      author_type: 'system',
      author_task_id: null,
      created_at: Date.now(),
      content,
    })
  },
})

/** Reads a current platform snapshot for one explicit, URL-derived PR/MR. */
export const handlePullRequestView: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('pull-request/view', PullRequestViewParamsSchema, rawParams)
  const ref = resolvePullRequestUrl(params.url)
  if (!ref) {
    throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
  }
  try {
    const snapshot = PullRequestSnapshotSchema.parse(await pullRequestViewService.view(params.url))
    const record = upsertPullRequestSnapshot(getDatabase(), ref, snapshot, Date.now())
    return PullRequestSnapshotResponseSchema.parse({
      ...snapshot,
      last_refreshed_at: record.last_refreshed_at,
    })
  } catch (error) {
    if (error instanceof UnsupportedPullRequestUrlError) {
      throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
    }
    if (error instanceof PullRequestCliUnavailableError) {
      throw new RpcError(ErrorCode.PullRequestViewFailed, '平台工具未安装', {
        platform: error.platform,
        reason: 'not_installed',
      })
    }
    if (error instanceof PullRequestCommandError && error.reason === 'not_installed') {
      throw new RpcError(ErrorCode.PullRequestViewFailed, '平台工具未安装', {
        platform: ref.platform,
        reason: 'not_installed',
      })
    }
    if (error instanceof PullRequestCommandError) {
      throw new RpcError(ErrorCode.PullRequestViewFailed, '读取平台状态失败', {
        platform: ref.platform,
        reason: error.reason,
        diagnostic: error.message,
      })
    }
    throw new RpcError(
      ErrorCode.PullRequestViewFailed,
      error instanceof Error ? `读取 PR/MR 失败：${error.message}` : '读取 PR/MR 失败',
    )
  }
}

/** Executes one explicit URL-derived merge attempt and records a system comment on confirmed success. */
export const handlePullRequestMerge: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('pull-request/merge', PullRequestMergeParamsSchema, rawParams)
  const task = getTask(getDatabase(), params.task_id)
  if (!task) throw new RpcError(ErrorCode.TaskNotFound, '任务不存在')
  const ref = resolvePullRequestUrl(params.url)
  if (!ref) {
    throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
  }

  if (params.author_type === 'agent') {
    if (params.author_task_id !== params.task_id) {
      throw new RpcError(ErrorCode.PermissionDenied, '只能合并当前 Task 的 PR/MR')
    }
    if (task.status !== 'open') {
      throw new RpcError(ErrorCode.TaskClosed, '任务已关闭，不能执行合并')
    }
    if (!task.agent_ids.includes(params.author_id)) {
      throw new RpcError(ErrorCode.PermissionDenied, '只有当前在岗 Agent 可以执行合并')
    }
    if (task.executor_agent_id !== params.author_id) {
      throw new RpcError(ErrorCode.PermissionDenied, '只有当前 Task 的 executor 可以执行合并')
    }
  }

  try {
    const authorize =
      params.author_type === 'agent'
        ? (snapshot: { base: { label: string } }) => {
            const currentTask = getTask(getDatabase(), params.task_id)
            if (!isMainBranchRefspec(snapshot.base.label)) return
            if (
              currentTask?.status !== 'open' ||
              currentTask.executor_agent_id !== params.author_id ||
              !currentTask.agent_ids.includes(params.author_id) ||
              currentTask.privileged_mode !== true
            ) {
              throw new RpcError(
                ErrorCode.PermissionDenied,
                `目标分支 ${snapshot.base.label} 仅允许开启特权的 executor 合并`,
              )
            }
          }
        : undefined
    const result = authorize
      ? await pullRequestMergeService.merge(params.task_id, params.url, authorize)
      : await pullRequestMergeService.merge(params.task_id, params.url)
    const parsed = PullRequestMergeResultSchema.parse(result)
    const record = upsertPullRequestSnapshot(getDatabase(), ref, parsed.snapshot, Date.now())
    return PullRequestMergeResponseSchema.parse({
      ...parsed,
      snapshot: { ...parsed.snapshot, last_refreshed_at: record.last_refreshed_at },
    })
  } catch (error) {
    if (error instanceof RpcError) throw error
    if (error instanceof UnsupportedPullRequestMergeUrlError) {
      throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
    }
    if (error instanceof PullRequestCliUnavailableError) {
      throw new RpcError(ErrorCode.PullRequestMergeFailed, '平台工具未安装', {
        platform: error.platform,
        reason: 'not_installed',
      })
    }
    if (error instanceof PullRequestPostViewError) {
      throw new RpcError(ErrorCode.PullRequestMergeFailed, error.message, {
        phase: 'post_view',
        cli_succeeded: error.cli_succeeded,
        cli_diagnostic: error.cli_diagnostic,
        cli_failure_reason: error.cli_failure_reason,
        diagnostic: error.diagnostic,
      })
    }
    throw new RpcError(
      ErrorCode.PullRequestMergeFailed,
      error instanceof Error ? `合并 PR/MR 失败：${error.message}` : '合并 PR/MR 失败',
    )
  }
}
