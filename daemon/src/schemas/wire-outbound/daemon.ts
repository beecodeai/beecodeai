/**
 * Wire outbound — daemon 管理返回值 schema
 *
 * Runtime capability information
 */

import { z } from 'zod'

export const EngineCredentialSchema = z.object({
  state: z.enum(['configured', 'logged-in', 'none']),
  origin: z.enum(['config', 'login', 'none']),
  modelId: z.string().nullable(),
  modelApi: z.enum(['anthropic.messages', 'openai.chat', 'openai.responses']).nullable(),
  baseUrl: z.string().nullable(),
  canFetchKey: z.boolean(),
})

export const RuntimeInfoSchema = z.object({
  type: z.string(),
  supportsBuiltinModels: z.boolean(),
  included: z.boolean(),
  deliveryLevel: z.enum(['required', 'bestEffort']),
  execution: z.enum(['embedded', 'externalProduct']),
  registered: z.boolean(),
  availability: z.enum(['available', 'unavailable']),
  /** 本机平台能否运行该引擎（与是否安装无关）；老 daemon 不带，前端保持现状逻辑。 */
  supported: z.boolean().optional(),
  installable: z.boolean(),
  installing: z.boolean(),
  installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
  installElapsedMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  errorDetail: z.string().optional(),
  unavailableReason: z.string().optional(),
  version: z.string().optional(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().optional(),
  /** 已装版本高于云端 compat.max：只提示，不阻断；latestVersion 同时给出可装回的目标版本。 */
  compatOutOfRange: z.boolean().optional(),
  blockedByDependency: z.literal('git-for-windows').optional(),
  /** 只在 view=engines 时出现；status / manage 不带。 */
  credential: EngineCredentialSchema.nullable().optional(),
  /** 只在 view=manage 时出现；目前只有 CodeBuddy 提供。 */
  login: z
    .object({
      state: z.enum(['logged-in', 'none']),
      accountName: z.string().nullable(),
    })
    .optional(),
})
export type RuntimeInfoOut = z.infer<typeof RuntimeInfoSchema>

export const SystemDependencySchema = z.object({
  id: z.literal('git-for-windows'),
  status: z.enum(['ready', 'missing', 'installing', 'error']),
  installable: z.boolean(),
  version: z.string().optional(),
  latestVersion: z.string().optional(),
  updateAvailable: z.boolean().optional(),
  installPhase: z.enum(['queued', 'preparing', 'installing', 'verifying']).optional(),
  installElapsedMs: z.number().int().nonnegative().optional(),
  error: z.string().optional(),
  errorCode: z
    .enum([
      'download_failed',
      'package_invalid',
      'extract_failed',
      'verify_failed',
      'replace_failed',
    ])
    .optional(),
  errorDetail: z.string().optional(),
})
export type SystemDependencyOut = z.infer<typeof SystemDependencySchema>
