/**
 * Wire outbound — repo CRUD 返回值 schema
 *
 * 校验 listRepos/getRepo/createRepo/updateRepo 出口。
 * 形状与 src/db/repos.ts RepoRow 对齐。
 */

import { z } from 'zod'

export const RepoRowSchema = z.object({
  id: z.string(),
  repo_type: z.string(),
  git_url: z.string().nullable(),
  branch: z.string(),
  description: z.string().nullable(),
  /** 工作子目录（相对路径），用于 Monorepo 支持；null 表示使用仓库根目录 */
  subdirectory: z.string().nullable(),
  /** 固定本地路径（仅 repo_type='local_path' 时使用） */
  local_path: z.string().nullable(),
  /** 是否允许执行 .beecodeai/init.sh 初始化脚本（安全 opt-in，默认关闭） */
  allow_init_script: z.boolean(),
  init_sh: z.string().nullable(),
  workdir_cache_json: z.string().nullable(),
  /** 关联的凭据 ID 列表 */
  credential_ids: z.array(z.string()),
  created_at: z.number(),
  updated_at: z.number(),
})

export type RepoRowOut = z.infer<typeof RepoRowSchema>

export const RepoListRowSchema = RepoRowSchema.omit({
  init_sh: true,
  workdir_cache_json: true,
}).extend({
  init_source: z.enum(['repo_file', 'database']),
  workdir_cache_source: z.enum(['repo_file', 'database']),
})

export type RepoListRowOut = z.infer<typeof RepoListRowSchema>
