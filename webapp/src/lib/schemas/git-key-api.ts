import { z } from 'zod'

/** 设备 SSH 公钥状态；private key 永远不出设备，这里只有公钥与指纹。 */
export const GitKeyStatusSchema = z.object({
  exists: z.boolean(),
  publicKey: z.string().optional(),
  fingerprint: z.string().optional(),
})

export type GitKeyStatus = z.infer<typeof GitKeyStatusSchema>
