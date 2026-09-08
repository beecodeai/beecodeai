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

export async function runWithJsonResponse(
  argv: string[],
  response: unknown,
  options: { env?: Readonly<Record<string, string | undefined>>; cwd?: string } = {},
): Promise<{ result: Awaited<ReturnType<typeof runCli>>; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = []
  const result = await runCli({
    argv,
    env: options.env ?? { BEECODEAI_SESSION_CONTEXT: testContext },
    cwd: options.cwd ?? '/workdir',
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
