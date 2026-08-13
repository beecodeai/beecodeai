import { z } from 'zod'

export const DaemonResourceParamsSchema = z.object({})

export type DaemonResourceParams = z.infer<typeof DaemonResourceParamsSchema>
