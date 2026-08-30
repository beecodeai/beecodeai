/**
 * Wire inbound params schemas — runtime handlers
 */
import { z } from 'zod'
import { RUNTIME_TYPES } from '../../runtime/manager'

export const RuntimeListModelsParamsSchema = z
  .object({
    runtimeType: z.enum(RUNTIME_TYPES),
  })
  .strict()

export const RuntimeInfoParamsSchema = z.object({}).strict()
export const RuntimeInstallParamsSchema = z
  .object({
    runtimeType: z.enum(RUNTIME_TYPES),
  })
  .strict()
export type RuntimeListModelsParams = z.infer<typeof RuntimeListModelsParamsSchema>
