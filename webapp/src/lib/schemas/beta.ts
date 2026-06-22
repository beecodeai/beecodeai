/**
 * Beta 功能相关类型 zod schema — SdkBeta
 */

import { z } from 'zod'

// SdkBeta
export const SdkBetaSchema = z.enum(['context-1m-2025-08-07'])

export type SdkBeta = z.infer<typeof SdkBetaSchema>
