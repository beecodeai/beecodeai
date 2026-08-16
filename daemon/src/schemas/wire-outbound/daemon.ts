/**
 * Wire outbound — daemon 管理返回值 schema
 *
 * Runtime capability information
 */

import { z } from 'zod'

export const RuntimeInfoSchema = z.object({
  type: z.string(),
  name: z.string(),
  supportsBuiltinModels: z.boolean(),
  registered: z.boolean(),
  version: z.string().optional(),
})
export type RuntimeInfoOut = z.infer<typeof RuntimeInfoSchema>
