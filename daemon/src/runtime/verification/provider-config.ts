import { readFile } from 'node:fs/promises'
import { z } from 'zod'

const RuntimeVerificationProviderConfigSchema = z
  .object({
    label: z.string().min(1),
    model: z.string().min(1).nullable(),
    modelApi: z.enum(['anthropic.messages', 'openai.chat', 'openai.responses']).optional(),
    modelProviderId: z.number().int().positive().safe().optional(),
    /** 为考卷会话开启本机模型网关（与 Provider 的 localGatewayEnabled 同义）。 */
    localGatewayEnabled: z.boolean().optional(),
    env: z.record(z.string(), z.string()),
  })
  .strict()

export type RuntimeVerificationProviderConfig = z.infer<
  typeof RuntimeVerificationProviderConfigSchema
>

export interface RuntimeVerificationProviderIdentity {
  readonly label: string
  readonly model: string | null
  readonly modelProviderId: number | null
  readonly providerKeyEnvNames: readonly string[]
}

export async function readRuntimeVerificationProviderConfig(
  path: string,
): Promise<RuntimeVerificationProviderConfig> {
  const content = await readFile(path, 'utf8')
  return RuntimeVerificationProviderConfigSchema.parse(JSON.parse(content))
}

export function providerIdentity(
  config: RuntimeVerificationProviderConfig,
): RuntimeVerificationProviderIdentity {
  return {
    label: config.label,
    model: config.model,
    modelProviderId: config.modelProviderId ?? null,
    providerKeyEnvNames: Object.keys(config.env).sort(),
  }
}
