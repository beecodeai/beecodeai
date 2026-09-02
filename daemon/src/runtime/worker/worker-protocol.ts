import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { MANAGED_RUNTIME_TYPES } from '../managed-runtime-manifest'

const httpUrl = z.url().refine((value) => {
  const parsed = new URL(value)
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !parsed.search && !parsed.hash
  )
}, 'must be an HTTP(S) URL without query or fragment')

export const WorkerStartConfigSchema = z
  .object({
    runtimeType: z.enum(MANAGED_RUNTIME_TYPES),
    sessionId: z.number().int().positive().safe(),
    workerInstanceId: z.string().min(1),
    taskId: z.number().int().positive(),
    agentId: z.number().int().positive().safe(),
    serverUrl: httpUrl,
    daemonUrl: httpUrl,
    cliBinDir: z.string().min(1),
    wrappersDir: z.string().min(1),
    codexCatalogDir: z.string().min(1).optional(),
    piAgentDir: z.string().min(1).optional(),
    workdir: z.string().min(1),
    messageStorePath: z.string().min(1),
    sessionDir: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    modelId: z.string().min(1).optional(),
    providerEnv: z.record(z.string(), z.string()).optional(),
    modelProviderId: z.number().int().positive().safe().optional(),
    reasoningEffort: z.string().min(1).max(100).optional(),
    runtimeExecutable: z.string().min(1).refine(isAbsolute, 'must be an absolute path').optional(),
    codebuddyIdentityEnv: z.record(z.string(), z.string()).optional(),
    systemPrompt: z.string().optional(),
    runtimeSessionId: z.string().min(1).optional(),
    initialization: z
      .object({
        cloneRoot: z.string().min(1),
        allowInitScript: z.boolean(),
        dbCommand: z.string().optional(),
      })
      .strict()
      .optional(),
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
export type ResolvedWorkerConfig = WorkerStartConfig & {
  readonly runtimeEnv: Readonly<Record<string, string>>
}

export const WorkerStartupResultSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('started'),
      sessionId: z.number().int().positive().safe(),
      workerInstanceId: z.string().min(1),
      runtimeSessionId: z.string().min(1),
      warnings: z.array(z.string()),
    })
    .strict(),
  z
    .object({
      status: z.literal('resume-invalid'),
      sessionId: z.number().int().positive().safe(),
      workerInstanceId: z.string().min(1),
      reason: z.enum(['not_found', 'corrupt', 'incompatible']),
      message: z.string(),
    })
    .strict(),
  z
    .object({
      status: z.literal('failed'),
      sessionId: z.number().int().positive().safe(),
      workerInstanceId: z.string().min(1),
      message: z.string(),
    })
    .strict(),
])

export type WorkerStartupResult = z.infer<typeof WorkerStartupResultSchema>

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
