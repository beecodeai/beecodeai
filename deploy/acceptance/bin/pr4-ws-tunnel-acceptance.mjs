#!/usr/bin/env node
/**
 * PR4 同版本端到端验收（真实 Server + 真实 Daemon）。
 *
 * 判据：
 *  1. 证明 Daemon listener 只绑 loopback，且用 iptables 阻断到该端口的入站后
 *     Server→Daemon 的全部调用仍可用（反向 WS 隧道）；
 *  2. 覆盖提案 §2.3 的关键入口（含 agent-self-test / session-coordinator / daemon 任务根扫描）；
 *  3. 断线恢复（Daemon 进程重启后 Server 重新 online）；
 *  4. Server 重启后 Daemon 重连、调度恢复；
 *  5. 结束时清理本轮进程/DB/iptables 规则。
 *
 * 用法（需导出 PG17_DATABASE_URL / PG17_APP_DATABASE_URL）：
 *   node deploy/acceptance/bin/pr4-ws-tunnel-acceptance.mjs
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { lstat, mkdir, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import WebSocket from 'ws'
import { daemonRoot, repositoryRoot, serverRoot, startProduct } from '../environment/commands.mjs'
import { enrollComputerForAcceptance } from '../environment/computer-identity.mjs'
import {
  acceptanceDatabaseUrl,
  buildDatabaseName,
  provisionAcceptanceDatabase,
} from '../environment/database.mjs'
import { createEnvironmentLayout } from '../environment/layout.mjs'
import { parseEnvironmentArguments, resolveAcceptanceNetwork } from '../environment/network.mjs'
import { startOwnedProcess, stopOwnedProcess } from '../environment/process-tree.mjs'
import {
  buildDaemonRuntimeConfiguration,
  buildServerRuntimeConfiguration,
  daemonConfigPath,
} from '../environment/product-config.mjs'
import { postRpc, waitForComputer, waitForDaemon, waitForServer } from '../environment/readiness.mjs'

const requireFromServer = createRequire(join(serverRoot, 'package.json'))
const { Client } = requireFromServer('pg')

const results = []
const daemonLog = []
const report = []
function pass(name, detail) {
  results.push({ name, status: 'pass', detail })
  console.log('PASS ' + name + (detail ? ' :: ' + detail : ''))
}
function fail(name, detail) {
  results.push({ name, status: 'fail', detail })
  console.log('FAIL ' + name + (detail ? ' :: ' + detail : ''))
}
function info(name, detail) {
  console.log('INFO ' + name + (detail ? ' :: ' + detail : ''))
}
async function step(name, fn) {
  try {
    const detail = await fn()
    pass(name, detail ?? '')
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error))
  }
}
function short(value, max = 400) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  return text.length > max ? text.slice(0, max) + '…' : text
}
async function waitFor(label, operation, timeoutMs = 30000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await operation()
      if (value) return value
      last = value
    } catch (error) {
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error('timeout waiting for ' + label + (last ? ': ' + short(last) : ''))
}

const options = parseEnvironmentArguments([])
const network = await resolveAcceptanceNetwork(options)
const environmentId = 'pr4accept' + Date.now().toString(36)
const databaseName = buildDatabaseName(environmentId)
const layout = await createEnvironmentLayout({ repositoryRoot, environmentId })
const serverEnv = buildServerRuntimeConfiguration(
  network,
  layout,
  acceptanceDatabaseUrl(databaseName),
).env
const daemonEnvExtra = {
  BEECODEAI_SERVER_TASK_TTL: '1',
}
const daemonPort = network.daemonPort
// 可选：PR4_ACCEPTANCE_ENV 指向 Credential env 文件（含 ACCEPTANCE_ANTHROPIC_*），
// 提供时用真实 Provider 让 runtime 数据面可用；不提供时用占位 Provider。
function loadEnvFile(path) {
  const values = {}
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq < 0) continue
    let value = trimmed.slice(eq + 1)
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    )
      value = value.slice(1, -1)
    values[trimmed.slice(0, eq)] = value
  }
  return values
}
const providerEnv = process.env.PR4_ACCEPTANCE_ENV
  ? loadEnvFile(process.env.PR4_ACCEPTANCE_ENV)
  : null
const providerConfig = providerEnv
  ? {
      apiKey: providerEnv.ACCEPTANCE_ANTHROPIC_API_KEY,
      anthropicUrl: providerEnv.ACCEPTANCE_ANTHROPIC_BASE_URL,
      openaiUrl: providerEnv.ACCEPTANCE_OPENAI_BASE_URL,
      modelId: providerEnv.ACCEPTANCE_ANTHROPIC_MODEL,
    }
  : {
      apiKey: 'pr4-test-key',
      anthropicUrl: 'http://127.0.0.1:9',
      openaiUrl: 'http://127.0.0.1:9',
      modelId: 'pr4-model',
    }
let server = null
let daemon = null
let daemonRuntime = null
let computerId = null
let token = null
let iptablesInstalled = false

function startServer() {
  return startProduct(['run', 'start:production'], {
    cwd: serverRoot,
    env: { ...serverEnv, ...daemonEnvExtra },
    logPath: join(layout.reportRoot, 'server.log'),
  })
}
function startDaemon() {
  const child = startOwnedProcess('bun', daemonRuntime.entryArgs, {
    cwd: daemonRoot,
    env: {
      ...process.env,
      ...daemonRuntime.env,
      // 测试钩子：把任务根清理扫描周期压到 1s，让验收不必等 5min。
      BEECODEAI_DAEMON_TASK_SWEEP_INTERVAL_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  })
  const append = (text) => {
    daemonLog.push(text)
    try {
      appendFileSync(join(layout.reportRoot, 'daemon.log'), text)
    } catch {}
  }
  child.stdout?.on('data', (chunk) => append(chunk.toString()))
  child.stderr?.on('data', (chunk) => append('STDERR ' + chunk.toString()))
  return child
}
function daemonTail(max = 2000) {
  return daemonLog.join('').split('\n').slice(-40).join('\n').slice(-max)
}
async function stopDaemon() {
  if (!daemon) return
  const child = daemon
  daemon = null
  await stopOwnedProcess(child).catch(() => {})
}
function iptablesDelete(args) {
  try {
    execFileSync('sudo', ['-n', 'iptables', '-D', 'INPUT', ...args])
  } catch {}
}
function applyFullDrop() {
  iptablesDelete(['!', '-i', 'lo', '-p', 'tcp', '--dport', String(daemonPort), '-j', 'DROP'])
  iptablesDelete(['-p', 'tcp', '--dport', String(daemonPort), '-j', 'DROP'])
  execFileSync('sudo', ['-n', 'iptables', '-I', 'INPUT', '1', '-p', 'tcp', '--dport', String(daemonPort), '-j', 'DROP'])
  iptablesInstalled = true
}
/** 阻断非 loopback 入站：模拟「Server 在远端、够不到 Daemon 端口」，同时保留本机 worker。 */
function switchToLoopbackExempt() {
  iptablesDelete(['-p', 'tcp', '--dport', String(daemonPort), '-j', 'DROP'])
  execFileSync('sudo', ['-n', 'iptables', '-I', 'INPUT', '1', '!', '-i', 'lo', '-p', 'tcp', '--dport', String(daemonPort), '-j', 'DROP'])
  iptablesInstalled = true
}
function removeIptables() {
  if (!iptablesInstalled) return
  iptablesInstalled = false
  iptablesDelete(['-p', 'tcp', '--dport', String(daemonPort), '-j', 'DROP'])
  iptablesDelete(['!', '-i', 'lo', '-p', 'tcp', '--dport', String(daemonPort), '-j', 'DROP'])
}
async function rpcTry(method, params) {
  const response = await fetch(network.daemonServerUrl + '/api/' + method, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
    body: JSON.stringify(params),
  })
  const contentType = response.headers.get('content-type') || ''
  let body
  if (contentType.includes('application/json')) body = await response.json().catch(() => null)
  else body = Buffer.from(await response.arrayBuffer())
  return { status: response.status, ok: response.ok, contentType, body, headers: response.headers }
}
async function rpcOk(method, params) {
  const outcome = await rpcTry(method, params)
  if (!outcome.ok) {
    const code = outcome.body && typeof outcome.body === 'object' && !Buffer.isBuffer(outcome.body) ? outcome.body.code : ''
    throw new Error(method + ' -> HTTP ' + outcome.status + (code ? ' ' + code : '') + ': ' + short(outcome.body, 200))
  }
  return outcome.body
}
async function waitForOnline(label, timeoutMs = 90000) {
  return waitFor(label, async () => {
    const outcome = await rpcTry('computer/status', { id: computerId })
    if (!outcome.ok) return false
    return outcome.body && outcome.body.online === true ? outcome.body : false
  }, timeoutMs)
}
async function writeReport(status) {
  report.push({ generatedAt: new Date().toISOString(), environmentId, databaseName, network, results })
  const path = join(layout.reportRoot, 'pr4-acceptance-report.json')
  await writeFile(path, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
  console.log('REPORT ' + path)
  return path
}

try {
  await provisionAcceptanceDatabase('create', databaseName)
  server = startServer()
  await waitForServer(network)

  const email = 'acceptance-admin@example.test'
  const password = 'acceptance-password'
  const health = await postRpc(network.daemonServerUrl, 'server/health', {})
  if (!health.initialized) {
    await postRpc(network.daemonServerUrl, 'auth/bootstrap', {
      bootstrapCode: 'accept01',
      email,
      displayName: 'PR4 Admin',
      password,
    })
  }
  const auth = await postRpc(network.daemonServerUrl, 'auth/login', { email, password })
  token = auth.token

  const created = await rpcOk('computer/create', { name: 'PR4 acceptance computer' })
  computerId = created.computerId
  const installConfig = await rpcOk('computer/installConfig', { id: computerId })
  const computerConfig = await enrollComputerForAcceptance({ installConfig })
  await writeFile(daemonConfigPath(layout), JSON.stringify(computerConfig) + '\n', { mode: 0o600 })
  daemonRuntime = buildDaemonRuntimeConfiguration(network, layout, computerConfig)
  daemon = startDaemon()
  await waitForDaemon(network)
  await waitForComputer(network, computerId, token)
  info('setup', 'server=' + network.daemonServerUrl + ' daemonPort=' + daemonPort + ' computerId=' + computerId)

  // 1) listener 绑定 + 阻断入站对照
  await step('listener-loopback-only', async () => {
    const out = execFileSync('ss', ['-ltnp'], { encoding: 'utf8' })
    const lines = out.split('\n').filter((line) => line.includes(':' + daemonPort + ' '))
    if (lines.length === 0) throw new Error('no listener for daemon port')
    if (lines.some((line) => !/127\.0\.0\.1:/.test(line))) throw new Error('non-loopback listener: ' + lines.join('|'))
    return lines.map((l) => l.trim()).join(' ; ')
  })
  await step('direct-status-before-block', async () => {
    const response = await fetch(network.daemonUrl + '/api/daemon/status')
    if (!response.ok) throw new Error('HTTP ' + response.status)
    const body = await response.json()
    if (body.status !== 'ok') throw new Error('unexpected status body')
    return 'HTTP 200 status=ok (blocked=no)'
  })
  applyFullDrop()
  await step('iptables-block-active', async () => {
    let reachable = false
    try {
      const response = await fetch(network.daemonUrl + '/api/daemon/status', { signal: AbortSignal.timeout(3000) })
      reachable = response.ok
    } catch {
      reachable = false
    }
    if (reachable) throw new Error('direct status still reachable after DROP')
    const rule = execFileSync('sudo', ['-n', 'iptables', '-S', 'INPUT'], { encoding: 'utf8' })
    return 'direct status unreachable; rule: ' + rule.split('\n').find((l) => l.includes(String(daemonPort)))
  })

  // 2) 入口 #1/#4：隧道就绪 + computer/status
  await step('entry-01+04-computer-status', async () => {
    const body = await rpcOk('computer/status', { id: computerId })
    if (body.online !== true) throw new Error('online=false')
    return 'online=true instanceId=' + String(body.instanceId).slice(0, 8) + ' platform=' + body.platform
  })

  // 3) 入口 #2/#3：transient（一元 + 二进制）
  await step('entry-02-transient-unary', async () => {
    const resource = await rpcOk('computer/resource', { id: computerId })
    const runtime = await rpcOk('computer/runtimeInfo', { id: computerId })
    const skills = await rpcOk('computer/skillList', { id: computerId })
    const directLines = execFileSync('ss', ['-tnp'], { encoding: 'utf8' })
      .split('\n')
      .filter((line) => line.includes(':' + daemonPort + ' '))
    const serverDirect = directLines.filter((line) => /users:\(\("node"/.test(line))
    if (serverDirect.length > 0) throw new Error('Server opened a direct connection: ' + serverDirect.join('|'))
    if (!Array.isArray(runtime.items) || !Array.isArray(skills.items)) throw new Error('unexpected shape')
    return 'resource.isolation=' + resource.isolation + ' runtimes=' + runtime.items.length + ' skills=' + skills.items.length + ' direct-Server-connections=' + serverDirect.length + ' other-conns=' + directLines.length
  })
  await step('entry-03-skill-read-binary', async () => {
    const skills = await rpcOk('computer/skillList', { id: computerId })
    const names = skills.items.map((s) => s.name)
    const candidates = ['gstack-upgrade', 'naive-ui', 'vue-best-practices', ...names]
    let lastError = null
    for (const name of candidates) {
      const outcome = await rpcTry('computer/skillRead', { id: computerId, skillName: name })
      if (outcome.ok && Buffer.isBuffer(outcome.body) && outcome.body.length > 0) {
        const sha = createHash('sha256').update(outcome.body).digest('hex').slice(0, 16)
        return 'skill=' + name + ' bytes=' + outcome.body.length + ' sha256=' + sha
      }
      lastError = name + ' -> ' + outcome.status + ' ' + short(outcome.body, 120)
    }
    throw new Error('no readable skill: ' + lastError)
  })

  // 4) 播种 provider/agent/repo/task，触发 Session
  const provider = await rpcOk('modelProvider/create', {
    name: 'PR4 provider',
    apiKey: providerConfig.apiKey,
    anthropicUrl: providerConfig.anthropicUrl,
    openaiUrl: providerConfig.openaiUrl,
    isSupportResponsesApi: false,
    models: [{ id: providerConfig.modelId }],
  })
  const agent = await rpcOk('agent/create', {
    name: 'PR4 agent',
    computerId,
    runtimeType: 'claude',
    providerId: provider.id,
    modelId: providerConfig.modelId,
    modelApi: 'anthropic.messages',
  })
  const repo = await rpcOk('repo/create', { name: 'PR4 repo', repoType: 'local_path', computerId, localPath: layout.fixtureRepoRoot })
  const task = await rpcOk('task/create', { repoId: repo.id, title: 'PR4 acceptance task' })
  await rpcOk('comment/create', { taskId: task.id, content: '[@PR4 agent](mention://agent/' + agent.id + ')' })
  const session = await waitFor('session planning', async () => {
    const listed = await rpcOk('session/list', {})
    return listed.items.find((item) => item.taskId === task.id) || false
  }, 60000)
  const sessionId = session.sessionId ?? session.id
  info('session', 'sessionId=' + sessionId + ' status=' + short(session))

  // 切换到「非 loopback 入站阻断」：本机 runtime worker 需要 loopback（生产主机防火墙放行），
  // 而 Server 方向仍被阻断；本机运行说明见报告。
  await step('iptables-loopback-exempt', async () => {
    switchToLoopbackExempt()
    const rule = execFileSync('sudo', ['-n', 'iptables', '-S', 'INPUT'], { encoding: 'utf8' })
    return rule.split('\n').find((l) => l.includes(String(daemonPort))) || 'rule-missing'
  })
  await step('session-runtime-active', async () => {
    await rpcOk('comment/create', { taskId: task.id, content: '[@PR4 agent](mention://agent/' + agent.id + ')' })
    const status = await waitFor('session runtime present', async () => {
      const current = await rpcOk('session/status', { sessionId })
      return current.runtimePresent === true ? current : false
    }, 120000)
    return 'runtimePresent=true lastStatus=' + status.lastStatus
  })

  // 5) 入口 #2/#12c：session 控制面
  await step('entry-02+12c-session-control', async () => {
    // 无授权 Provider 时部分 runtime 数据面会返回业务错误；只有传输错误才算失败。
    const outcomes = []
    for (const [method, params] of [
      ['session/status', { sessionId }],
      ['session/runtimeInfo', { sessionId }],
      ['session/contextUsage', { sessionId }],
      ['session/gitStatus', { sessionId }],
    ]) {
      const outcome = await rpcTry(method, params)
      const code = outcome.ok ? 'ok' : (outcome.body && outcome.body.code) || 'HTTP ' + outcome.status
      if (!outcome.ok && /ComputerOffline|DaemonTimeout|InvalidDaemonResponse/.test(String(code)))
        throw new Error(method + ' transport failed: ' + code)
      outcomes.push(method + '=' + code)
    }
    return outcomes.join(' ')
  })
  await step('entry-02-session-messages', async () => {
    const messages = await rpcOk('session/messages', { sessionId, limit: 10 })
    return 'events=' + messages.events.length + ' hasMore=' + messages.hasMore
  })

  // 6) 入口 #5/#6：workfile validate + 二进制读取
  await step('entry-05+06-workfile', async () => {
    const workdir = join(layout.daemonDataRoot, 'tasks', String(task.id), 'workdirs', String(agent.id))
    await mkdir(workdir, { recursive: true })
    const payload = 'pr4 workfile ' + environmentId + '\n'
    const candidatePath = join(workdir, 'pr4-workfile.txt')
    await writeFile(candidatePath, payload)
    const createdWorkfile = await rpcOk('workfile/create', { sessionId, candidatePath })
    const ref = createdWorkfile.workfileRef
    const access = await rpcOk('file/createAccessUrl', { ref })
    const url = new URL(access.accessPath, network.daemonServerUrl + '/')
    const response = await fetch(url, { headers: { authorization: 'Bearer ' + token } })
    const body = Buffer.from(await response.arrayBuffer())
    const expected = createHash('sha256').update(payload).digest('hex')
    const actual = createHash('sha256').update(body).digest('hex')
    if (!response.ok || actual !== expected) throw new Error('workfile download mismatch HTTP ' + response.status)
    return 'ref=' + ref + ' bytes=' + body.length + ' sha256-match=true'
  })

  // 7) 入口 #7：pullRequest/view（无远程 PR，期望 daemon 业务错误而非 ComputerOffline）
  await step('entry-07-pull-request', async () => {
    const outcome = await rpcTry('pullRequest/view', { taskId: task.id })
    const code = outcome.ok ? 'ok' : (outcome.body && outcome.body.code) || 'HTTP ' + outcome.status
    if (/ComputerOffline|DaemonTimeout|InvalidDaemonResponse/.test(String(code))) throw new Error('transport failed: ' + code)
    return 'daemon business outcome code=' + code
  })

  // 8) 入口 #10：acceptance/terminateWorker（无 worker，期望 daemon 业务错误而非 ComputerOffline）
  await step('entry-10-acceptance-fault', async () => {
    const status = await rpcOk('computer/status', { id: computerId })
    const outcome = await rpcTry('acceptance/terminateWorker', { computerId, daemonInstanceId: status.instanceId, sessionId })
    const code = outcome.ok ? 'terminated' : (outcome.body && outcome.body.code) || 'HTTP ' + outcome.status
    if (/ComputerOffline|DaemonTimeout|InvalidDaemonResponse/.test(String(code))) throw new Error('transport failed: ' + code)
    return 'daemon business outcome code=' + code
  })

  // 9) 入口 #11：messagesStream（人类 WS 订阅）
  await step('entry-11-messages-stream', async () => {
    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(network.webSocketUrl, ['beecodeai.session', 'beecodeai.token.' + token], { origin: network.webappUrl })
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('timeout')) }, 15000)
      ws.on('open', () => ws.send(JSON.stringify({ type: 'subscribe', requestId: 'pr4-sub', sessionId, lastSeq: 0 })))
      ws.on('message', (raw) => {
        let message
        try { message = JSON.parse(raw.toString()) } catch { return }
        if (message.type === 'subscribe-response') {
          clearTimeout(timer)
          ws.close()
          if (message.ok) resolve('subscribe-ok')
          else reject(new Error('subscribe-response code=' + (message.error?.code || 'unknown')))
        }
      })
      ws.on('error', (error) => { clearTimeout(timer); reject(error) })
    })
  })

  // 10) 入口 #12a：agent-self-test（无授权 Provider，期望 daemon/运行时业务错误）
  await step('entry-12a-agent-self-test', async () => {
    const outcome = await rpcTry('agent/selfTest', { agentId: agent.id })
    const code = outcome.ok ? 'ok' : (outcome.body && outcome.body.code) || 'HTTP ' + outcome.status
    if (/ComputerOffline|DaemonTimeout|InvalidDaemonResponse/.test(String(code))) throw new Error('transport failed: ' + code)
    return 'daemon business outcome code=' + code + (code === 'ok' ? '' : ' (no authorized provider credential in this session)')
  })

  // 11) 入口 #12b：task/cleanup via cleaner（关闭任务后等待 cleaner 经隧道调用 daemon task/cleanup）
  await step('entry-08+12b-task-cleanup', async () => {
    const task2 = await rpcOk('task/create', { repoId: repo.id, title: 'PR4 cleanup task' })
    await rpcOk('comment/create', { taskId: task2.id, content: '[@PR4 agent](mention://agent/' + agent.id + ')' })
    const taskRoot = join(layout.daemonDataRoot, 'tasks', String(task2.id))
    const taskRootStat = await waitFor('cleanup task root', async () => {
      try {
        return await lstat(taskRoot)
      } catch (error) {
        if (error?.code === 'ENOENT') return false
        throw error
      }
    }, 60000)
    if (Number(taskRootStat.ino) !== 256) {
      throw new Error('cleanup task root is not a Btrfs subvolume')
    }

    const nestedParent = join(taskRoot, 'workdirs', 'nested-parent')
    const nestedChild = join(nestedParent, 'nested-child')
    const uploadPath = join(taskRoot, 'uploads', 'acceptance', 'attachment.txt')
    await mkdir(join(taskRoot, 'workdirs'), { recursive: true })
    execFileSync('/usr/bin/btrfs', ['subvolume', 'create', nestedParent])
    execFileSync('/usr/bin/btrfs', ['subvolume', 'create', nestedChild])
    await writeFile(join(nestedChild, 'payload.txt'), 'nested cleanup acceptance\n')
    await mkdir(join(taskRoot, 'uploads', 'acceptance'), { recursive: true })
    await writeFile(uploadPath, 'attachment cleanup acceptance\n')

    const before = daemonLog.join('').length
    await rpcOk('task/close', { id: task2.id })
    // TASK_TTL=1s + 扫描间隔 1s：下一轮 daemon 扫描判定可清并删除整棵根（含嵌套子卷）。
    await waitFor('task root removed by daemon sweep', async () => {
      try {
        await lstat(taskRoot)
        return false
      } catch (error) {
        if (error?.code === 'ENOENT') return true
        throw error
      }
    }, 60000)

    const database = new Client({ connectionString: acceptanceDatabaseUrl(databaseName) })
    await database.connect()
    let taskState
    try {
      const query = await database.query('SELECT "status","closedAt" FROM "tasks" WHERE "id"=$1', [
        task2.id,
      ])
      taskState = query.rows[0] ?? null
    } finally {
      await database.end()
    }
    if (!taskState || taskState.status !== 'closed' || taskState.closedAt === null)
      throw new Error('closed task row was not retained')
    if (!daemonLog.join('').slice(before).includes('daemon-task-sweep'))
      throw new Error('daemon-task-sweep log missing after close')

    return 'nested-depth=2 root-removed=true uploads-removed=true task-row-retained=true via daemon sweep'
  })

  // 12) 断线恢复：重启 Daemon，Server 先离线再自动 online
  await step('reconnect-daemon-restart', async () => {
    await stopDaemon()
    await waitFor('offline after daemon stop', async () => {
      const outcome = await rpcTry('computer/status', { id: computerId })
      return outcome.ok && outcome.body.online === false ? true : false
    }, 60000)
    daemon = startDaemon()
    let status
    try {
      status = await waitForOnline('daemon reconnect', 180000)
    } catch (error) {
      throw new Error((error.message || String(error)) + ' | DAEMON_TAIL: ' + daemonTail())
    }
    return 'offline observed then online=true instanceId=' + String(status.instanceId).slice(0, 8)
  })

  // 12b) 入口 #9/#12c：session/close（Server 侧 session 生命周期收口）
  await step('entry-09+12c-session-close', async () => {
    const outcome = await rpcTry('session/close', { sessionId })
    if (!outcome.ok || outcome.body?.accepted !== true)
      throw new Error(
        'session/close failed: HTTP ' + outcome.status + ' ' + short(outcome.body, 160),
      )
    const ended = await waitFor(
      'session desiredState=ended',
      async () => {
        const row = await rpcOk('session/get', { sessionId })
        return row.desiredState === 'ended' ? row : false
      },
      30000,
    )
    return 'accepted=true desiredState=' + ended.desiredState
  })

  // 13) Server 重启：Daemon 隧道重连、调度恢复
  await step('server-restart-reconnect', async () => {
    await stopOwnedProcess(server)
    server = null
    await sleep(1000)
    server = startServer()
    await waitForServer(network)
    const status = await waitForOnline('daemon reconnect after server restart', 120000)
    const sessionStatus = await rpcOk('session/status', { sessionId })
    return 'online=true instanceId=' + String(status.instanceId).slice(0, 8) + ' session/status=' + short(sessionStatus, 100)
  })
} catch (error) {
  fail('driver', error instanceof Error ? error.stack || error.message : String(error))
} finally {
  removeIptables()
  await stopDaemon()
  if (server) { await stopOwnedProcess(server).catch(() => {}); server = null }
  try { await provisionAcceptanceDatabase('drop', databaseName) } catch (error) { console.log('WARN drop db: ' + error.message) }
  try { await rm(layout.environmentRoot, { recursive: true, force: true }) } catch (error) { console.log('WARN remove environment: ' + error.message) }
  const failed = results.filter((r) => r.status === 'fail')
  const path = await writeReport(failed.length === 0 ? 'passed' : 'failed')
  console.log('SUMMARY total=' + results.length + ' pass=' + results.filter((r) => r.status === 'pass').length + ' fail=' + failed.length)
  if (process.env.PR4_KEEP_LOGS === '1') {
    console.log('DAEMON LOG TAIL\n' + daemonLog.join('').split('\n').slice(-60).join('\n'))
  }
  process.exitCode = failed.length === 0 ? 0 : 1
}
