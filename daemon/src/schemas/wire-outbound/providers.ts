/**
 * Wire outbound — providers/getConfig 返回值 schema
 */

import { z } from 'zod'

export const ProvidersConfigSchema = z.object({
  providers: z.record(z.string(), z.unknown()),
  currentProvider: z.string().nullable(),
  settingsEnv: z.record(z.string(), z.string()),
})

export type ProvidersConfigOut = z.infer<typeof ProvidersConfigSchema>
