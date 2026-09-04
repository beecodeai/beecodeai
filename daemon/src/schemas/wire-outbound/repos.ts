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
  /** 建议 Agent 关注的工作子目录；不改变 Runtime cwd */
  subdirectory: z.string().nullable(),
  /** 提示 Agent 自行进入的本地路径（仅 repoType='local_path' 时使用） */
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
