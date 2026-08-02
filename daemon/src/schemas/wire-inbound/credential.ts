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

/**
 * 文件写输入：name 为 Credential 内业务身份，content 为 utf8 文本或规范 base64。
 * id 不参与写接口；size_bytes 由服务端计算，不接受客户端传入。
 */
export const CredentialFileWriteSchema = z.object({
  name: z.string().min(1, '缺少文件名'),
  content: z.string(),
  content_encoding: z.enum(['utf8', 'base64'], {
    message: 'content_encoding 只能是 utf8 或 base64',
  }),
})
export type CredentialFileWriteIn = z.infer<typeof CredentialFileWriteSchema>

export const CredentialCreateParamsSchema = z.object({
  id: SlugSchema,
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  env_text: z.string().optional(),
  files: z.array(CredentialFileWriteSchema).optional(),
})
export type CredentialCreateParams = z.infer<typeof CredentialCreateParamsSchema>

export const CredentialUpdateParamsSchema = z.object({
  id: z.string().min(1, '缺少 Credential ID'),
  name: z.string().optional(),
  description: z.string().optional(),
  instructions: z.string().optional(),
  env_text: z.string().optional(),
  /** undefined=文件不变，[]=清空，非空=完整快照 */
  files: z.array(CredentialFileWriteSchema).optional(),
})
export type CredentialUpdateParams = z.infer<typeof CredentialUpdateParamsSchema>

export const CredentialDeleteParamsSchema = z.object({
  id: z.string().min(1, '缺少 Credential ID'),
})
export type CredentialDeleteParams = z.infer<typeof CredentialDeleteParamsSchema>
