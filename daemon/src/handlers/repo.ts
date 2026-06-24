/**
 * RPC Handlers — Repo CRUD
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 * - 仅 handleRepoCreate 保留 try-catch：把 SQLite 主键冲突转 RepoExists
 */

import { parseInbound } from '../api-helpers'
import { validateSlug } from '../db/agents'
import { getDatabase } from '../db/database'
import { createRepo, deleteRepo, getRepo, listRepos, updateRepo } from '../db/repos'
import { errorMessage } from '../error-utils'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  RepoCreateParamsSchema,
  RepoDeleteParamsSchema,
  RepoGetParamsSchema,
  RepoListParamsSchema,
  RepoUpdateParamsSchema,
} from '../schemas/wire-inbound/repo'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'
import { RepoRowSchema } from '../schemas/wire-outbound/repos'

export const handleRepoList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('repo/list', RepoListParamsSchema, rawParams)
  return listRepos(getDatabase()).map((r) => RepoRowSchema.parse(r))
}

export const handleRepoGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('repo/get', RepoGetParamsSchema, rawParams)
  const repo = getRepo(getDatabase(), params.id)
  if (!repo) {
    throw new RpcError('RepoNotFound', 'Repo 不存在')
  }
  return RepoRowSchema.parse(repo)
}

export const handleRepoCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('repo/create', RepoCreateParamsSchema, rawParams)
  const { id, git_url, branch, description, subdirectory } = params

  const slugErr = validateSlug(id)
  if (slugErr) {
    throw new RpcError('InvalidParams', slugErr)
  }

  try {
    return RepoRowSchema.parse(
      createRepo(getDatabase(), {
        id,
        git_url,
        branch,
        description,
        subdirectory: subdirectory ?? undefined,
      }),
    )
  } catch (e: unknown) {
    const err = e as { code?: string }
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      throw new RpcError('RepoExists', `Repo "${id}" 已存在`)
    }
    throw new RpcError('InternalError', errorMessage(e))
  }
}

export const handleRepoUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('repo/update', RepoUpdateParamsSchema, rawParams)

  const cleanUpdates: Record<string, unknown> = {}
  if (params.git_url !== undefined) cleanUpdates.git_url = params.git_url
  if (params.branch !== undefined) cleanUpdates.branch = params.branch
  if (params.description !== undefined) cleanUpdates.description = params.description
  if (params.subdirectory !== undefined) {
    const val = params.subdirectory
    cleanUpdates.subdirectory = val === '' || val === null ? null : val
  }
  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const repo = updateRepo(
    getDatabase(),
    params.id,
    cleanUpdates as Parameters<typeof updateRepo>[2],
  )
  if (!repo) {
    throw new RpcError('RepoNotFound', 'Repo 不存在')
  }
  return RepoRowSchema.parse(repo)
}

export const handleRepoDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('repo/delete', RepoDeleteParamsSchema, rawParams)

  const deleted = deleteRepo(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('RepoNotFound', 'Repo 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}
