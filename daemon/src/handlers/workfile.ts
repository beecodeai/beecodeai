import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { BinaryResult } from '../binary-result'
import type { RpcHandler } from '../rpc'
import { ValidatedWorkfileSchema } from '../schemas/wire-outbound/workfile'
import type { OpenedWorkfile, ValidatedWorkfile, WorkfileRange } from '../services/workfile-service'

const sessionId = z.number().int().positive().safe()
const path = z.string().min(1).max(32_768)
const range = z
  .object({
    start: z.number().int().nonnegative().safe(),
    end: z.number().int().nonnegative().safe(),
  })

  .refine((value) => value.end >= value.start)

export interface WorkfileOperations {
  validate(sessionId: number, candidatePath: string): Promise<ValidatedWorkfile>
  open(canonicalPath: string, range?: WorkfileRange): Promise<OpenedWorkfile>
}

export function createWorkfileHandlers(operations: WorkfileOperations): {
  validate: RpcHandler
  read: RpcHandler<Record<string, unknown>, BinaryResult>
} {
  return {
    validate: async (_ctx, raw) => {
      const params = parseInbound(
        'daemon/workfile/validate',
        z.object({ sessionId, candidatePath: path }),
        raw,
      )
      return ValidatedWorkfileSchema.parse(
        await operations.validate(params.sessionId, params.candidatePath),
      )
    },
    read: async (_ctx, raw) => {
      const params = parseInbound(
        'daemon/workfile/read',
        z.object({ canonicalPath: path, range: range.optional() }),
        raw,
      )
      return { kind: 'binary', ...(await operations.open(params.canonicalPath, params.range)) }
    },
  }
}
