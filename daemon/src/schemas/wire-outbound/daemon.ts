/**
 * Wire outbound — daemon 管理返回值 schema
 *
 * Runtime capability information
 */

import { z } from 'zod'

export const RuntimeInfoSchema = z.object({
  type: z.string(),
  supportsBuiltinModels: z.boolean(),
  included: z.boolean(),
  deliveryLevel: z.enum(['required', 'bestEffort']),
  execution: z.enum(['embedded', 'externalProduct']),
  registered: z.boolean(),
  availability: z.enum(['available', 'unavailable']),
  installable: z.boolean(),
  installing: z.boolean(),
  installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
  installElapsedMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  errorDetail: z.string().optional(),
  unavailableReason: z.string().optional(),
  version: z.string().optional(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().optional(),
})
export type RuntimeInfoOut = z.infer<typeof RuntimeInfoSchema>
