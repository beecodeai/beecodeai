/**
 * Wire outbound — stage CRUD 返回值 schema
 *
 * 校验 listStages/getStage/createStage/updateStage 出口。
 * 形状与 src/db/stages.ts StageRow 对齐。
 */

import { z } from 'zod'

export const StageRowSchema = z.object({
  id: z.string(),
  auto_comment: z.string().nullable(),
  mentioned_agent_ids: z.array(z.string()),
  boss_only: z.boolean(),
  created_at: z.number(),
  updated_at: z.number(),
})

export type StageRowOut = z.infer<typeof StageRowSchema>
