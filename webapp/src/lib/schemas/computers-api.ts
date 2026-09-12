import { z } from 'zod'
import { BuildIdSchema } from './build-id'
import { DaemonResourceSchema, RuntimeInfoSchema } from './computer-capabilities'

export const ComputerSchema = z.object({
  id: z.number().int().positive().safe(),
  name: z.string(),
  reachability: z.enum(['unknown', 'online', 'offline']),
  lastSeenAt: z.number().nullable(),
  ownerUserId: z.number().int().positive().safe().nullable(),
  ownerDisplayName: z.string().nullable(),
  deletedAt: z.number().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type Computer = z.infer<typeof ComputerSchema>
export const SkillListItemSchema = z
  .object({ name: z.string(), title: z.string().nullable(), description: z.string().nullable() })
  .strict()
export const SkillListSchema = z.object({ items: SkillListItemSchema.array() }).strict()
export type SkillListItem = z.infer<typeof SkillListItemSchema>

export const CreateComputerResultSchema = z.object({
  computerId: z.number().int().positive().safe(),
})
export type CreateComputerResult = z.infer<typeof CreateComputerResultSchema>

export const InstallConfigResultSchema = z.object({
  computerId: z.number().int().positive().safe(),
  serverUrl: z.string().min(1),
  daemonInstallConfig: z.string().regex(/^beecodeai_[A-Za-z0-9_-]+$/),
  expiresAt: z.number(),
})
export type InstallConfigResult = z.infer<typeof InstallConfigResultSchema>

export const DeleteComputerResultSchema = z.object({ deleted: z.literal(true) })
export type DeleteComputerResult = z.infer<typeof DeleteComputerResultSchema>

export const ComputerStatusSchema = z.object({
  ok: z.literal(true),
  computerId: z.number().int().positive().safe(),
  instanceId: z.string().min(1),
  buildId: BuildIdSchema.optional(),
})
export type ComputerStatus = z.infer<typeof ComputerStatusSchema>

export const ComputerResourceSchema = DaemonResourceSchema
export type ComputerResource = z.infer<typeof ComputerResourceSchema>

export const ComputerRuntimeInfoSchema = z.object({ items: z.array(RuntimeInfoSchema) })
export type ComputerRuntimeInfo = z.infer<typeof ComputerRuntimeInfoSchema>
