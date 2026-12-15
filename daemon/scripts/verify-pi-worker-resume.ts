/** Verify the managed Pi Worker persists and resumes a completed turn by runtime session ID. */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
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
const taskId = 900002
const agentId = 900003
const workdir = join(tempRoot, 'workdir')
mkdirSync(workdir, { recursive: true })

const [
  { ResourceGuard },
  { createRuntimeWorkerSession, setRuntimeWorkerDaemonBaseUrl },
  { runtimeWorkerRegistry },
  { SessionMessageReader },
  { SessionRegistry },
] = await Promise.all([
  import('../src/resources/resource-guard'),
  import('../src/runtime/worker/runtime-worker-factory'),
  import('../src/runtime/worker/runtime-worker-registry'),
  import('../src/session/message-store/sqlite-store'),
  import('../src/session/registry'),
])

const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: number
      workerInstanceId: string
      pid?: number
      port?: number
      committedThrough?: number
    }
    if (request.url === '/api/daemon/runtimeWorker/attach') {
      await runtimeWorkerRegistry.attach(body.sessionId, body.pid!, body.workerInstanceId)
    } else if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
      const config = await runtimeWorkerRegistry.bootstrap(
        body.sessionId,
        body.port!,
        body.workerInstanceId,
      )
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(config))
      return
    } else if (request.url === '/api/daemon/runtimeWorker/startupResult') {
      runtimeWorkerRegistry.reportStartupResult(
        body.sessionId,
        body as Parameters<typeof runtimeWorkerRegistry.reportStartupResult>[1],
        body.workerInstanceId,
      )
    } else if (request.url === '/api/daemon/runtimeWorker/messageCommitted') {
      runtimeWorkerRegistry.reportCommitted(
        body.sessionId,
        body.committedThrough!,
        body.workerInstanceId,
      )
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
setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}`)

const guard = new ResourceGuard(undefined, { disable: true })
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
const token = `BANANA-${randomUUID().slice(0, 8).toUpperCase()}`

try {
  const fresh = await openWorker(900001)
  await promptUntilStored(
    fresh.sessionId,
    fresh.messageStorePath,
    fresh.handle,
    `记住这个精确的词以备后用: ${token}。现在原样复述它。`,
    token,
  )
  const runtimeSessionId = fresh.handle.runtimeSessionId
  await registry.close(fresh.sessionId)

  const sessionFile = findPiSessionFilePath(tempRoot, runtimeSessionId)
  assert(sessionFile !== undefined, `Pi session file was not persisted for ${runtimeSessionId}`)
  const configOverlay = join(
    tempRoot,
    'tasks',
    String(taskId),
    'sessions',
    `pi-agent-${fresh.sessionId}`,
    'models.json',
  )
  assert(
    configOverlay.startsWith(join(tempRoot, 'tasks')),
    'config overlay must stay in the task dir',
  )
  assert(existsSync(configOverlay), 'config overlay models.json was not written in the task dir')
  console.log(JSON.stringify({ sessionFile, configOverlay }))

  // 模拟任务关闭后的任务目录回收：会话文件在 session-stores，不应被删。
  rmSync(join(tempRoot, 'tasks', String(taskId)), { recursive: true, force: true })
  const sessionFileAfterTaskRootCleanup = findPiSessionFilePath(tempRoot, runtimeSessionId)
  assert(
    sessionFileAfterTaskRootCleanup !== undefined,
    `Pi session file was removed with the task root: ${runtimeSessionId}`,
  )
  console.log(JSON.stringify({ sessionFileAfterTaskRootCleanup }))

  const resumed = await openWorker(900004, runtimeSessionId)
  assert.equal(resumed.handle.runtimeSessionId, runtimeSessionId)
  await promptUntilStored(
    resumed.sessionId,
    resumed.messageStorePath,
    resumed.handle,
    '我刚才让你记住的词是什么？只回复那个词本身，不要其他文字。',
    token,
  )
  await registry.close(resumed.sessionId)

  console.log(JSON.stringify({ ok: true, runtimeSessionId }))
} finally {
  for (const sessionId of registry.listActiveIds()) {
    await registry.close(sessionId).catch(() => undefined)
  }
  await new Promise<void>((resolve) => callbackServer.close(() => resolve()))
  rmSync(tempRoot, { recursive: true, force: true })
}

/** 外置 pi 的会话文件位于 <BEECODEAI_DIR>/session-stores/<taskId>/pi/<runtimeSessionId>/ 下。 */
function findPiSessionFilePath(beecodeaiDir: string, runtimeSessionId: string): string | undefined {
  const sessionDir = join(beecodeaiDir, 'session-stores', String(taskId), 'pi', runtimeSessionId)
  let entries: string[]
  try {
    entries = readdirSync(sessionDir)
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.endsWith('.jsonl')) continue
    const filePath = join(sessionDir, entry)
    try {
      const header = JSON.parse(readFileSync(filePath, 'utf8').split('\n', 1)[0] ?? '')
      if (header && typeof header === 'object' && header.id === runtimeSessionId) return filePath
    } catch {
      // 无法解析首行 header 的文件不属于目标 id，跳过。
    }
  }
  return undefined
}

async function openWorker(sessionId: number, runtimeSessionId?: string) {
  registry.registerPlaceholder(sessionId, { taskId, agentId, runtimeType: 'pi' })
  registry.attachTurnQueue(sessionId)
  const scope = await guard.createScope(sessionId)
  try {
    const worker = await createRuntimeWorkerSession({
      registry,
      scope,
      serverUrl: 'http://127.0.0.1:1',
      computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      sessionId,
      taskId,
      agentId,
      workdir,
      context: undefined,
      providerEnv,
      runtimeSessionId,
      onScopeCleanup: (id) => guard.unregisterScope(id),
      runtimeType: 'pi',
    })
    registry.openWorkerSession({
      sessionId,
      taskId,
      agentId,
      runtimeType: 'pi',
      runtimeSession: worker.handle,
      messageStorePath: worker.messageStorePath,
    })
    await worker.activate()
    return { sessionId, handle: worker.handle, messageStorePath: worker.messageStorePath }
  } catch (error) {
    registry.discardOpeningSession(sessionId)
    guard.unregisterScope(sessionId)
    throw error
  }
}

async function promptUntilStored(
  sessionId: number,
  messageStorePath: string,
  handle: Awaited<ReturnType<typeof openWorker>>['handle'],
  prompt: string,
  expectedText: string,
): Promise<void> {
  const result = await handle.prompt({ inputId: 'evt:verify-pi-resume', text: prompt })
  assert.equal(result.disposition, 'accepted', `Prompt rejected: ${JSON.stringify(result)}`)
  const deadline = Date.now() + 90_000
  let observed = ''
  let messages: ReturnType<InstanceType<typeof SessionMessageReader>['listNormalizedAfter']> = []
  while (Date.now() < deadline) {
    const reader = new SessionMessageReader(sessionId, messageStorePath)
    // 只认模型输出：user_prompt 里带着要复述的词，拿它当证据会把「模型没答」判成通过。
    messages = reader.listNormalizedAfter(0).filter((m) => m.contentType !== 'user_prompt')
    reader.close()
    observed = messages.map(extractText).join('')
    if (observed.includes(expectedText)) return
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(
    `Pi output did not contain ${expectedText}: ${observed.slice(0, 500)} :: ${JSON.stringify(
      messages
        .slice(0, 3)
        .map((m) => ({ kind: m.kind, contentType: m.contentType, content: m.content })),
    ).slice(0, 1500)}`,
  )
}

/** normalized content 可能是字符串、user_prompt 对象或 SDKMessage 信封，统一提取可读文本。 */
function extractText(message: { content: unknown }): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (content === null || typeof content !== 'object') return ''
  const record = content as Record<string, unknown>
  if (typeof record.text === 'string') return record.text
  const inner = record.message as Record<string, unknown> | undefined
  const innerContent = inner?.content ?? record.content
  if (typeof innerContent === 'string') return innerContent
  if (Array.isArray(innerContent)) {
    return innerContent
      .map((block) =>
        block &&
        typeof block === 'object' &&
        typeof (block as Record<string, unknown>).text === 'string'
          ? ((block as Record<string, unknown>).text as string)
          : '',
      )
      .join('')
  }
  return ''
}
