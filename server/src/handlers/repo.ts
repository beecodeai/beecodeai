/**
 * RPC Handlers — Repo CRUD
 *
 * Handler 错误约定：
 * - 主动抛 RpcError 表达业务错误（特定错误码 + message）
 * - 其它异常由 app-builder dispatcher 兜底转 InternalError（含日志）
 * - 仅 handleRepoCreate 保留 try-catch：把 SQLite 主键冲突转 RepoExists
 *
 * 校验逻辑：
 * - repo_type='local_path' 时 local_path 必填且必须为绝对路径或以 ~ 开头
 * - repo_type='git' 时 git_url 可选（允许不配置 Git 仓库 + 跳过 clone）
 */

import { isAbsolute } from 'node:path'
import { parseInbound } from '../api-helpers'
import { validateSlug } from '../db/agents'
import { getDatabase } from '../db/database'
import { createRepo, deleteRepo, getRepo, listRepos, type RepoRow, updateRepo } from '../db/repos'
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
import { RepoListRowSchema, RepoRowSchema } from '../schemas/wire-outbound/repos'
import { validateGitUrl } from '../services/exec-utils'
import { parseWorkdirCacheConfig } from '../services/workdir-cache-config'

/** 校验 local_path 格式：必须为绝对路径或以 ~ 开头 */
function validateLocalPath(localPath: string | null | undefined): string | null {
  if (!localPath) return 'local_path 类型必须指定固定路径'
  if (!isAbsolute(localPath) && !localPath.startsWith('~')) {
    return 'local_path 必须是绝对路径或以 ~ 开头'
  }
  return null
}

/** 校验 Repo 创建/更新的业务规则 */
function validateRepoParams(
  repoType: string | undefined,
  _gitUrl: string | undefined,
  localPath: string | null | undefined,
  isUpdate: boolean,
): string | null {
  if (repoType === 'local_path') {
    // local_path 类型：local_path 必填
    const err = validateLocalPath(localPath)
    if (err) return err
  } else if (repoType === 'git' || (!repoType && !isUpdate)) {
    // git 类型（默认）：拒绝设置 local_path
    if (localPath && localPath.trim() !== '') {
      return 'git 类型不能设置 local_path，请先切换类型为 local_path'
    }
  }

  // 其他 repo_type 无效
  if (repoType && repoType !== 'git' && repoType !== 'local_path') {
    return `无效的 repo_type: ${repoType}`
  }

  return null
}

function validateWorkdirCacheConfig(raw: string | null | undefined): void {
  if (raw === null || raw === undefined) return
  try {
    parseWorkdirCacheConfig(raw)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new RpcError('InvalidParams', `workdir_cache_json 无效: ${message}`)
  }
}

function validateInitScript(raw: string | null | undefined): void {
  if (raw !== null && raw !== undefined && raw.trim() === '') {
    throw new RpcError('InvalidParams', 'init_sh 不能为空')
  }
}

function toRepoListRow(repo: RepoRow) {
  return RepoListRowSchema.parse({
    ...repo,
    init_source: repo.init_sh === null ? 'repo_file' : 'database',
    workdir_cache_source: repo.workdir_cache_json === null ? 'repo_file' : 'database',
  })
}

export const handleRepoList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('repo/list', RepoListParamsSchema, rawParams)
  return listRepos(getDatabase())
    .filter((r) => r.repo_type !== 'test')
    .map((r) => toRepoListRow(r))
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
  const {
    id,
    repo_type,
    git_url,
    branch,
    description,
    subdirectory,
    local_path,
    allow_init_script,
    credential_ids,
    init_sh,
    workdir_cache_json,
  } = params

  const slugErr = validateSlug(id)
  if (slugErr) {
    throw new RpcError('InvalidParams', slugErr)
  }

  const validationErr = validateRepoParams(repo_type, git_url, local_path, false)
  if (validationErr) {
    throw new RpcError('InvalidParams', validationErr)
  }

  // Layer 1: 最早拦截，校验 git_url 安全性
  if (git_url && (repo_type === 'git' || !repo_type)) {
    const urlError = validateGitUrl(git_url)
    if (urlError) {
      throw new RpcError('InvalidParams', urlError)
    }
  }

  validateWorkdirCacheConfig(workdir_cache_json)
  validateInitScript(init_sh)

  try {
    return RepoRowSchema.parse(
      createRepo(getDatabase(), {
        id,
        repo_type,
        git_url,
        branch,
        description,
        subdirectory,
        local_path,
        allow_init_script,
        credential_ids,
        init_sh,
        workdir_cache_json,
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

  // 获取现有 repo 以合并类型校验
  const existing = getRepo(getDatabase(), params.id)
  if (!existing) {
    throw new RpcError('RepoNotFound', 'Repo 不存在')
  }

  const cleanUpdates: Record<string, unknown> = {}
  if (params.repo_type !== undefined) cleanUpdates.repo_type = params.repo_type
  if (params.git_url !== undefined) cleanUpdates.git_url = params.git_url
  if (params.branch !== undefined) cleanUpdates.branch = params.branch
  if (params.description !== undefined) cleanUpdates.description = params.description
  if (params.subdirectory !== undefined) cleanUpdates.subdirectory = params.subdirectory
  if (params.local_path !== undefined) cleanUpdates.local_path = params.local_path
  if (params.allow_init_script !== undefined)
    cleanUpdates.allow_init_script = params.allow_init_script
  if (params.credential_ids !== undefined) cleanUpdates.credential_ids = params.credential_ids
  if (params.init_sh !== undefined) cleanUpdates.init_sh = params.init_sh
  if (params.init_sh !== undefined) validateInitScript(params.init_sh)
  if (params.workdir_cache_json !== undefined) {
    validateWorkdirCacheConfig(params.workdir_cache_json)
    cleanUpdates.workdir_cache_json = params.workdir_cache_json
  }
  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  // 校验类型切换或字段一致性
  const effectiveType = params.repo_type !== undefined ? params.repo_type : existing.repo_type
  const effectiveGitUrl = params.git_url !== undefined ? params.git_url : existing.git_url
  const effectiveLocalPath =
    params.local_path !== undefined ? params.local_path : existing.local_path

  const validationErr = validateRepoParams(
    effectiveType,
    effectiveGitUrl ?? undefined,
    effectiveLocalPath,
    true,
  )
  if (validationErr) {
    throw new RpcError('InvalidParams', validationErr)
  }

  // Layer 1: 最早拦截，校验 git_url 安全性
  if (effectiveGitUrl && effectiveType === 'git') {
    const urlError = validateGitUrl(effectiveGitUrl)
    if (urlError) {
      throw new RpcError('InvalidParams', urlError)
    }
  }

  const repo = updateRepo(
    getDatabase(),
    params.id,
    cleanUpdates as Parameters<typeof updateRepo>[2],
  )
  return RepoRowSchema.parse(repo!)
}

export const handleRepoDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('repo/delete', RepoDeleteParamsSchema, rawParams)

  const deleted = deleteRepo(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('RepoNotFound', 'Repo 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}
