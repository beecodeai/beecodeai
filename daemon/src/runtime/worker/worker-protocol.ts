import { z } from 'zod'

export const WorkerStartConfigSchema = z
  .object({
    sessionId: z.string().min(1),
    taskId: z.string().min(1),
    agentId: z.string().min(1),
    workdir: z.string().min(1),
    messageStorePath: z.string().min(1),
    sessionDir: z.string().min(1),
    provider: z.string().min(1),
    modelId: z.string().min(1),
    runtimeEnv: z.record(z.string(), z.string()),
    systemPrompt: z.string().optional(),
    runtimeSessionId: z.string().min(1).optional(),
  })
  .strict()

export const WorkerInputSchema = z.object({ text: z.string() }).strict()
export const EmptyWorkerControlSchema = z.union([z.null(), z.object({}).strict()])

export type WorkerStartConfig = z.infer<typeof WorkerStartConfigSchema>
