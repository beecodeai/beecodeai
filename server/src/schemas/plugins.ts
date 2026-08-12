/**
 * Plugin 配置类型 zod schema
 */

import { z } from 'zod'

export const SdkPluginConfigSchema = z.object({
  name: z.string(),
  path: z.string(),
  source: z.string().optional(),
})

export type SdkPluginConfig = z.infer<typeof SdkPluginConfigSchema>
