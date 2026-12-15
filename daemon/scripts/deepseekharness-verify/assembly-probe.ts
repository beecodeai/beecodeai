import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { request as httpsRequest } from 'node:https'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createDeepSeekHarnessConnection } from '../../src/runtime/deepseekharness/client-connection'
import { materializeDeepSeekHarnessLaunch } from '../../src/runtime/deepseekharness/config'
import {
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessTimeout,
} from '../../src/runtime/deepseekharness/process-cleanup'
import { getLoginEnvironment } from '../../src/services/login-shell'

/**
 * Registers the rules variable but never references it: no prompt section is
 * registered, so assembly drops the variable and the rules stay out of the
 * model request while boot still succeeds. This is the exact #43424 failure
 * mode (rules not referenced), independent of any DSH version's config keys.
 */
const UNREFERENCED_VARIABLE_PLUGIN = `export const name = 'beecodeai-unreferenced-variable-probe'
export const inject = ['systemPrompt']

export function apply(ctx, config) {
  ctx.effect(
    () => ctx.systemPrompt.variable('beecodeai_system_prompt', () => config.text),
    'beecodeai unreferenced variable probe',
  )
}
`

export type DeepSeekHarnessAssemblyCarrier =
  /** Production patch: our plugin registers a section that references our variable. */
  | 'plugin'
  /** Negative control: variable registered but never referenced. */
  | 'unreferenced-variable'
  /** Historical #43424 shape: variable + `system-prompt.config.persona` override. */
  | 'legacy-persona'

export interface DeepSeekHarnessAssemblyProbeOptions {
  taskId: number
  sessionId: number
  workdir: string
  systemPrompt: string
  providerEnv: Record<string, string>
  /** The mock provider speaks the OpenAI chat-completions wire protocol. */
  modelApi: 'openai.chat'
  /** DSH tool presentation mode; omitted = the production default (`native`). */
  toolsMode?: 'native' | 'ptc'
  /** Selected reasoning effort, passed through to the production launch patch. */
  reasoningEffort?: string
  /**
   * Build the patch with the official DeepSeek Messages base URL so the production
   * selector picks `llm-deepseek`, then point only that adapter row at the local
   * mock. Test-only: the route choice must still be made on the real base URL.
   */
  officialDeepSeekRoute?: boolean
  executable: string
  nodeExecutable: string
  carrier?: DeepSeekHarnessAssemblyCarrier
  /**
   * 探针自己装的那份引擎的版本。装了临时 prefix 时必须传，否则 launch patch 会按
   * 机器上另一份安装的版本选插件 id，测出来的不是这份引擎的行为。
   */
  dshVersion?: string
}

export interface DeepSeekHarnessAssemblyResult {
  stopReason: string
  /** The rendered system message(s) the mock provider actually received. */
  systemText: string
  /** The rendered user-role message(s) the mock provider actually received. */
  userText: string
  /** Tool names the model was offered in the first captured provider request. */
  toolNames: string[]
  /** Number of provider requests the mock captured. */
  providerRequestCount: number
  /** `reasoning_effort` the provider received in the first captured request. */
  providerReasoningEffort: string | null
  /** `thinking` object the provider received in the first captured request. */
  providerThinking: unknown
}

export interface DeepSeekHarnessMockProvider {
  baseUrl: string
  requests: Array<Record<string, unknown>>
  close(): Promise<void>
}

/**
 * Minimal OpenAI-compatible SSE provider. It records each request body, then
 * either answers with a fixed assistant turn (default) or forwards the request
 * to the real provider and streams its answer back untouched (`forwardTo`).
 *
 * The forwarding mode exists so a verifier can assert on what the Runtime sent
 * — prior turns replayed after resume, system rules attached — without asking a
 * real model to repeat exact wording, which would make the assertion depend on
 * model compliance instead of product behaviour.
 *
 * Reusable outside this probe: it answers both OpenAI chat-completions
 * (`/chat/completions`) and Anthropic Messages (`/messages`) SSE, so pointing
 * another Runtime's provider base URL at `baseUrl` drives a real turn without
 * provider credentials (e.g. a Pi worker with `OPENAI_BASE_URL` = `baseUrl`).
 */
export async function startDeepSeekHarnessMockProvider(
  replyText = 'ok',
  options: { delayMs?: number; forwardTo?: string } = {},
): Promise<DeepSeekHarnessMockProvider> {
  const requests: Array<Record<string, unknown>> = []
  const server: Server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => {
      body += chunk
    })
    request.on('end', () => {
      try {
        requests.push(JSON.parse(body) as Record<string, unknown>)
      } catch {
        requests.push({ unparsed: body })
      }
      if (options.forwardTo !== undefined) {
        forwardToUpstream(options.forwardTo, request, response, body)
        return
      }
      const id = `chatcmpl-mock-${requests.length}`
      const created = Math.floor(Date.now() / 1000)
      const chunks = [
        {
          id,
          object: 'chat.completion.chunk',
          created,
          model: 'mock',
          choices: [
            { index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null },
          ],
        },
        {
          id,
          object: 'chat.completion.chunk',
          created,
          model: 'mock',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        },
        {
          id,
          object: 'chat.completion.chunk',
          created,
          model: 'mock',
          choices: [],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        },
      ]
      const isMessages = (request.url ?? '').split('?')[0].endsWith('/messages')
      const respond = () => {
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        })
        if (isMessages) {
          // Official DeepSeek adapter speaks Anthropic Messages.
          const events: Array<{ event: string; data: Record<string, unknown> }> = [
            {
              event: 'message_start',
              data: {
                type: 'message_start',
                message: {
                  id: 'msg_mock',
                  type: 'message',
                  role: 'assistant',
                  model: 'mock',
                  content: [],
                  stop_reason: null,
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 0 },
                },
              },
            },
            {
              event: 'content_block_start',
              data: {
                type: 'content_block_start',
                index: 0,
                content_block: { type: 'text', text: '' },
              },
            },
            {
              event: 'content_block_delta',
              data: {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: replyText },
              },
            },
            { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
            {
              event: 'message_delta',
              data: {
                type: 'message_delta',
                delta: { stop_reason: 'end_turn', stop_sequence: null },
                usage: { output_tokens: 1 },
              },
            },
            { event: 'message_stop', data: { type: 'message_stop' } },
          ]
          for (const item of events) {
            response.write(`event: ${item.event}\ndata: ${JSON.stringify(item.data)}\n\n`)
          }
          response.end()
          return
        }
        for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
        response.write('data: [DONE]\n\n')
        response.end()
      }
      // delayMs keeps the model request in flight so a concurrent input is steered.
      if ((options.delayMs ?? 0) > 0) setTimeout(respond, options.delayMs)
      else respond()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('mock provider failed to bind a loopback port')
  }
  // 转发模式沿用上游的路径前缀（例如 /v1），Runtime 拼出来的路径才与直连一致。
  const prefix =
    options.forwardTo === undefined ? '/v1' : new URL(options.forwardTo).pathname.replace(/\/$/, '')
  return {
    baseUrl: `http://127.0.0.1:${address.port}${prefix}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

/**
 * 原样转发到真实 provider，只记录请求体：断言看的是 Runtime 发出去的内容，
 * 而不是模型是否照着指令复述，避免真实模型的措辞波动把门禁打红。
 */
function forwardToUpstream(
  upstream: string,
  request: IncomingMessage,
  response: ServerResponse,
  body: string,
): void {
  // 请求路径里已经带着 base 的路径前缀（Runtime 用 recorder.baseUrl 拼的），
  // 所以只替换 origin，避免把前缀拼两遍。
  const target = new URL(new URL(upstream).origin + (request.url ?? '/'))
  const headers: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(request.headers)) {
    if (key !== 'host' && value !== undefined) headers[key] = value
  }
  headers['content-length'] = String(Buffer.byteLength(body))
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest
  const upstreamRequest = send(target, { method: request.method, headers }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers)
    upstreamResponse.pipe(response)
  })
  upstreamRequest.on('error', (error: Error) => {
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain' })
    response.end(error.message)
  })
  upstreamRequest.end(body)
}

/**
 * Materializes the production launch patch, drives `dsh --profile acp` through
 * initialize -> session/new -> session/prompt against a local mock provider,
 * and returns what the provider actually received. The assertion is on the
 * captured request, not on the assistant reply, so a mock cannot fake delivery.
 */
export async function probeDeepSeekHarnessAssembly(
  options: DeepSeekHarnessAssemblyProbeOptions,
): Promise<DeepSeekHarnessAssemblyResult> {
  const provider = await startDeepSeekHarnessMockProvider()
  // The production selector must see the real official Messages base; only after
  // the route is chosen does the official adapter get redirected at the mock.
  const materializeBaseURL = options.officialDeepSeekRoute
    ? 'https://api.deepseek.com/anthropic'
    : provider.baseUrl
  const providerEnv: Record<string, string> = {
    ...options.providerEnv,
    OPENAI_BASE_URL: materializeBaseURL,
  }
  let connection: Awaited<ReturnType<typeof createDeepSeekHarnessConnection>> | undefined
  try {
    const launch = await materializeDeepSeekHarnessLaunch({
      taskId: options.taskId,
      sessionId: options.sessionId,
      workerInstanceId: `probe-${options.carrier ?? 'plugin'}-${options.toolsMode ?? 'default'}-${options.reasoningEffort ?? 'default'}`,
      workdir: options.workdir,
      systemPrompt: options.systemPrompt,
      providerEnv,
      modelApi: options.modelApi,
      ...(options.toolsMode === undefined ? {} : { toolsMode: options.toolsMode }),
      ...(options.reasoningEffort === undefined
        ? {}
        : { reasoningEffort: options.reasoningEffort }),
      ...(options.dshVersion === undefined ? {} : { dshVersion: options.dshVersion }),
    })
    if (options.officialDeepSeekRoute) {
      const patch = JSON.parse(await readFile(launch.patchPath, 'utf8')) as Array<
        Record<string, unknown>
      >
      const llm = patch.find((row) => row.id === 'llm-deepseek')
      const config = llm?.config as Record<string, unknown> | undefined
      if (!config) throw new Error('official DeepSeek route did not select llm-deepseek')
      config.baseURL = provider.baseUrl
      await writeFile(launch.patchPath, JSON.stringify(patch), 'utf8')
    }
    const carrier = options.carrier ?? 'plugin'
    if (carrier !== 'plugin') {
      await applyNegativeCarrier(carrier, launch.directory, launch.patchPath)
    }
    // Resolve the same login environment the daemon uses for a session: a test
    // runner's own PATH can shadow `node` with its shims, which the dsh shebang
    // would then pick up.
    const env = await getLoginEnvironment(options.workdir)
    connection = await createDeepSeekHarnessConnection({
      env,
      workdir: options.workdir,
      product: {
        kind: 'npm',
        executable: options.executable,
        nodeExecutable: options.nodeExecutable,
      },
      patchPath: launch.patchPath,
      apiKey: providerEnv.OPENAI_API_KEY ?? 'unused',
    })
    let stopReason = 'unknown'
    let resolveTurnEnd: () => void = () => undefined
    const turnEnd = new Promise<void>((resolve) => {
      resolveTurnEnd = resolve
    })
    connection.client.onNotification((notification) => {
      if (notification.method !== 'session.event') return
      const event = notification.params.event as
        | { type?: unknown; data?: { reason?: { kind?: unknown } } }
        | undefined
      if (event?.type !== 'turn/end') return
      stopReason = typeof event.data?.reason?.kind === 'string' ? event.data.reason.kind : 'unknown'
      resolveTurnEnd()
    })
    const sessionId = randomUUID()
    await connection.client.request('session/create', { sessionId })
    await connection.client.request('session/prompt', {
      sessionId,
      inputId: 'evt:1',
      text: 'Reply with the single word ok.',
      delivery: 'queue',
    })
    await withDeepSeekHarnessTimeout(turnEnd, 'turn/end', 60_000)
    await connection.client.request('shutdown', {})
    const chatRequest = provider.requests.find((request) => Array.isArray(request.messages))
    const messages = (chatRequest?.messages ?? []) as Array<{ role?: unknown; content?: unknown }>
    const render = (message: { content?: unknown }) =>
      typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
    const systemText = messages
      .filter((message) => message.role === 'system')
      .map(render)
      .join('\n\n')
    const userText = messages
      .filter((message) => message.role === 'user')
      .map(render)
      .join('\n\n')
    const tools = (chatRequest?.tools ?? []) as Array<Record<string, unknown>>
    return {
      stopReason,
      systemText,
      userText,
      toolNames: tools.map((tool) => readToolName(tool)),
      providerRequestCount: provider.requests.length,
      providerReasoningEffort: readReasoningEffort(chatRequest),
      providerThinking: chatRequest?.thinking ?? null,
    }
  } finally {
    if (connection) {
      try {
        await terminateDeepSeekHarnessProcess(connection.proc)
      } catch (error) {
        console.warn(`[deepseekharness assembly] failed to terminate dsh: ${String(error)}`)
      }
    }
    await provider.close()
  }
}

/** OpenAI chat uses `reasoning_effort`; Anthropic Messages uses `output_config.effort`. */
function readReasoningEffort(request: Record<string, unknown> | undefined): string | null {
  if (!request) return null
  if (typeof request.reasoning_effort === 'string') return request.reasoning_effort
  const outputConfig = request.output_config as { effort?: unknown } | undefined
  return typeof outputConfig?.effort === 'string' ? outputConfig.effort : null
}

function readToolName(tool: Record<string, unknown>): string {
  const fn = tool.function as { name?: unknown } | undefined
  if (typeof fn?.name === 'string') return fn.name
  if (typeof tool.name === 'string') return tool.name
  return ''
}

async function applyNegativeCarrier(
  carrier: Exclude<DeepSeekHarnessAssemblyCarrier, 'plugin'>,
  directory: string,
  patchPath: string,
): Promise<void> {
  const pluginPath = join(directory, 'literal-system-prompt.mjs')
  await mkdir(directory, { recursive: true })
  await writeFile(pluginPath, UNREFERENCED_VARIABLE_PLUGIN, { encoding: 'utf8', mode: 0o600 })
  if (carrier !== 'legacy-persona') return
  const patch = JSON.parse(await readFile(patchPath, 'utf8')) as unknown[]
  const legacy = [
    { id: 'system-prompt', config: { persona: '{{beecodeai_system_prompt}}' } },
    ...patch,
  ]
  await writeFile(patchPath, JSON.stringify(legacy), { encoding: 'utf8', mode: 0o600 })
}

export interface InstalledSystemPromptApi {
  packagePath: string
  declaredKeys: string[]
  hasSection: boolean
  hasVariable: boolean
}

/**
 * Introspect the `@deepseek-ai/dsh-system-prompt` package installed alongside the
 * given dsh executable. Returns `undefined` when it cannot be resolved (foreign
 * install layout, Windows shim, ...); callers must then skip, never assume.
 */
export async function resolveInstalledSystemPromptApi(
  executable: string,
): Promise<InstalledSystemPromptApi | undefined> {
  try {
    const require = createRequire(realpathSync(executable))
    const resolved = require.resolve('@deepseek-ai/dsh-system-prompt')
    const module = (await import(pathToFileURL(resolved).href)) as { default?: unknown }
    const service = module.default as
      | { Config?: { dict?: Record<string, unknown> }; prototype?: Record<string, unknown> }
      | undefined
    const dict = service?.Config?.dict
    const prototype = service?.prototype
    if (!dict || !prototype) return undefined
    return {
      packagePath: resolved,
      declaredKeys: Object.keys(dict),
      hasSection: typeof prototype.section === 'function',
      hasVariable: typeof prototype.variable === 'function',
    }
  } catch {
    return undefined
  }
}
