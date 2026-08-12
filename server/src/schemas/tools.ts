/**
 * Tools 相关类型 zod schema — SlashCommand, ToolConfig, TaskBudget
 */

import { z } from 'zod'

// SlashCommand
export const SlashCommandSchema = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string(),
  aliases: z.array(z.string()).optional(),
})

export type SlashCommand = z.infer<typeof SlashCommandSchema>

// ToolConfig
export const ToolConfigSchema = z.object({
  askUserQuestion: z
    .object({
      previewFormat: z.enum(['markdown', 'html']).optional(),
    })
    .optional(),
})

export type ToolConfig = z.infer<typeof ToolConfigSchema>

// TaskBudget
export const TaskBudgetSchema = z.object({
  total: z.number(),
})

export type TaskBudget = z.infer<typeof TaskBudgetSchema>
