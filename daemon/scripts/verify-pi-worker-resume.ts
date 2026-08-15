/**
 * 验证 Pi Worker 能识别并恢复"迁移前 local Pi"创建的会话（单向 resume）。
 *
 * 这是回滚兼容的硬指标：revert 本 PR 后的 local 代码创建的 Pi 会话，
 * 必须能被新的 Worker 路径识别并继续多轮上下文。
 *
 * 流程：
 *   1. 用迁移前 local 路径（Pi RpcClient 直连 CLI）创建会话，让模型记住一个唯一词。
 *   2. 用新 Worker 路径 resume 同一 runtimeSessionId，问这个词。
 *   3. 断言 Worker 的 SQLite 里出现这个词 → 证明旧会话被新代码识别恢复。
 *
 * token 用简单可复述的词（如 BANANA-XXXX），避免复杂 UUID 导致模型复述失真。
 *
 * 不依赖 cgroup：环境不可写时 ResourceGuard 自动降级 NoopResourceScope，
 * 本脚本只验证 resume 语义，不验证 cgroup 进程树（那是 verify:pi-worker-runtime 的职责）。
 *
 * 环境变量：ANTHROPIC_AUTH_TOKEN/BASE_URL/MODEL 或 OPENAI_API_KEY/BASE_URL/MODEL
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const providerEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, value]) =>
      value !== undefined &&
      (key.startsWith('OPENAI_') || key.startsWith('ANTHROPIC_') || key.startsWith('DEEPSEEK_')),
  ),
) as Record<string, string>
assert(
  providerEnv.OPENAI_API_KEY || providerEnv.ANTHROPIC_AUTH_TOKEN,
  'OPENAI_API_KEY or ANTHROPIC_AUTH_TOKEN is required',
)

const tempRoot = mkdtempSync(join(tmpdir(), 'pi-worker-resume-'))
process.env.BEECODEAI_DIR = tempRoot
// Pi CLI: --session 做 partial-UUID 匹配，--session-id 做精确创建。
// resume 验证必须用纯 UUID，与生产 Daemon Session ID 格式一致。
const sessionId = randomUUID()
const taskId = `resume-task-${process.pid}`
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
  { buildRuntimeEnv },
  { getPiCliPath, piSessionDir, resolvePiModel },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
  import('../src/services/runtime-env'),
  import('../src/runtime/pi/config'),
])

const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: string
      pid?: number
      port?: number
      committedThrough?: number
    }
    if (request.url === '/api/daemon/runtimeWorker/attach') {
      await runtimeWorkerRegistry.attach(body.sessionId, body.pid!)
    } else if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
      const config = await runtimeWorkerRegistry.bootstrap(body.sessionId, body.pid!, body.port!)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(config))
      return
    } else if (request.url === '/api/daemon/runtimeWorker/startupResult') {
      runtimeWorkerRegistry.reportStartupResult(
        body.sessionId,
        body as Parameters<typeof runtimeWorkerRegistry.reportStartupResult>[1],
      )
    } else if (request.url === '/api/daemon/runtimeWorker/messageCommitted') {
      runtimeWorkerRegistry.reportCommitted(body.sessionId, body.committedThrough!)
    } else {
      response.writeHead(404)
      response.end('not found')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('null')
  } catch (error) {
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  }
})
await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
const callbackPort = (callbackServer.address() as AddressInfo).port
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callbackPort}`)

const guard = new ResourceGuard()
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
const resolvedModel = resolvePiModel(providerEnv)
const runtimeEnv = buildRuntimeEnv({
  agentId: 'pi-resume-verifier',
  taskId,
  extra: resolvedModel.extraEnv,
})

// 简单可复述的唯一词：BANANA-XXXXXXXX，避免复杂 UUID 让模型复述失真。
const token = `BANANA-${randomUUID().slice(0, 8).toUpperCase()}`

// 1. 迁移前 local 路径创建 Pi 会话，让模型记住 token。
await runLegacyLocalTurn({
  runtimeSessionId: sessionId,
  sessionDir: piSessionDir(taskId),
  workdir,
  provider: resolvedModel.provider,
  modelId: resolvedModel.modelId,
  runtimeEnv,
  cliPath: getPiCliPath(),
  prompt: `记住这个精确的词以备后用: ${token}。现在原样复述它。`,
  expectedText: token,
})
console.error('legacy session files:', JSON.stringify(readdirSync(piSessionDir(taskId))))

let messageStorePath: string | undefined
registry.registerPlaceholder(sessionId)
registry.attachTurnQueue(sessionId, [])
const scope = await guard.createScope(sessionId)
const fallbackReason = guard.fallbackReason
console.error(`cgroup fallback: ${fallbackReason}`)

try {
  // 2. 新 Worker 路径 resume 同一 runtimeSessionId。
  const worker = await createRuntimeWorkerSession({
    registry,
    scope,
    sessionId,
    taskId,
    agentId: 'pi-resume-verifier',
    workdir,
    context: undefined,
    providerEnv,
    runtimeSessionId: sessionId,
    onScopeCleanup: (id) => guard.unregisterScope(id),
    runtimeType: 'pi',
  })
  messageStorePath = worker.messageStorePath
  assert.equal(
    worker.handle.runtimeSessionId,
    sessionId,
    'Worker must preserve runtimeSessionId on resume',
  )
  registry.openWorkerSession({
    sessionId,
    taskId,
    agentId: 'pi-resume-verifier',
    runtimeType: 'pi',
    runtimeSession: worker.handle,
    messageStorePath,
  })
  await worker.activate()

  // 3. Worker 问 token，验证 Pi 真的恢复了旧会话上下文。
  const result = await worker.handle.prompt({
    text: '我刚才让你记住的词是什么？只回复那个词本身，不要其他文字。',
  })
  assert(
    result.disposition === 'started-turn' || result.disposition === 'steered-turn',
    `Pi rejected resume verification prompt: ${JSON.stringify(result)}`,
  )
  await waitForStoredText(sessionId, messageStorePath, token, 60_000)
  await registry.close(sessionId)

  console.log(
    JSON.stringify({
      ok: true,
      sessionId,
      runtimeSessionId: worker.handle.runtimeSessionId,
      token,
      fallbackReason,
    }),
  )
} finally {
  if (registry.get(sessionId)) await registry.close(sessionId).catch(() => undefined)
  guard.unregisterScope(sessionId)
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

async function waitForStoredText(
  id: string,
  storePath: string,
  expectedText: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const extractText = (messages: { content?: unknown }[]): string =>
    messages
      .flatMap((message) => {
        try {
          const parsed =
            typeof message.content === 'string' ? JSON.parse(message.content) : message.content
          const msg = parsed?.message ?? parsed
          const blocks = Array.isArray(msg?.content) ? msg.content : []
          return blocks.map((b: { text?: string }) => b?.text ?? '')
        } catch {
          return []
        }
      })
      .join('')
  let lastText = ''
  while (Date.now() < deadline) {
    const reader = new SessionMessageReader(id, storePath)
    const messages = reader.listNormalizedAfter(0)
    reader.close()
    // Worker 把 Pi 流式 text 拆成多个 delta 片段写 SQLite，需提取各片段 text 拼接后匹配。
    lastText = extractText(messages as { content?: unknown }[])
    if (lastText.includes(expectedText)) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  console.error('resumed assistant text (concatenated):', lastText.slice(0, 500))
  throw new Error(`timed out waiting for resumed Pi output containing ${expectedText}`)
}

interface LegacyLocalTurnOptions {
  runtimeSessionId: string
  sessionDir: string
  workdir: string
  provider: string
  modelId: string
  runtimeEnv: Record<string, string>
  cliPath: string
  prompt: string
  expectedText: string
}

async function runLegacyLocalTurn(options: LegacyLocalTurnOptions): Promise<void> {
  const { RpcClient } = await import('@earendil-works/pi-coding-agent')
  const client = new RpcClient({
    cliPath: options.cliPath,
    cwd: options.workdir,
    provider: options.provider,
    model: options.modelId,
    env: options.runtimeEnv,
    args: ['--session-id', options.runtimeSessionId, '--session-dir', options.sessionDir],
  })
  await client.start()
  try {
    const assistantMessage = new Promise<string>((resolve) => {
      const unsubscribe = client.onEvent((event: unknown) => {
        const value = event as { type?: string; message?: { role?: string } }
        if (value.type !== 'message_end' || value.message?.role !== 'assistant') return
        unsubscribe()
        resolve(JSON.stringify(value.message))
      })
    })
    await client.prompt(options.prompt)
    const response = await Promise.race([
      assistantMessage,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('legacy local Pi turn timed out')), 90_000),
      ),
    ])
    assert(
      response.includes(options.expectedText),
      `legacy local Pi response lost session context: ${response.slice(0, 300)}`,
    )
  } finally {
    await client.stop()
  }
}
