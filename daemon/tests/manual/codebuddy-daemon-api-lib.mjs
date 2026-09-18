import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const PROD_PORTS = new Set(['9688', '9689', '9690'])
const PROD_ENV_NAMES = new Set(['prod', 'v4', 'v5', 'v6', 'v7'])

/** dev 数据根由 getBeecodeaiDir() 派生：源码与编译产物都落在 <repo>/data。 */
const DEV_RUNTIME_STATE = new URL('../../../data/daemon.runtime.json', import.meta.url)

/** 读取 `bun run dev` 发布的实际随机端口；文件缺失/损坏返回 undefined。 */
function readDevDaemonPort(runtimeStatePath) {
  try {
    const state = JSON.parse(readFileSync(runtimeStatePath, 'utf8'))
    return Number.isInteger(state.port) && state.port > 0 ? state.port : undefined
  } catch {
    return undefined
  }
}

export function buildConfig(env = process.env, runtimeStatePath = DEV_RUNTIME_STATE) {
  let daemonUrl
  if (env.DAEMON_URL) {
    daemonUrl = normalizeDaemonUrl(env.DAEMON_URL)
  } else {
    const devPort = readDevDaemonPort(runtimeStatePath)
    if (devPort === undefined) {
      throw new Error(
        'DAEMON_URL is required: dev daemon 端口由 OS 随机分配，未找到 data/daemon.runtime.json；请设置 DAEMON_URL 或先运行 bun run dev',
      )
    }
    daemonUrl = `http://127.0.0.1:${devPort}`
  }
  const url = new URL(daemonUrl)

  if (PROD_PORTS.has(url.port) && env.ALLOW_PRODUCTION_DAEMON_E2E !== '1') {
    throw new Error(
      `Refusing to run against production daemon port ${url.port}; use the dev daemon port`,
    )
  }
  if (!LOCAL_HOSTS.has(url.hostname) && env.ALLOW_REMOTE_DAEMON_E2E !== '1') {
    throw new Error(`Refusing to run against non-local daemon host ${url.hostname}`)
  }

  return {
    daemonUrl,
    wsUrl: `${daemonUrl.replace(/^http/, 'ws')}/ws/stream`,
    providerName: env.PROVIDER_NAME || 'cb-e2e',
    runId: env.E2E_RUN_ID || `e2e-cb-${Date.now()}`,
  }
}

export function assertSafeDaemonStatus(status, env = process.env) {
  const daemonEnv = String(status?.env || '').toLowerCase()

  if (!daemonEnv) {
    throw new Error(
      'Daemon /api/daemon/status does not expose env; restart with updated dev daemon',
    )
  }
  if (PROD_ENV_NAMES.has(daemonEnv)) {
    throw new Error(`Refusing to run against production daemon env ${daemonEnv}`)
  }
  if (Number(status?.activeQueries || 0) > 0 && env.ALLOW_ACTIVE_QUERIES_E2E !== '1') {
    throw new Error(`Refusing to run while daemon has activeQueries=${status.activeQueries}`)
  }
}

export function buildTriggerCommentParams({ taskId, agentId, content }) {
  return {
    taskId: taskId,
    authorId: 613681,
    authorType: 'human',
    content: `[@${agentId}](mention://agent/${agentId}) ${content}`,
  }
}

export function hasSdkMessage(events, messageType, fromIndex = 0) {
  return events
    .slice(fromIndex)
    .some((e) => e.type === 'SDKMessage' && e.data?.type === messageType)
}

export function hasInterruptedResult(events, fromIndex = 0) {
  return events
    .slice(fromIndex)
    .some(
      (e) =>
        e.type === 'SDKMessage' &&
        e.data?.type === 'result' &&
        e.data?.terminal_reason === 'aborted_streaming',
    )
}

export function findLatestSession(sessions, agentId) {
  return sessions
    .filter((session) => !agentId || session.agentId === agentId)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0]
}

export function providerConfigFromProcess(env = process.env) {
  return {
    apiKey: env.CODEBUDDY_API_KEY || '',
    openaiUrl: env.CODEBUDDY_BASE_URL || '',
    models: env.CODEBUDDY_MODEL ? [{ id: env.CODEBUDDY_MODEL }] : [],
  }
}

export async function ensureLocalWorkdir(runId) {
  const workdir = resolve('tmp', runId, 'workdir')
  await mkdir(workdir, { recursive: true })
  return workdir
}

export function log(msg) {
  console.log(`[${new Date().toISOString().slice(11, 19)}] ${msg}`)
}

export function fail(msg) {
  throw new Error(`❌ ${msg}`)
}

export function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

export function wsSend(ws, msg) {
  ws.send(JSON.stringify(msg))
}

export function uuid() {
  return crypto.randomUUID()
}

export function createApiClient(daemonUrl) {
  async function api(method, params = {}) {
    const url = `${daemonUrl}/api/${method}`
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
    if (!res.ok) {
      const body = await res.text()
      throw new Error(`${method} failed: ${res.status} ${body.slice(0, 500)}`)
    }
    return res.json()
  }

  async function getStatus() {
    const res = await fetch(`${daemonUrl}/api/daemon/status`)
    if (!res.ok) throw new Error(`/api/daemon/status failed: ${res.status} ${await res.text()}`)
    return res.json()
  }

  return { api, getStatus }
}

export async function connectAndSubscribeTask(wsUrl, taskId) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', resolveOpen)
    ws.addEventListener('error', rejectOpen)
    setTimeout(() => rejectOpen(new Error('WS connect timeout')), 5000)
  })
  log('WS connected')

  const events = []
  ws.addEventListener('message', (event) => {
    const data = JSON.parse(event.data.toString())
    if (data.type === 'session-event') {
      const ev = data.event
      events.push(ev)
      if (ev.type === 'SDKMessage') logSdkMessage(ev.data)
    } else if (data.type === 'task-event') {
      events.push({ type: 'task-event', event: data.event })
      log(`  WS task-event: ${data.event?.type || '?'}`)
    } else if (data.type.endsWith('-response') && data.ok === false) {
      events.push({ type: 'ws-error', data })
      log(`  WS ${data.type}: ${data.error?.code || 'error'}`)
    }
  })

  wsSend(ws, { type: 'subscribe-task', requestId: uuid(), taskId })
  return { ws, events }
}

function logSdkMessage(msg) {
  const terminal = msg?.terminal_reason ? ` terminal_reason=${msg.terminal_reason}` : ''
  const msgType = `${msg?.type || '?'}${msg?.subtype ? `/${msg.subtype}` : ''}${terminal}`
  if (msgType !== 'system/status') log(`  WS SDKMessage: ${msgType}`)
}

function normalizeDaemonUrl(rawUrl) {
  const url = new URL(rawUrl)
  return url.toString().replace(/\/$/, '')
}
