import { z } from 'zod'

export const HeavyStartResultSchema = z
  .object({
    name: z.string(),
    pid: z.number().int().positive(),
    status: z.literal('started'),
  })
  .strict()

export const HeavyWorkloadSchema = z
  .object({
    name: z.string(),
    alive: z.boolean(),
    pidsCurrent: z.number().int().nonnegative(),
    pidsMax: z.number().int().nonnegative(),
    cpu: z
      .object({ cores: z.number().nonnegative(), throttleRatio: z.number().nonnegative() })
      .strict(),
    memory: z
      .object({
        currentBytes: z.number().nonnegative(),
        peakBytes: z.number().nonnegative(),
        maxBytes: z.number().nonnegative(),
        oomKilled: z.boolean(),
      })
      .strict(),
    io: z
      .object({ readBps: z.number().nonnegative(), writeBps: z.number().nonnegative() })
      .strict(),
  })
  .strict()

export const HeavyListResultSchema = z.object({ items: z.array(HeavyWorkloadSchema) }).strict()

export const HeavyStopResultSchema = z
  .object({ name: z.string(), stopped: z.literal(true) })
  .strict()
