import { runCli } from '../../src/cli/run-cli'
import { encodeSessionContext } from '../../src/session-context'

export const testContext = encodeSessionContext({
  serverUrl: 'https://server.example.test/control',
  daemonUrl: 'https://daemon.example.test/control',
  sessionId: 305925,
  agentId: 529838,
  taskId: 1019,
  computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
})

export interface CapturedRequest {
  request: Request
  body: unknown
}

export interface RunCliTestOptions {
  env?: Readonly<Record<string, string | undefined>>
  cwd?: string
  /** 覆盖 process.platform，用于平台分支用例（host 构建/桌面/Windows）。 */
  platform?: NodeJS.Platform
}

export async function runWithJsonResponse(
  argv: string[],
  response: unknown,
  options: RunCliTestOptions = {},
): Promise<{ result: Awaited<ReturnType<typeof runCli>>; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = []
  const result = await runCli({
    argv,
    env: options.env ?? { BEECODEAI_SESSION_CONTEXT: testContext },
    cwd: options.cwd ?? '/workdir',
    ...(options.platform ? { platform: options.platform } : {}),
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const type = request.headers.get('content-type') ?? ''
      const body = type.includes('application/json') ? await request.json() : await request.text()
      requests.push({ request, body })
      return Response.json(response)
    },
  })
  return { result, requests }
}

/**
 * 与 runWithJsonResponse 相同，但按请求 URL 路由响应，并可返回非 2xx Response。
 * 用于 comment 回复屏障：readUnread 与 comment/create 需要不同响应。
 */
export async function runWithRoutedResponses(
  argv: string[],
  route: (request: Request, body: unknown) => unknown | Response | Promise<unknown | Response>,
  options: RunCliTestOptions = {},
): Promise<{ result: Awaited<ReturnType<typeof runCli>>; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = []
  const result = await runCli({
    argv,
    env: options.env ?? { BEECODEAI_SESSION_CONTEXT: testContext },
    cwd: options.cwd ?? '/workdir',
    ...(options.platform ? { platform: options.platform } : {}),
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const type = request.headers.get('content-type') ?? ''
      const body = type.includes('application/json') ? await request.json() : await request.text()
      requests.push({ request, body })
      const routed = await route(request, body)
      if (routed instanceof Response) return routed
      return Response.json(routed)
    },
  })
  return { result, requests }
}
