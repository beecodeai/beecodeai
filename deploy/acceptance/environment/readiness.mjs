import { WebSocket } from 'ws'

const readinessTimeoutMs = 30_000
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isCanonicalBuildId(value) {
  if (typeof value !== 'string' || !/^\d{14}-[0-9a-f]{12}$/.test(value)) return false
  const parts = [
    [0, 4],
    [4, 6],
    [6, 8],
    [8, 10],
    [10, 12],
    [12, 14],
  ].map(([start, end]) => Number(value.slice(start, end)))
  const [year, month, day, hour, minute, second] = parts
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second))
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  )
}

export function assertDaemonStatus(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.status !== 'ok' ||
    value.env !== 'acceptance' ||
    'version' in value ||
    (value.buildId !== undefined && !isCanonicalBuildId(value.buildId))
  ) {
    throw new Error('Daemon status is not acceptance-ready')
  }
  return value
}

// health 的字段集合：新增的 state / error / database 是诊断用的，验收只要求它们取值合法。
// 旧 Server 没有 state / database，仍按 ready + initialized 判，所以这些字段都是可选的。
const HEALTH_FIELDS = new Set([
  'buildId',
  'database',
  'deployment',
  'error',
  'giteaEnabled',
  'initialized',
  'ready',
  'search',
  'serverId',
  'service',
  'state',
])
const HEALTH_STATES = [
  'database_unavailable',
  'database_initializing',
  'database_failed',
  'initializing',
  'initialization_failed',
  'ready',
]

export function assertServerHealth(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !HEALTH_FIELDS.has(key)) ||
    value.service !== 'beecodeai-server' ||
    value.ready !== true ||
    typeof value.initialized !== 'boolean' ||
    (value.giteaEnabled !== undefined && typeof value.giteaEnabled !== 'boolean') ||
    (value.state !== undefined &&
      (!HEALTH_STATES.includes(value.state) || value.state !== 'ready')) ||
    (value.error !== undefined && value.error !== null) ||
    (value.database !== undefined &&
      (typeof value.database !== 'object' ||
        value.database === null ||
        typeof value.database.connected !== 'boolean' ||
        (value.database.latencyMs !== null &&
          (!Number.isSafeInteger(value.database.latencyMs) || value.database.latencyMs < 0)))) ||
    (value.serverId !== null &&
      (typeof value.serverId !== 'string' ||
        value.serverId.length === 0 ||
        value.serverId.length > 64)) ||
    (value.deployment !== null &&
      (typeof value.deployment !== 'string' || value.deployment.length === 0)) ||
    (value.buildId !== undefined && !isCanonicalBuildId(value.buildId)) ||
    !value.search ||
    typeof value.search !== 'object' ||
    Array.isArray(value.search) ||
    !['oldestPendingAt,pendingDocuments,state'].includes(
      Object.keys(value.search).sort().join(','),
    ) ||
    !['normal', 'degraded', 'rebuilding', 'unavailable'].includes(value.search.state) ||
    !Number.isSafeInteger(value.search.pendingDocuments) ||
    value.search.pendingDocuments < 0 ||
    (value.search.oldestPendingAt !== null &&
      (!Number.isSafeInteger(value.search.oldestPendingAt) || value.search.oldestPendingAt < 0))
  ) {
    throw new Error('Server health response is not canonical')
  }
  return value
}

export async function postRpc(baseUrl, method, params, token) {
  let response
  try {
    response = await fetch(`${baseUrl}/api/${method}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(params),
    })
  } catch (error) {
    // fetch 的 TypeError 只说 "fetch failed"，拒绝连接/连接被关在 cause 里；不带上就没法判断是服务没起来还是连接抖动。
    const cause = error instanceof Error ? error.cause : undefined
    const detail =
      (cause && typeof cause === 'object' && 'code' in cause && String(cause.code)) ||
      (cause instanceof Error ? cause.message : String(cause ?? 'unknown cause'))
    throw new Error(`${method} request failed: ${detail}`)
  }
  let body
  try {
    body = await response.json()
  } catch {
    throw new Error(`${method} returned a non-JSON response (${response.status})`)
  }
  if (!response.ok) {
    const code = typeof body?.code === 'string' ? ` ${body.code}` : ''
    throw new Error(`${method} failed with ${response.status}${code}`)
  }
  return body
}

async function waitUntil(
  label,
  operation,
  { timeoutMs = readinessTimeoutMs, now = Date.now, wait = sleep } = {},
) {
  const deadline = now() + timeoutMs
  let lastError = new Error(`${label} is not ready`)
  do {
    try {
      return await operation()
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error))
    }
    await wait(100)
  } while (now() < deadline)
  throw new Error(`${label} readiness deadline exceeded: ${lastError.message}`)
}

export function waitForServer(network) {
  return waitUntil('Server', async () =>
    assertServerHealth(await postRpc(network.daemonServerUrl, 'server/health', {})),
  )
}

export function waitForDaemon(network) {
  return waitUntil('Daemon', async () => {
    const response = await fetch(`${network.daemonUrl}/api/daemon/status`)
    if (!response.ok) throw new Error(`Daemon returned ${response.status}`)
    if (Number(new URL(response.url).port) !== network.daemonPort) {
      throw new Error('Daemon status response port does not match the assigned port')
    }
    return assertDaemonStatus(await response.json())
  })
}

/**
 * Daemon 反向隧道就绪才算环境就绪。
 *
 * daemon 先监听、后注册隧道：`computer/status` 在隧道建立前就会回 200，但 `online=false`，
 * 此时 verifier 读 `runtimeInfo` 会拿到 503 `ComputerOffline`。`online` 是 Server 经隧道
 * verify 判定的现成事实（`server/src/transient-routes.ts` 的 computerStatus），等它比让
 * 调用方猜「503 是不是暂时的」准确：真实离线仍会在 deadline 报错。
 */
export function waitForComputer(
  network,
  computerId,
  token,
  { now = Date.now, wait = sleep, request = postRpc } = {},
) {
  return waitUntil(
    'Daemon register/online',
    async () => {
      const status = await request(network.daemonServerUrl, 'computer/status', { id: computerId }, token)
      if (status?.ok !== true || status.computerId !== computerId) {
        throw new Error('computer/status response does not match the created Computer')
      }
      if (status.online !== true) throw new Error('Daemon tunnel is not online yet')
      return status
    },
    { now, wait },
  )
}

export function waitForWebapp(network) {
  return waitUntil('Webapp', async () => {
    const response = await fetch(network.webappUrl)
    if (!response.ok || !response.headers.get('content-type')?.startsWith('text/html')) {
      throw new Error(`Webapp returned ${response.status}`)
    }
  })
}

export function humanWebSocketProtocols(token) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new Error('Human Session token is required for WebSocket')
  }
  return ['beecodeai.session', `beecodeai.token.${token}`]
}

export function waitForWebSocketReady(url, origin, { timeoutMs = readinessTimeoutMs, token } = {}) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, humanWebSocketProtocols(token), { origin })
    const timer = setTimeout(() => {
      socket.terminate()
      reject(new Error('WebSocket readiness deadline exceeded'))
    }, timeoutMs)
    const fail = (error) => {
      clearTimeout(timer)
      socket.terminate()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    socket.once('error', fail)
    socket.once('open', () => socket.send(JSON.stringify({ type: 'ping' })))
    socket.on('message', (raw) => {
      let message
      try {
        message = JSON.parse(raw.toString())
      } catch {
        return
      }
      if (message?.type !== 'pong') return
      clearTimeout(timer)
      socket.off('error', fail)
      socket.close()
      resolve()
    })
  })
}
