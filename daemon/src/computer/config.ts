import { randomUUID } from 'node:crypto'
import { mkdir, open, readFile, rename } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod'

function baseUrl(label: string) {
  return z.string().transform((raw, ctx) => {
    let url: URL
    try {
      url = new URL(raw)
    } catch {
      ctx.addIssue({ code: 'custom', message: `${label} must be a complete URL` })
      return z.NEVER
    }
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/'
    ) {
      ctx.addIssue({ code: 'custom', message: `${label} must be an HTTP(S) origin URL` })
      return z.NEVER
    }
    return url.origin
  })
}

export const ComputerConfigSchema = z
  .object({
    computer_id: z
      .string()
      .min(1)
      .max(256)
      .refine((value) => value.trim().length > 0, 'computer_id must not be blank'),
    server_url: baseUrl('server_url'),
    listen_port: z.number().int().min(1).max(65535),
    advertise_endpoint: baseUrl('advertise_endpoint').optional(),
  })
  .strict()

export type ComputerConfig = z.infer<typeof ComputerConfigSchema>
export type ComputerConfigRead =
  | { valid: true; config: ComputerConfig }
  | { valid: false; issues: string[] }

export async function readComputerConfig(path: string): Promise<ComputerConfigRead> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    return { valid: false, issues: [error instanceof Error ? error.message : String(error)] }
  }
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

export async function writeComputerConfigAtomic(
  path: string,
  config: ComputerConfig,
): Promise<void> {
  const canonical = ComputerConfigSchema.parse(config)
  const dir = dirname(path)
  await mkdir(dir, { recursive: true })
  const temp = join(dir, `.computer.${randomUUID()}.tmp`)
  const file = await open(temp, 'wx', 0o600)
  try {
    await file.writeFile(`${JSON.stringify(canonical, null, 2)}\n`, 'utf8')
    await file.sync()
  } finally {
    await file.close()
  }
  await rename(temp, path)
  const directory = await open(dir, 'r')
  try {
    await directory.sync()
  } finally {
    await directory.close()
  }
}
