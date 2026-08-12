/**
 * Wire inbound params schemas — collection CRUD handlers
 */

import { z } from 'zod'

export const CollectionListParamsSchema = z.object({}).strict()
export type CollectionListParams = z.infer<typeof CollectionListParamsSchema>

export const CollectionGetParamsSchema = z.object({
  id: z.number().int().positive('缺少 Collection ID'),
})
export type CollectionGetParams = z.infer<typeof CollectionGetParamsSchema>

export const CollectionCreateParamsSchema = z.object({
  name: z.string().min(1, '名称不能为空').max(128),
  repo_ids: z.array(z.string()).optional(),
})
export type CollectionCreateParams = z.infer<typeof CollectionCreateParamsSchema>

export const CollectionUpdateParamsSchema = z.object({
  id: z.number().int().positive('缺少 Collection ID'),
  name: z.string().min(1).max(128).optional(),
  repo_ids: z.array(z.string()).optional(),
  order: z.number().int().optional(),
})
export type CollectionUpdateParams = z.infer<typeof CollectionUpdateParamsSchema>

export const CollectionDeleteParamsSchema = z.object({
  id: z.number().int().positive('缺少 Collection ID'),
})
export type CollectionDeleteParams = z.infer<typeof CollectionDeleteParamsSchema>
