/** Wire outbound — workfile/validate response schema. */

import { z } from 'zod'

export const ValidatedWorkfileSchema = z.object({
  canonicalPath: z.string().min(1),
  filename: z.string().min(1),
})
export type ValidatedWorkfileOut = z.infer<typeof ValidatedWorkfileSchema>
