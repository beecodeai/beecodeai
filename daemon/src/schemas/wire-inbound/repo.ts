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

/**
 * 工作子目录字段 schema — 所有入口共用归一逻辑。
 *
 * - undefined（字段缺失）→ 透传，update 不更新 / create 用默认 null
 * - null → 显式清空
 * - "" → 归一为 null（等价清空）
 * - " daemon " → 归一为 "daemon"（去除首尾空白）
 * - 不做 "null" 字符串特殊处理（它是合法子目录名）
 */
const SubdirectoryFieldSchema = z
  .string()
  .nullable()
  .optional()
  .transform((v) => {
    if (v == null) return v
    const t = v.trim()
    return t === '' ? null : t
  })

export const RepoCreateParamsSchema = z.object({
  id: SlugSchema,
  git_url: z.string().optional(),
  branch: z.string().optional(),
  description: z.string().optional(),
  subdirectory: SubdirectoryFieldSchema,
})
export type RepoCreateParams = z.infer<typeof RepoCreateParamsSchema>

export const RepoUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Repo ID'),
  git_url: z.string().optional(),
  branch: z.string().optional(),
  description: z.string().optional(),
  subdirectory: SubdirectoryFieldSchema,
})
export type RepoUpdateParams = z.infer<typeof RepoUpdateParamsSchema>

export const RepoDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Repo ID'),
})
export type RepoDeleteParams = z.infer<typeof RepoDeleteParamsSchema>
