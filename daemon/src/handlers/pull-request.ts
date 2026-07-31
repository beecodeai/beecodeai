import { parseInbound } from '../api-helpers'
import { getDatabase } from '../db/database'
import { getTask } from '../db/tasks'
import { ErrorCode, RpcError, type RpcHandler } from '../rpc'
import {
  PullRequestMergeParamsSchema,
  PullRequestViewParamsSchema,
} from '../schemas/wire-inbound/pull-request'
import {
  PullRequestMergeResultSchema,
  PullRequestSnapshotSchema,
} from '../schemas/wire-outbound/pull-request'
import {
  createPullRequestAdapterRegistry,
  PullRequestCliUnavailableError,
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
import { resolveRealBin } from '../services/real-bin'
import { handleTaskEvent } from './task-event'

const pullRequestViewService = new PullRequestViewService()
const pullRequestMergeService = new PullRequestMergeService({
  registry: createPullRequestAdapterRegistry({
    command: runPullRequestCommand,
    resolveBinary: resolveRealBin,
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
  if (!resolvePullRequestUrl(params.url)) {
    throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
  }
  try {
    return PullRequestSnapshotSchema.parse(await pullRequestViewService.view(params.url))
  } catch (error) {
    if (error instanceof UnsupportedPullRequestUrlError) {
      throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
    }
    if (error instanceof PullRequestCliUnavailableError) {
      throw new RpcError(ErrorCode.PullRequestViewFailed, '平台 CLI 不可用')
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
  if (!resolvePullRequestUrl(params.url)) {
    throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
  }

  try {
    return PullRequestMergeResultSchema.parse(
      await pullRequestMergeService.merge(params.task_id, params.url),
    )
  } catch (error) {
    if (error instanceof UnsupportedPullRequestMergeUrlError) {
      throw new RpcError(ErrorCode.UnsupportedPullRequestPlatform, '不支持此 PR/MR URL')
    }
    if (error instanceof PullRequestCliUnavailableError) {
      throw new RpcError(ErrorCode.PullRequestMergeFailed, '平台 CLI 不可用')
    }
    if (error instanceof PullRequestPostViewError) {
      throw new RpcError(ErrorCode.PullRequestMergeFailed, error.message, {
        phase: 'post_view',
        cli_succeeded: error.cli_succeeded,
        cli_diagnostic: error.cli_diagnostic,
        diagnostic: error.diagnostic,
      })
    }
    throw new RpcError(
      ErrorCode.PullRequestMergeFailed,
      error instanceof Error ? `合并 PR/MR 失败：${error.message}` : '合并 PR/MR 失败',
    )
  }
}
