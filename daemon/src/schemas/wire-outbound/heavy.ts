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
    pids_current: z.number().int().nonnegative(),
    pids_max: z.number().int().nonnegative(),
    cpu: z
      .object({ cores: z.number().nonnegative(), throttle_ratio: z.number().nonnegative() })
      .strict(),
    memory: z
      .object({
        current_bytes: z.number().nonnegative(),
        peak_bytes: z.number().nonnegative(),
        max_bytes: z.number().nonnegative(),
        oom_killed: z.boolean(),
      })
      .strict(),
    io: z
      .object({ read_bps: z.number().nonnegative(), write_bps: z.number().nonnegative() })
      .strict(),
  })
  .strict()

export const HeavyListResultSchema = z.object({ workloads: z.array(HeavyWorkloadSchema) }).strict()

export const HeavyStopResultSchema = z
  .object({ name: z.string(), stopped: z.literal(true) })
  .strict()
