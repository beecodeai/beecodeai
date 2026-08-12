/**
 * RPC Handlers — Credential CRUD
 *
 * 安全边界：
 * - list / create / update 只返回摘要（不含 env_text 与文件 content）
 * - get 返回完整内容（Boss 决策），但该响应 body 不得进入通用日志
 * - 写入前完整校验 env_text 上限、文件名安全、文件数、utf8/base64 内容与大小
 * - 错误只返回字段/类别，不含内容片段
 */
import { parseInbound } from '../api-helpers'
import { validateSlug } from '../db/agents'
import type { CredentialFileWrite, CredentialRow } from '../db/credentials'
import {
  createCredential,
  deleteCredential,
  getCredential,
  listCredentialFileMeta,
  listCredentialFiles,
  listCredentials,
  updateCredential,
} from '../db/credentials'
import { getDatabase } from '../db/database'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import type { CredentialFileWriteIn } from '../schemas/wire-inbound/credential'
import {
  CredentialCreateParamsSchema,
  CredentialDeleteParamsSchema,
  CredentialGetParamsSchema,
  CredentialListParamsSchema,
  CredentialUpdateParamsSchema,
} from '../schemas/wire-inbound/credential'
import { CredentialRowSchema, CredentialSummarySchema } from '../schemas/wire-outbound/credentials'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'
import { validateCredentialEnvText, validateCredentialFiles } from '../utils/credential-files'

/** 把 files 写输入校验后转为 db 写输入；失败抛 InvalidParams（错误不含内容） */
function buildFileWrites(files: CredentialFileWriteIn[]): CredentialFileWrite[] {
  const inputs = files.map((f) => ({
    name: f.name,
    content: f.content,
    contentEncoding: f.content_encoding,
  }))
  const result = validateCredentialFiles(inputs)
  if (!result.ok) throw new RpcError('InvalidParams', result.error)
  return files.map((f, i) => ({
    name: f.name,
    content: f.content,
    contentEncoding: f.content_encoding,
    sizeBytes: result.sizeBytesList[i],
  }))
}

/** 校验 env_text 上限 */
function checkEnvText(envText: string | undefined): void {
  if (envText === undefined) return
  const result = validateCredentialEnvText(envText)
  if (!result.ok) throw new RpcError('InvalidParams', result.error)
}

/** 摘要对象：list / create / update 响应（不含 env_text 与文件 content） */
function toSummary(db: ReturnType<typeof getDatabase>, row: CredentialRow) {
  return CredentialSummarySchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    env_configured: row.env_text.length > 0,
    files: listCredentialFileMeta(db, row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  })
}

/** 完整对象：get 响应（含 env_text 与文件 content） */
function toDetail(db: ReturnType<typeof getDatabase>, row: CredentialRow) {
  return CredentialRowSchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    env_text: row.env_text,
    files: listCredentialFiles(db, row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  })
}

export const handleCredentialList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('credential/list', CredentialListParamsSchema, rawParams)
  const db = getDatabase()
  return listCredentials(db).map((r) => toSummary(db, r))
}

export const handleCredentialGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('credential/get', CredentialGetParamsSchema, rawParams)
  const db = getDatabase()
  const ds = getCredential(db, params.id)
  if (!ds) {
    throw new RpcError('CredentialNotFound', 'Credential 不存在')
  }
  return toDetail(db, ds)
}

export const handleCredentialCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('credential/create', CredentialCreateParamsSchema, rawParams)

  const slugErr = validateSlug(params.id)
  if (slugErr) {
    throw new RpcError('InvalidParams', slugErr)
  }
  checkEnvText(params.env_text)
  const files = params.files !== undefined ? buildFileWrites(params.files) : undefined

  try {
    const db = getDatabase()
    const ds = createCredential(db, {
      id: params.id,
      name: params.name,
      description: params.description,
      instructions: params.instructions,
      env_text: params.env_text,
      files,
    })
    return toSummary(db, ds)
  } catch (e: unknown) {
    const err = e as { code?: string }
    if (err.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
      throw new RpcError('CredentialExists', `Credential "${params.id}" 已存在`)
    }
    throw new RpcError('InternalError', e instanceof Error ? e.message : String(e))
  }
}

export const handleCredentialUpdate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('credential/update', CredentialUpdateParamsSchema, rawParams)

  checkEnvText(params.env_text)
  const files = params.files !== undefined ? buildFileWrites(params.files) : undefined

  const cleanUpdates: Record<string, unknown> = {}
  if (params.name !== undefined) cleanUpdates.name = params.name
  if (params.description !== undefined) cleanUpdates.description = params.description
  if (params.instructions !== undefined) cleanUpdates.instructions = params.instructions
  if (params.env_text !== undefined) cleanUpdates.env_text = params.env_text
  if (files !== undefined) cleanUpdates.files = files

  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const db = getDatabase()
  const ds = updateCredential(db, params.id, cleanUpdates)
  if (!ds) {
    throw new RpcError('CredentialNotFound', 'Credential 不存在')
  }
  return toSummary(db, ds)
}

export const handleCredentialDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('credential/delete', CredentialDeleteParamsSchema, rawParams)

  const deleted = deleteCredential(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('CredentialNotFound', 'Credential 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}
