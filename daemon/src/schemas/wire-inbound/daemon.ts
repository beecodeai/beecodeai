import { z } from 'zod'

export const DaemonResourceParamsSchema = z
  .object({
    include_btrfs: z.boolean().optional().default(false),
  })
  .strict()

export type DaemonResourceParams = z.infer<typeof DaemonResourceParamsSchema>
