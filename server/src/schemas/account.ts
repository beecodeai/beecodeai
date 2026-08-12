/**
 * Account 相关类型 zod schema — AccountInfo
 */

import { z } from 'zod'

// AccountInfo
export const AccountInfoSchema = z.object({
  email: z.string().optional(),
  organization: z.string().optional(),
  subscriptionType: z.string().optional(),
  tokenSource: z.string().optional(),
  apiKeySource: z.string().optional(),
  apiProvider: z
    .enum(['firstParty', 'bedrock', 'vertex', 'foundry', 'anthropicAws', 'mantle'])
    .optional(),
})

export type AccountInfo = z.infer<typeof AccountInfoSchema>
