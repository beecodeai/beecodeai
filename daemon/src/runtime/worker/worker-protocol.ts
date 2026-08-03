import { z } from 'zod'

export const WorkerStartConfigSchema = z
  .object({
    runtimeType: z
      .enum([
        'pi',
        'kimicode',
        'opencode',
        'mimocode',
        'goose',
        'qwencode',
        'codebuddy',
        'claude',
        'codex',
      ])
      .default('pi'),
    sessionId: z.string().min(1),
    taskId: z.string().min(1),
    agentId: z.string().min(1),
    workdir: z.string().min(1),
    messageStorePath: z.string().min(1),
    sessionDir: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    runtimeEnv: z.record(z.string(), z.string()),
    providerEnv: z.record(z.string(), z.string()).optional(),
    modelProviderId: z.string().min(1).optional(),
    systemPrompt: z.string().optional(),
    runtimeSessionId: z.string().min(1).optional(),
  })
  .strict()

export const WorkerInputSchema = z.object({ text: z.string() }).strict()
export const EmptyWorkerControlSchema = z.union([z.null(), z.object({}).strict()])
export const WorkerCloseSchema = z
  .union([
    z.null(),
    z
      .object({
        closeInfo: z
          .object({
            closeCause: z.string(),
            status: z.string(),
            lastActiveAt: z.number(),
            lastTurnAt: z.number().optional(),
            lastRuntimeOutputAt: z.number(),
          })
          .strict()
          .optional(),
        details: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
  ])
  .transform((value) => value ?? {})

export type WorkerStartConfig = z.infer<typeof WorkerStartConfigSchema>

export type RuntimeWorkerResumeInvalidReason = 'not_found' | 'corrupt' | 'incompatible'

/** Explicit history-invalid result from a Worker adapter; all other startup errors are fatal. */
export class RuntimeWorkerResumeInvalidError extends Error {
  constructor(
    readonly reason: RuntimeWorkerResumeInvalidReason,
    message: string,
    cause?: unknown,
  ) {
    super(message, { cause })
    this.name = 'RuntimeWorkerResumeInvalidError'
  }
}
