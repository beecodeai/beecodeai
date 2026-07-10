/**
 * Wire outbound — data-source CRUD 返回值 schema
 *
 * 全部返回明文 env_text。前端负责 display masking。
 */
import { z } from 'zod'

export const DataSourceRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  env_text: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
})

export type DataSourceRowOut = z.infer<typeof DataSourceRowSchema>
