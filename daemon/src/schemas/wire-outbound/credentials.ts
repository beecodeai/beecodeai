/**
 * Wire outbound — credential 返回值 schema
 *
 * - list / create / update / get 都只返回元数据（不含 envText 与文件 content）
 * - credential/reveal 是唯一明文入口（envText + 文件 content），日志不得记录该响应 body
 *   （本文件在 daemon/src 内无引用，保留类型定义供对照）
 */
import { z } from 'zod'

export const CredentialFileMetaSchema = z.object({
  id: z.number(),
  name: z.string(),
  contentEncoding: z.enum(['utf8', 'base64']),
  sizeBytes: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type CredentialFileMetaOut = z.infer<typeof CredentialFileMetaSchema>

export const CredentialSummarySchema = z.object({
  id: z.number().int().positive().safe(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  envConfigured: z.boolean(),
  files: z.array(CredentialFileMetaSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type CredentialSummaryOut = z.infer<typeof CredentialSummarySchema>

export const CredentialFileDetailSchema = z.object({
  id: z.number(),
  name: z.string(),
  contentEncoding: z.enum(['utf8', 'base64']),
  content: z.string(),
  sizeBytes: z.number(),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type CredentialFileDetailOut = z.infer<typeof CredentialFileDetailSchema>

export const CredentialRowSchema = z.object({
  id: z.number().int().positive().safe(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  envText: z.string(),
  files: z.array(CredentialFileDetailSchema),
  createdAt: z.number(),
  updatedAt: z.number(),
})
export type CredentialRowOut = z.infer<typeof CredentialRowSchema>
