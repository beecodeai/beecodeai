import { z } from 'zod'
import { parseInbound } from '../api-helpers'
import type { ComputerConfigRead } from '../computer/config'
import { RpcError, type RpcHandler } from '../rpc'

const HealthSchema = z
  .object({
    computerId: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0, 'computerId must not be blank'),
  })
  .strict()
export function createComputerHealthHandler(
  getConfig: () => ComputerConfigRead,
  buildId?: string,
): RpcHandler {
  return async (_ctx, raw) => {
    const params = parseInbound('daemon/computer/health', HealthSchema, raw)
    const read = getConfig()
    if (!read.valid)
      throw new RpcError('InvalidParams', 'Computer configuration is invalid', {
        issues: read.issues,
      })
    if (params.computerId !== read.config.computerId)
      throw new RpcError('InvalidParams', 'computerId does not match this Daemon')
    return {
      ok: true,
      computerId: read.config.computerId,
      ...(buildId ? { buildId } : {}),
    }
  }
}
