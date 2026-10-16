import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { waitForRequestFact } from './request-facts.mjs'

/**
 * CLI 端点路由校验。
 *
 * 旧实现（随旧 acceptance 一起删除）用专用 fd + 固定 1s 轮询观察请求事实，
 * 存在竞态被判 flaky。这里：
 * - 正确端点是否命中，从产品已有的访问日志读取（见 request-facts.mjs），等待式、无固定窗口；
 * - 错误端点是否被碰，用本地 tripwire（临时假端点）直接观测。
 *
 * 当前 CLI 路由契约以代码为准：
 *   task list       -> Server  /api/task/list                 （纯 server 业务 RPC）
 *   runtime list    -> Daemon  /api/daemon/runtime/runtimeInfo
 *   daemon resource -> Daemon  /api/daemon/runtime/resource
 *
 * 为什么不用 comment create 做 server 探针：当前 comment create 会先调 daemon
 * daemon/session/readUnread，且可能被「未读回复」屏障拦下而不发布（见
 * daemon/src/cli/commands/comment.ts），不是纯 server 端点，无法用 tripwire 判定。
 */
export const CLI_ROUTING_CASES = Object.freeze([
  {
    name: 'task',
    command: () => ['task', 'list'],
    target: 'server',
    method: 'POST',
    path: '/api/task/list',
    wrongUrlField: 'daemonUrl',
  },
  {
    name: 'runtime',
    command: () => ['runtime', 'list'],
    target: 'daemon',
    method: 'POST',
    path: '/api/daemon/runtime/runtimeInfo',
    wrongUrlField: 'serverUrl',
  },
  {
    name: 'resource',
    command: () => ['daemon', 'resource'],
    target: 'daemon',
    method: 'POST',
    path: '/api/daemon/runtime/resource',
    wrongUrlField: 'serverUrl',
  },
])

/** 只编码 session-context 契约允许的 6 个字段，多余字段会让 CLI 拒绝启动。 */
export function encodeCliSessionContext(context) {
  return Buffer.from(
    JSON.stringify({
      serverUrl: context.serverUrl,
      daemonUrl: context.daemonUrl,
      sessionId: context.sessionId,
      agentId: context.agentId,
      taskId: context.taskId,
      computerToken: context.computerToken,
    }),
    'utf8',
  ).toString('base64url')
}

/** 运行编译产物 CLI，返回解析后的 JSON 输出；非 0 退出或非 JSON 输出即失败。 */
export function createCliRunner({
  cliEntry,
  cwd,
  command = process.execPath,
  baseEnv = process.env,
  maxOutputBytes = 1024 * 1024,
}) {
  return async (args, context) => {
    return await new Promise((resolve, reject) => {
      const child = spawn(command, [cliEntry, '--json', ...args], {
        cwd,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          PATH: baseEnv.PATH,
          HOME: baseEnv.HOME,
          BEECODEAI_SESSION_CONTEXT: encodeCliSessionContext(context),
        },
      })
      let stdout = ''
      let stderr = ''
      let bytes = 0
      let settled = false
      const fail = (error) => {
        if (!settled) {
          settled = true
          reject(error)
        }
      }
      child.stdout.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes <= maxOutputBytes) stdout += chunk.toString()
        else child.kill('SIGKILL')
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString()
      })
      child.once('error', (error) => fail(new Error(`CLI failed to start: ${error.message}`)))
      child.once('exit', (code) => {
        if (settled) return
        if (code !== 0 || bytes > maxOutputBytes) {
          fail(new Error(`CLI exited with ${code ?? 'signal'}: ${stderr.slice(0, 400)}`))
          return
        }
        try {
          settled = true
          resolve(JSON.parse(stdout))
        } catch {
          fail(new Error('CLI returned invalid JSON'))
        }
      })
    })
  }
}

/** 记录连接数与请求数的本地假端点；CLI 打到它就是发错端点。 */
export async function startCliRoutingTripwire({ createServerImpl = createServer } = {}) {
  let connections = 0
  let requests = 0
  const sockets = new Set()
  const server = createServerImpl((socket) => {
    connections += 1
    sockets.add(socket)
    socket.once('data', () => {
      requests += 1
      socket.destroy()
    })
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('CLI routing tripwire failed to bind')
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    get connections() {
      return connections
    },
    get requests() {
      return requests
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    },
  }
}

/**
 * 逐个用例校验收到的请求事实：
 * - 正确端点：访问日志里新增恰好 1 条匹配事实（等待式，无固定窗口）；
 * - 错误端点：tripwire 0 连接 / 0 请求。
 */
export async function verifyCliEndpointRouting({
  context,
  runCli,
  readFacts,
  startTripwire = startCliRoutingTripwire,
  waitForFact = waitForRequestFact,
  factTimeoutMs = 120_000,
}) {
  const evidence = []
  for (const item of CLI_ROUTING_CASES) {
    const baseline = new Set((await readFacts()).map((fact) => fact.requestId))
    const tripwire = await startTripwire()
    try {
      const routedContext = { ...context, [item.wrongUrlField]: tripwire.url }
      let cliError
      try {
        await runCli(item.command(context), routedContext)
      } catch (error) {
        cliError = error
      }
      if (tripwire.connections !== 0 || tripwire.requests !== 0) {
        throw new Error(`CLI ${item.name} reached the wrong endpoint (${item.wrongUrlField})`)
      }
      if (cliError) {
        throw new Error(`CLI ${item.name} failed: ${cliError.message}`)
      }
      const matched = await waitForFact(
        readFacts,
        (fact) =>
          fact.endpointRole === item.target &&
          fact.method === item.method &&
          fact.path === item.path &&
          !baseline.has(fact.requestId),
        { timeoutMs: factTimeoutMs, label: `CLI ${item.name} request fact` },
      )
      if (matched.length !== 1) {
        throw new Error(`CLI ${item.name} request fact count is invalid: ${matched.length}`)
      }
      evidence.push({
        category: item.name,
        expectedTarget: item.target,
        canonicalPath: item.path,
        wrongEndpointConnections: 0,
        wrongEndpointRequests: 0,
        requestCount: 1,
      })
    } finally {
      await tripwire.close()
    }
  }
  return evidence
}
