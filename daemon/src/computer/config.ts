import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import {
  parseComputerConfig,
  writeComputerConfigAtomic as writeCanonicalConfigAtomic,
} from '../../install-support/config-contract.mjs'

export const ComputerConfigSchema = z
  .object({
    computerId: z.number().int().positive().safe(),
    serverUrl: z.string(),
    computerToken: z.string(),
  })
  .strict()
  .transform((value, ctx) => {
    try {
      return parseComputerConfig(value)
    } catch (error) {
      ctx.addIssue({
        code: 'custom',
        message: error instanceof Error ? error.message : String(error),
      })
      return z.NEVER
    }
  })

export type ComputerConfig = z.infer<typeof ComputerConfigSchema>
export type ComputerConfigRead =
  | { valid: true; config: ComputerConfig }
  | { valid: false; issues: string[] }

export type OptionalComputerConfigRead = { exists: false } | ({ exists: true } & ComputerConfigRead)

function parseComputerConfigFile(raw: string): ComputerConfigRead {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch (error) {
    return {
      valid: false,
      issues: [`JSON: ${error instanceof Error ? error.message : String(error)}`],
    }
  }
  const parsed = ComputerConfigSchema.safeParse(json)
  if (!parsed.success)
    return {
      valid: false,
      issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
    }
  return { valid: true, config: parsed.data }
}

export async function readComputerConfig(path: string): Promise<ComputerConfigRead> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    return { valid: false, issues: [error instanceof Error ? error.message : String(error)] }
  }
  return parseComputerConfigFile(raw)
}

export async function readOptionalComputerConfig(
  path: string,
): Promise<OptionalComputerConfigRead> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { exists: false }
    }
    return {
      exists: true,
      valid: false,
      issues: [error instanceof Error ? error.message : String(error)],
    }
  }
  return { exists: true, ...parseComputerConfigFile(raw) }
}

export function writeComputerConfigAtomic(path: string, config: ComputerConfig): Promise<void> {
  return writeCanonicalConfigAtomic(path, ComputerConfigSchema.parse(config))
}
