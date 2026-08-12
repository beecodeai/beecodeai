import { z } from 'zod'

export const DaemonResourceParamsSchema = z.object({
  include_btrfs: z.boolean().optional().default(false),
})

export type DaemonResourceParams = z.infer<typeof DaemonResourceParamsSchema>
