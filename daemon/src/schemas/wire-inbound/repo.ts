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

/** Repo 类型：git（Git 仓库）| local_path（固定本地路径） */
export const RepoTypeSchema = z.enum(['git', 'local_path'])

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

/**
 * 固定本地路径字段 schema。
 *
 * 归一规则：
 * - undefined（字段缺失）→ 透传
 * - null / "" → 归一为 null
 * - " ~/my-project " → 去除首尾空白后保留（~ 展开在处理层进行）
 * - 必须是绝对路径或以 ~ 开头，拒绝普通相对路径
 */
const LocalPathFieldSchema = z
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
  repo_type: RepoTypeSchema.optional(),
  git_url: z.string().optional(),
  branch: z.string().optional(),
  description: z.string().optional(),
  subdirectory: SubdirectoryFieldSchema,
  local_path: LocalPathFieldSchema,
  allow_init_script: z.boolean().optional(),
  /** DB override for .beecodeai/init.sh; null selects repository file */
  init_sh: z.string().nullable().optional(),
  /** DB override for .beecodeai/workdir-cache.json; null selects repository file */
  workdir_cache_json: z.string().nullable().optional(),
  /** 关联的凭据 ID 列表 */
  credential_ids: z.array(z.string()).optional(),
})
export type RepoCreateParams = z.infer<typeof RepoCreateParamsSchema>

export const RepoUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Repo ID'),
  repo_type: RepoTypeSchema.optional(),
  git_url: z.string().optional(),
  branch: z.string().optional(),
  description: z.string().optional(),
  subdirectory: SubdirectoryFieldSchema,
  local_path: LocalPathFieldSchema,
  allow_init_script: z.boolean().optional(),
  /** DB override for .beecodeai/init.sh; null selects repository file */
  init_sh: z.string().nullable().optional(),
  /** DB override for .beecodeai/workdir-cache.json; null selects repository file */
  workdir_cache_json: z.string().nullable().optional(),
  /** 关联的凭据 ID 列表 */
  credential_ids: z.array(z.string()).optional(),
})
export type RepoUpdateParams = z.infer<typeof RepoUpdateParamsSchema>

export const RepoDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Repo ID'),
})
export type RepoDeleteParams = z.infer<typeof RepoDeleteParamsSchema>
