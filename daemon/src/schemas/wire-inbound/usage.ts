import { z } from 'zod'

export const UsageGenerateParamsSchema = z.object({
  days: z.union([z.literal(7), z.literal(14), z.literal(30)]),
})
export const CcusageStatusParamsSchema = z.object({}).strict()
export const CcusageInstallParamsSchema = z.object({}).strict()

export type UsageGenerateParams = z.infer<typeof UsageGenerateParamsSchema>
