/**
 * Wire inbound params schemas — repo CRUD handlers
 */

import { z } from 'zod'
import { SlugSchema } from '../../api-helpers'

export const RepoListParamsSchema = z.object({}).strict()
export type RepoListParams = z.infer<typeof RepoListParamsSchema>

export const RepoGetParamsSchema = z.object({
  id: z.string().min(1, '缺少 Repo ID'),
})
export type RepoGetParams = z.infer<typeof RepoGetParamsSchema>

export const RepoCreateParamsSchema = z.object({
  id: SlugSchema,
  git_url: z.string().optional(),
  branch: z.string().optional(),
  description: z.string().optional(),
  subdirectory: z.string().nullable().optional(),
})
export type RepoCreateParams = z.infer<typeof RepoCreateParamsSchema>

export const RepoUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Repo ID'),
  git_url: z.string().optional(),
  branch: z.string().optional(),
  description: z.string().optional(),
  subdirectory: z.string().nullable().optional(),
})
export type RepoUpdateParams = z.infer<typeof RepoUpdateParamsSchema>

export const RepoDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Repo ID'),
})
export type RepoDeleteParams = z.infer<typeof RepoDeleteParamsSchema>
