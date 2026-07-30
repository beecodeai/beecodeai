import { parseInbound } from '../api-helpers'
import { ErrorCode, RpcError, type RpcHandler } from '../rpc'
import { PullRequestViewParamsSchema } from '../schemas/wire-inbound/pull-request'
import { PullRequestSnapshotSchema } from '../schemas/wire-outbound/pull-request'
import { resolvePullRequestUrl } from '../services/pull-request-links'
import {
  PullRequestCliUnavailableError,
  PullRequestViewService,
  UnsupportedPullRequestUrlError,
} from '../services/pull-request-view'

const pullRequestViewService = new PullRequestViewService()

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
