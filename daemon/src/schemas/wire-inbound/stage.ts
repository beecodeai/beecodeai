/**
 * Wire inbound params schemas — stage handlers
 *
 * mentioned_agent_ids 由后端从 auto_comment 中自动提取，前端无需传入。
 */

import { z } from 'zod'
import { SlugSchema } from '../../api-helpers'

export const StageListParamsSchema = z.object({}).strict()
export type StageListParams = z.infer<typeof StageListParamsSchema>

export const StageGetParamsSchema = z.object({
  id: SlugSchema,
})
export type StageGetParams = z.infer<typeof StageGetParamsSchema>

export const StageCreateParamsSchema = z.object({
  id: SlugSchema,
  auto_comment: z.string().optional(),
  boss_only: z.boolean().optional(),
})
export type StageCreateParams = z.infer<typeof StageCreateParamsSchema>

export const StageUpdateParamsSchema = z.object({
  id: SlugSchema,
  auto_comment: z.string().optional(),
  boss_only: z.boolean().optional(),
})
export type StageUpdateParams = z.infer<typeof StageUpdateParamsSchema>

export const StageDeleteParamsSchema = z.object({
  id: SlugSchema,
})
export type StageDeleteParams = z.infer<typeof StageDeleteParamsSchema>
