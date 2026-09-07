import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect, isIP } from 'node:net'
import { z } from 'zod'
import type { ComputerConfig } from './config'
import type { RegisterResult } from './register-controller'

const successSchema = z.object({
  ok: z.literal(true),
  computerId: z.number().int().positive().safe(),
})
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i

const errorSchema = z
  .object({ code: z.string(), message: z.string(), data: z.unknown().optional() })
  .strict()

function daemonUrlForSource(localAddress: string, listenPort: number): string {
  const address = localAddress.replace(/^::ffff:/, '')
  return address.includes(':')
    ? `http://[${address}]:${listenPort}`
    : `http://${address}:${listenPort}`
}

interface RegisterResponse {
  status: number
  contentType: string
  text: string
  daemonUrl: string
}

function sourceAddressForServer(url: URL, signal: AbortSignal): Promise<string> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(hostname) || 4
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80
  return new Promise((resolve, reject) => {
    const socket = connect({ host: hostname, port, family, signal })
    socket.once('connect', () => {
      const localAddress = socket.localAddress
      socket.destroy()
      if (localAddress) resolve(localAddress)
      else reject(new Error('Server connection has no local address'))
    })
    socket.once('error', reject)
  })
}

async function sendRegisterRequest(
  config: ComputerConfig,
  listenPort: number,
  instanceId: string,
  signal: AbortSignal,
): Promise<RegisterResponse> {
  const url = new URL('/api/daemon/computer/register', config.serverUrl)
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const family = isIP(hostname) || 4
  const localAddress = await sourceAddressForServer(url, signal)
  const daemonUrl = daemonUrlForSource(localAddress, listenPort)
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        family,
        localAddress,
        signal,
        headers: {
          authorization: `Computer ${config.computerToken}`,
          'content-type': 'application/json',
          'x-request-id': crypto.randomUUID(),
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
        response.on('end', () =>
          resolve({
            status: response.statusCode ?? 0,
            contentType: Array.isArray(response.headers['content-type'])
              ? (response.headers['content-type'][0] ?? '')
              : (response.headers['content-type'] ?? ''),
            text: Buffer.concat(chunks).toString(),
            daemonUrl,
          }),
        )
        response.on('error', reject)
      },
    )
    req.on('error', reject)
    req.end(
      JSON.stringify({
        computerId: config.computerId,
        instanceId,
        daemonUrl,
        platform: process.platform,
        arch: process.arch,
      }),
    )
  })
}

export async function registerComputer(
  config: ComputerConfig,
  listenPort: number,
  instanceId: string,
  signal?: AbortSignal,
  timeoutMs = 10_000,
): Promise<RegisterResult> {
  let response: RegisterResponse
  const timeout = AbortSignal.timeout(timeoutMs)
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    response = await sendRegisterRequest(config, listenPort, instanceId, combinedSignal)
  } catch (error) {
    return { kind: 'transient', message: error instanceof Error ? error.message : String(error) }
  }
  let json: unknown
  try {
    json = JSON.parse(response.text)
  } catch {
    json = undefined
  }
  if (response.status >= 200 && response.status < 300) {
    if (!JSON_CONTENT_TYPE.test(response.contentType))
      return {
        kind: 'transient',
        status: response.status,
        message: 'Register success response is not JSON',
      }
    const parsed = successSchema.safeParse(json)
    if (parsed.success && parsed.data.computerId === config.computerId)
      return {
        kind: 'success',
        computerId: parsed.data.computerId,
        daemonUrl: response.daemonUrl,
      }
    return {
      kind: 'transient',
      status: response.status,
      message: 'Malformed or mismatched register success response',
    }
  }
  const parsed = JSON_CONTENT_TYPE.test(response.contentType)
    ? errorSchema.safeParse(json)
    : { success: false as const }
  if (parsed.success && parsed.data.code === 'ComputerDeleted')
    return { kind: 'deleted', code: 'ComputerDeleted', message: parsed.data.message }
  if (parsed.success && parsed.data.code === 'DaemonInstanceSuperseded')
    return {
      kind: 'superseded',
      code: 'DaemonInstanceSuperseded',
      message: parsed.data.message,
    }
  if (
    parsed.success &&
    (parsed.data.code === 'EndpointUnreachable' ||
      parsed.data.code === 'DaemonRegistrationConflict')
  )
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
