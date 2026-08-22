import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { BinaryResult } from '../binary-result'
import type { RpcHandler } from '../rpc'
import type { OpenedWorkfile, ValidatedWorkfile } from '../services/workfile-service'

const sessionId = z.number().int().positive().safe()
const path = z.string().min(1).max(32_768)

export interface WorkfileOperations {
  validate(sessionId: number, candidatePath: string): Promise<ValidatedWorkfile>
  open(canonicalPath: string): Promise<OpenedWorkfile>
}

export function createWorkfileHandlers(operations: WorkfileOperations): {
  validate: RpcHandler
  read: RpcHandler<Record<string, unknown>, BinaryResult>
} {
  return {
    validate: async (_ctx, raw) => {
      const params = parseInbound(
        'daemon/workfile/validate',
        z.object({ sessionId, candidatePath: path }).strict(),
        raw,
      )
      return operations.validate(params.sessionId, params.candidatePath)
    },
    read: async (_ctx, raw) => {
      const params = parseInbound(
        'daemon/workfile/read',
        z.object({ canonicalPath: path }).strict(),
        raw,
      )
      return { kind: 'binary', ...(await operations.open(params.canonicalPath)) }
    },
  }
}
