/**
 * RPC Handlers — Credential CRUD
 */
import { parseInbound } from '../api-helpers'
import { validateSlug } from '../db/agents'
import {
  createCredential,
  deleteCredential,
  getCredential,
  listCredentials,
  updateCredential,
} from '../db/credentials'
import { getDatabase } from '../db/database'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import {
  CredentialCreateParamsSchema,
  CredentialDeleteParamsSchema,
  CredentialGetParamsSchema,
  CredentialListParamsSchema,
  CredentialUpdateParamsSchema,
} from '../schemas/wire-inbound/credential'
import { CredentialRowSchema } from '../schemas/wire-outbound/credentials'
import { AckDeletedSchema } from '../schemas/wire-outbound/flags'

export const handleCredentialList: RpcHandler = async (_ctx, rawParams) => {
  parseInbound('credential/list', CredentialListParamsSchema, rawParams)
  return listCredentials(getDatabase()).map((r) => CredentialRowSchema.parse(r))
}

export const handleCredentialGet: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('credential/get', CredentialGetParamsSchema, rawParams)
  const ds = getCredential(getDatabase(), params.id)
  if (!ds) {
    throw new RpcError('CredentialNotFound', 'Credential 不存在')
  }
  return CredentialRowSchema.parse(ds)
}

export const handleCredentialCreate: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('credential/create', CredentialCreateParamsSchema, rawParams)

  const slugErr = validateSlug(params.id)
  if (slugErr) {
    throw new RpcError('InvalidParams', slugErr)
  }

  try {
    return CredentialRowSchema.parse(
      createCredential(getDatabase(), {
        id: params.id,
        name: params.name,
        description: params.description,
        instructions: params.instructions,
        env_text: params.env_text,
      }),
    )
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

  const cleanUpdates: Record<string, unknown> = {}
  if (params.name !== undefined) cleanUpdates.name = params.name
  if (params.description !== undefined) cleanUpdates.description = params.description
  if (params.instructions !== undefined) cleanUpdates.instructions = params.instructions
  if (params.env_text !== undefined) cleanUpdates.env_text = params.env_text

  if (Object.keys(cleanUpdates).length === 0) {
    throw new RpcError('InvalidParams', '请求体为空')
  }

  const ds = updateCredential(getDatabase(), params.id, cleanUpdates)
  if (!ds) {
    throw new RpcError('CredentialNotFound', 'Credential 不存在')
  }
  return CredentialRowSchema.parse(ds)
}

export const handleCredentialDelete: RpcHandler = async (_ctx, rawParams) => {
  const params = parseInbound('credential/delete', CredentialDeleteParamsSchema, rawParams)

  const deleted = deleteCredential(getDatabase(), params.id)
  if (!deleted) {
    throw new RpcError('CredentialNotFound', 'Credential 不存在')
  }
  return AckDeletedSchema.parse({ deleted: true })
}
