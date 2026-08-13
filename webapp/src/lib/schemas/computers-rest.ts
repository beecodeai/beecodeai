import { z } from 'zod'
import { DaemonResourceSchema, RuntimeInfoSchema } from './computer-capabilities'

export const ComputerSchema = z.object({
  id: z.string().min(1),
  display_name: z.string(),
  deleted_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type Computer = z.infer<typeof ComputerSchema>

export const CreateComputerResultSchema = z.object({
  computer_id: z.string().min(1),
  install_command: z.string().min(1),
})
export type CreateComputerResult = z.infer<typeof CreateComputerResultSchema>

export const DeleteComputerResultSchema = z.object({ deleted: z.literal(true) })
export type DeleteComputerResult = z.infer<typeof DeleteComputerResultSchema>

export const ComputerStatusSchema = z.object({ online: z.literal(true) }).passthrough()
export type ComputerStatus = z.infer<typeof ComputerStatusSchema>

export const ComputerResourceSchema = DaemonResourceSchema
export type ComputerResource = z.infer<typeof ComputerResourceSchema>

export const ComputerRuntimeInfoSchema = z.object({ runtime_infos: z.array(RuntimeInfoSchema) })
export type ComputerRuntimeInfo = z.infer<typeof ComputerRuntimeInfoSchema>
