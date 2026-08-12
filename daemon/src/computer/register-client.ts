import { z } from 'zod'
import type { ComputerConfig } from './config'
import type { RegisterResult } from './register-controller'

const successSchema = z.object({ ok: z.literal(true), computer_id: z.string() }).strict()
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i

const errorSchema = z
  .object({ code: z.string(), message: z.string(), data: z.unknown().optional() })
  .strict()

export async function registerComputer(
  config: ComputerConfig,
  signal?: AbortSignal,
  timeoutMs = 10_000,
): Promise<RegisterResult> {
  let response: Response
  const timeout = AbortSignal.timeout(timeoutMs)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    response = await fetch(`${config.server_url}/api/daemon/computer/register`, {
      method: 'POST',
      redirect: 'manual',
      signal: combinedSignal,
      headers: { 'content-type': 'application/json', 'x-request-id': crypto.randomUUID() },
      body: JSON.stringify({
        computer_id: config.computer_id,
        listen_port: config.listen_port,
        ...(config.advertise_endpoint ? { advertise_endpoint: config.advertise_endpoint } : {}),
      }),
    })
  } catch (error) {
    return { kind: 'transient', message: error instanceof Error ? error.message : String(error) }
  }
  const contentType = response.headers.get('content-type') ?? ''
  let text: string
  try {
    text = await response.text()
  } catch (error) {
    return { kind: 'transient', message: error instanceof Error ? error.message : String(error) }
  }
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  if (response.ok) {
    if (!JSON_CONTENT_TYPE.test(contentType))
      return {
        kind: 'transient',
        status: response.status,
        message: 'Register success response is not JSON',
      }
    const parsed = successSchema.safeParse(json)
    if (parsed.success && parsed.data.computer_id === config.computer_id)
      return { kind: 'success', computer_id: parsed.data.computer_id }
    return {
      kind: 'transient',
      status: response.status,
      message: 'Malformed or mismatched register success response',
    }
  }
  const parsed = JSON_CONTENT_TYPE.test(contentType)
    ? errorSchema.safeParse(json)
    : { success: false as const }
  if (parsed.success && parsed.data.code === 'ComputerDeleted')
    return { kind: 'deleted', code: 'ComputerDeleted', message: parsed.data.message }
  if (parsed.success && parsed.data.code === 'EndpointUnreachable')
    return {
      kind: 'transient',
      status: response.status,
      code: parsed.data.code,
      message: parsed.data.message,
    }
  if (parsed.success && parsed.data.code === 'ComputerNotFound')
    return {
      kind: 'blocked',
      status: response.status,
      code: parsed.data.code,
      message: parsed.data.message,
    }
  if (response.status >= 400 && response.status < 500 && response.status !== 429)
    return {
      kind: 'blocked',
      status: response.status,
      code: parsed.success ? parsed.data.code : undefined,
      message: parsed.success ? parsed.data.message : 'Malformed 4xx response',
    }
  return {
    kind: 'transient',
    status: response.status,
    code: parsed.success ? parsed.data.code : undefined,
    message: parsed.success ? parsed.data.message : `HTTP ${response.status}`,
  }
}
