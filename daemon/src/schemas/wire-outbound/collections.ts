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
  repoIds: z.array(z.number().int().positive().safe()),
  order: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

export type CollectionRowOut = z.infer<typeof CollectionRowSchema>
