/**
 * Wire outbound — repo CRUD 返回值 schema
 *
 * 校验 listRepos/getRepo/createRepo/updateRepo 出口。
 * 形状与 src/db/repos.ts RepoRow 对齐。
 */

import { z } from 'zod'

export const RepoRowSchema = z.object({
  id: z.string(),
  git_url: z.string().nullable(),
  branch: z.string(),
  description: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
})

export type RepoRowOut = z.infer<typeof RepoRowSchema>
