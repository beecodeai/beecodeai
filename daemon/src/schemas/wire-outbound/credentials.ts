/**
 * Wire outbound — credential 返回值 schema
 *
 * - list / create / update 返回 CredentialSummarySchema：不含 env_text 与文件 content
 * - get 返回 CredentialRowSchema：完整对象（env_text + 所有文件 content）
 *   （Boss 已决策 get 返回完整内容；日志不得记录该响应 body）
 */
import { z } from 'zod'

export const CredentialFileMetaSchema = z.object({
  id: z.number(),
  name: z.string(),
  content_encoding: z.enum(['utf8', 'base64']),
  size_bytes: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type CredentialFileMetaOut = z.infer<typeof CredentialFileMetaSchema>

export const CredentialSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  env_configured: z.boolean(),
  files: z.array(CredentialFileMetaSchema),
  created_at: z.number(),
  updated_at: z.number(),
})
export type CredentialSummaryOut = z.infer<typeof CredentialSummarySchema>

export const CredentialFileDetailSchema = z.object({
  id: z.number(),
  name: z.string(),
  content_encoding: z.enum(['utf8', 'base64']),
  content: z.string(),
  size_bytes: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
})
export type CredentialFileDetailOut = z.infer<typeof CredentialFileDetailSchema>

export const CredentialRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  env_text: z.string(),
  files: z.array(CredentialFileDetailSchema),
  created_at: z.number(),
  updated_at: z.number(),
})
export type CredentialRowOut = z.infer<typeof CredentialRowSchema>
