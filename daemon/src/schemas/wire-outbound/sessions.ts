/** Wire outbound — session/gitStatus response schemas. */

import { z } from 'zod'

export const GitChangeSchema = z.object({
  code: z.string(),
  path: z.string(),
  oldPath: z.string().optional(),
})
export const GitStatusResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('git'),
    branch: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('branch'), name: z.string() }),
      z.object({ kind: z.literal('detached'), oid: z.string() }),
      z.object({ kind: z.literal('unborn'), name: z.string() }),
    ]),
    isClean: z.boolean(),
    changes: z.array(GitChangeSchema),
  }),
  z.object({ status: z.literal('not_git') }),
  z.object({
    status: z.literal('error'),
    reason: z.enum(['timeout', 'output_limit', 'git_not_found', 'command_failed']),
    message: z.string(),
  }),
])
export type GitStatusResponseOut = z.infer<typeof GitStatusResponseSchema>
