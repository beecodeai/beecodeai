import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ProductClient } from './product-client.mjs'
import { readRequestFacts } from './request-facts.mjs'
import { createCliRunner, verifyCliEndpointRouting } from './cli-routing.mjs'

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds))

/**
 * 在运行中的本地验收环境上跑 CLI 端点路由校验：
 * - 通过 Human RPC 建一个专用任务并触发一个 Session（只需 Session 行，不要求 Runtime 就绪）；
 * - task list / runtime list / daemon resource 三个用例分别断言业务命令到 Server、本机命令到 Daemon；
 * - 请求事实从 <reportRoot>/server.log 与 daemon.log 读取（见 request-facts.mjs）。
 * 证据写入 <reportRoot>/cli-routing.json（0600）。
 */
export async function runCliRoutingCheck({
  serverUrl,
  daemonUrl,
  humanToken,
  computerToken,
  reportRoot,
  cliEntry,
  cwd,
  timeoutMs = 120_000,
}) {
  const client = new ProductClient({ serverUrl, token: humanToken })
  const repos = await client.rpc('repo/list', {})
  const repoId = (repos.items ?? [])[0]?.id
  if (!repoId) throw new Error('CLI routing check: no Repo available')
  const agents = await client.rpc('agent/list', {})
  const agentId = (agents.items ?? [])[0]?.id
  if (!agentId) throw new Error('CLI routing check: no Agent available')

  // 标题/正文保持中性，不写场景名或校验语义，避免诱导 Agent 按探针语义行动。
  const task = await client.createTask({
    repoId,
    title: `验收探针 ${Date.now()}`,
    timezone: 'Asia/Shanghai',
  })
  await client.createComment({
    taskId: task.id,
    content: `[@agent ${agentId}](mention://agent/${agentId}) 路由探针（无需处理）`,
    agentChanges: [{ action: 'assign_agent', agentId }],
  })
  const sessionId = await waitForSession(client, task.id, agentId, timeoutMs)

  const context = { serverUrl, daemonUrl, sessionId, agentId, taskId: task.id, computerToken }
  const runCli = createCliRunner({ cliEntry, cwd })
  const readFacts = async () => [
    ...readRequestFacts({ logPath: join(reportRoot, 'server.log'), endpointRole: 'server' }),
    ...readRequestFacts({ logPath: join(reportRoot, 'daemon.log'), endpointRole: 'daemon' }),
  ]

  const evidence = await verifyCliEndpointRouting({
    context,
    runCli,
    readFacts,
    factTimeoutMs: timeoutMs,
  })
  writeFileSync(
    join(reportRoot, 'cli-routing.json'),
    `${JSON.stringify({ serverUrl, daemonUrl, taskId: task.id, sessionId, agentId, evidence }, null, 2)}\n`,
    { mode: 0o600 },
  )
  return evidence
}

async function waitForSession(client, taskId, agentId, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const sessions = await client.sessions({ taskId, agentId })
    const id = (sessions.items ?? [])[0]?.id
    if (Number.isSafeInteger(id)) return id
    if (Date.now() >= deadline) throw new Error('CLI routing check: Session was not created')
    await delay(500)
  }
}
