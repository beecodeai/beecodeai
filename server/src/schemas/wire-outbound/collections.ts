/**
 * Wire outbound — collection CRUD 返回值 schema
 *
 * 校验 listCollections/getCollection/createCollection/updateCollection 出口。
 * 形状与 src/db/collections.ts CollectionRow 对齐。
 */

import { z } from 'zod'

export const CollectionRowSchema = z.object({
  id: z.number(),
  name: z.string(),
  repo_ids: z.array(z.string()),
  order: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
})

export type CollectionRowOut = z.infer<typeof CollectionRowSchema>
