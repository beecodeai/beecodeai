import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:9628'
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const PROD_PORTS = new Set(['9688', '9689', '9690'])
const PROD_ENV_NAMES = new Set(['prod', 'v4', 'v5', 'v6'])

export function buildConfig(env = process.env) {
  const daemonUrl = normalizeDaemonUrl(env.DAEMON_URL || DEFAULT_DAEMON_URL)
  const url = new URL(daemonUrl)

  if (PROD_PORTS.has(url.port) && env.ALLOW_PRODUCTION_DAEMON_E2E !== '1') {
    throw new Error(
      `Refusing to run against production daemon port ${url.port}; use local dev port 9628`,
    )
  }
  if (url.port !== '9628' && env.ALLOW_NON_DEV_PORT_E2E !== '1') {
    throw new Error(`Refusing to run against non-dev daemon port ${url.port || '(default)'}`)
  }
  if (!LOCAL_HOSTS.has(url.hostname) && env.ALLOW_REMOTE_DAEMON_E2E !== '1') {
    throw new Error(`Refusing to run against non-local daemon host ${url.hostname}`)
  }

  return {
    daemonUrl,
    wsUrl: `${daemonUrl.replace(/^http/, 'ws')}/ws/stream`,
    providerId: env.PROVIDER_ID || 'cb-e2e',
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

export function providerEnvFromProcess(env = process.env) {
  const keys = [
    'CODEBUDDY_API_KEY',
    'CODEBUDDY_BASE_URL',
    'CODEBUDDY_MODEL',
    'CODEBUDDY_INTERNET_ENVIRONMENT',
  ]
  const providerEnv = {}
  for (const key of keys) {
    if (env[key]) providerEnv[key] = env[key]
  }
  return providerEnv
}

export function maskProviderEnv(providerEnv) {
  const masked = {}
  for (const [key, value] of Object.entries(providerEnv)) {
    masked[key] = /KEY|TOKEN|SECRET/i.test(key) ? maskSecret(value) : value
  }
  return masked
}

export function maskSecret(value) {
  if (!value) return ''
  if (value.length <= 8) return '***'
  return `${value.slice(0, 4)}***${value.slice(-4)}`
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
