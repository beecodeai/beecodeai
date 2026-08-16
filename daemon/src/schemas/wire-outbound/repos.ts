/**
 * Wire outbound — repo CRUD 返回值 schema
 *
 * 校验 listRepos/getRepo/createRepo/updateRepo 出口。
 * 形状与 src/db/repos.ts RepoRow 对齐。
 */

import { z } from 'zod'

export const RepoRowSchema = z.object({
  id: z.number().int().positive().safe(),
  name: z.string(),
  repoType: z.string(),
  computerId: z.number().int().positive().safe().nullable(),
  gitUrl: z.string().nullable(),
  branch: z.string(),
  description: z.string().nullable(),
  /** 工作子目录（相对路径），用于 Monorepo 支持；null 表示使用仓库根目录 */
  subdirectory: z.string().nullable(),
  /** 固定本地路径（仅 repoType='local_path' 时使用） */
  localPath: z.string().nullable(),
  /** 是否允许执行 .beecodeai/init.sh 初始化脚本（安全 opt-in，默认关闭） */
  allowInitScript: z.boolean(),
  initSh: z.string().nullable(),
  workdirCacheJson: z.string().nullable(),
  /** 关联的凭证 ID 列表 */
  credentialIds: z.array(z.number().int().positive().safe()),
  createdAt: z.number(),
  updatedAt: z.number(),
})

export type RepoRowOut = z.infer<typeof RepoRowSchema>

export const RepoListRowSchema = RepoRowSchema.omit({
  initSh: true,
  workdirCacheJson: true,
}).extend({
  initSource: z.enum(['repo_file', 'database']),
  workdirCacheSource: z.enum(['repo_file', 'database']),
})

export type RepoListRowOut = z.infer<typeof RepoListRowSchema>
