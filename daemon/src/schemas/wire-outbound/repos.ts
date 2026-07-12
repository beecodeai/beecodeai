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
  /** 关联的数据源 ID 列表 */
  data_source_ids: z.array(z.string()),
  created_at: z.number(),
  updated_at: z.number(),
})

export type RepoRowOut = z.infer<typeof RepoRowSchema>
