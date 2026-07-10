/**
 * Wire inbound params schemas — data-source CRUD handlers
 */
import { z } from 'zod'
import { SlugSchema } from '../../api-helpers'

export const DataSourceListParamsSchema = z.object({}).strict()
export type DataSourceListParams = z.infer<typeof DataSourceListParamsSchema>

export const DataSourceGetParamsSchema = z.object({
  id: z.string().min(1, '缺少 Data Source ID'),
})
export type DataSourceGetParams = z.infer<typeof DataSourceGetParamsSchema>

export const DataSourceCreateParamsSchema = z.object({
  id: SlugSchema,
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  env_text: z.string().optional(),
})
export type DataSourceCreateParams = z.infer<typeof DataSourceCreateParamsSchema>

export const DataSourceUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Data Source ID'),
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  env_text: z.string().optional(),
})
export type DataSourceUpdateParams = z.infer<typeof DataSourceUpdateParamsSchema>

export const DataSourceDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Data Source ID'),
})
export type DataSourceDeleteParams = z.infer<typeof DataSourceDeleteParamsSchema>
