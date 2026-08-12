import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { ComputerConfigRead } from '../computer/config'
import { RpcError, type RpcHandler } from '../rpc'

const HealthSchema = z
  .object({
    computer_id: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0, 'computer_id must not be blank'),
  })
  .strict()
export function createComputerHealthHandler(getConfig: () => ComputerConfigRead): RpcHandler {
  return async (_ctx, raw) => {
    const params = parseInbound('daemon/computer/health', HealthSchema, raw)
    const read = getConfig()
    if (!read.valid)
      throw new RpcError('InvalidParams', 'Computer configuration is invalid', {
        issues: read.issues,
      })
    if (params.computer_id !== read.config.computer_id)
      throw new RpcError('InvalidParams', 'computer_id does not match this Daemon')
    return { ok: true, computer_id: read.config.computer_id }
  }
}
