/**
 * Wire inbound params schemas — credential CRUD handlers
 */
import { z } from 'zod'
import { SlugSchema } from '../../api-helpers'

export const CredentialListParamsSchema = z.object({}).strict()
export type CredentialListParams = z.infer<typeof CredentialListParamsSchema>

export const CredentialGetParamsSchema = z.object({
  id: z.string().min(1, '缺少 Credential ID'),
})
export type CredentialGetParams = z.infer<typeof CredentialGetParamsSchema>

export const CredentialCreateParamsSchema = z.object({
  id: SlugSchema,
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  env_text: z.string().optional(),
})
export type CredentialCreateParams = z.infer<typeof CredentialCreateParamsSchema>

export const CredentialUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Credential ID'),
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  env_text: z.string().optional(),
})
export type CredentialUpdateParams = z.infer<typeof CredentialUpdateParamsSchema>

export const CredentialDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Credential ID'),
})
export type CredentialDeleteParams = z.infer<typeof CredentialDeleteParamsSchema>
