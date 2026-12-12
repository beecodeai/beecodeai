import { strict as assert } from 'node:assert'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tempRoot = await mkdtemp(join(tmpdir(), 'dsh-accept-verify-'))
process.env.BEECODEAI_DIR = tempRoot
// dsh 的会话落在 $DSH_HOME/sessions，跨进程持久化：不隔离的话固定 sessionId 第二次跑会撞
// already exists，也会在跑测的机器上留会话。指到本轮临时目录，随 tempRoot 一起删除。
process.env.DSH_HOME = join(tempRoot, 'dsh-home')

const providerEnv = {
  ANTHROPIC_AUTH_TOKEN: 'dummy-token',
  ANTHROPIC_BASE_URL: 'http://127.0.0.1:9',
  ANTHROPIC_MODEL: 'claude-3-5-sonnet-latest',
}
const modelApi = 'anthropic.messages' as const

const [
  { materializeDeepSeekHarnessLaunch, resolveDeepSeekHarnessProvider },
  { createDeepSeekHarnessConnection },
  { terminateDeepSeekHarnessProcess, withDeepSeekHarnessTimeout },
  { resolveDeepSeekHarnessProduct },
] = await Promise.all([
  import('../src/runtime/deepseekharness/config'),
  import('../src/runtime/deepseekharness/client-connection'),
  import('../src/runtime/deepseekharness/process-cleanup'),
  import('../src/runtime/deepseekharness/version'),
])

const product = await resolveDeepSeekHarnessProduct()
if (!product) throw new Error('dsh is unavailable')
const provider = resolveDeepSeekHarnessProvider(modelApi, providerEnv)
const launch = await materializeDeepSeekHarnessLaunch({
  taskId: 44600,
  sessionId: 9101,
  workerInstanceId: 'accept-verify',
  workdir: process.cwd(),
  systemPrompt: 'You are a verification harness.',
  providerEnv,
  modelApi,
})
const connection = await createDeepSeekHarnessConnection({
  env: process.env as Record<string, string>,
  workdir: process.cwd(),
  product,
  patchPath: launch.patchPath,
  apiKey: provider.apiKey,
})

const consumed: string[] = []
connection.client.onNotification((n) => {
  if (n.method === 'input.consumed')
    consumed.push(String((n.params as { inputId?: unknown }).inputId))
})

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
const stopFor = async (ms: number) => {
  connection.proc.kill('SIGSTOP')
  setTimeout(() => connection.proc.kill('SIGCONT'), ms)
}

try {
  await connection.client.request('session/create', { sessionId: 'accept-verify-session' })

  // 1) 停 2 秒：低于 3 秒预算，恢复后应当受理
  await connection.client.request('session/create', { sessionId: 'accept-verify-session' })
  const t1 = Date.now()
  await stopFor(2000)
  const started1 = Date.now()
  const accepted = await withDeepSeekHarnessTimeout(
    connection.client.request('session/prompt', {
      sessionId: 'accept-verify-session',
      inputId: 'evt:1',
      text: 'hello from acceptance probe',
      delivery: 'queue',
    }),
    'session/prompt',
  )
  const elapsed1 = Date.now() - started1
  console.log(
    'STOP-2S accepted:',
    JSON.stringify(accepted),
    'elapsedMs=' + elapsed1,
    'preStopMs=' + (started1 - t1),
  )

  await delay(300)
  console.log('input.consumed seen:', JSON.stringify(consumed))

  // 2) 停 5 秒：超过 3 秒预算，应当超时失败
  await stopFor(5000)
  const started2 = Date.now()
  let failure = ''
  try {
    await withDeepSeekHarnessTimeout(
      connection.client.request('session/prompt', {
        sessionId: 'accept-verify-session',
        inputId: 'evt:2',
        text: 'second probe while stopped',
        delivery: 'queue',
      }),
      'session/prompt',
    )
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error)
  }
  console.log('STOP-5S failure:', failure, 'elapsedMs=' + (Date.now() - started2))
  assert.match(failure, /超时（3000ms）/)
} finally {
  try {
    connection.proc.kill('SIGCONT')
    await connection.client.request('shutdown', {}).catch(() => undefined)
  } finally {
    await terminateDeepSeekHarnessProcess(connection.proc).catch(() => undefined)
    await rm(tempRoot, { recursive: true, force: true })
  }
}
