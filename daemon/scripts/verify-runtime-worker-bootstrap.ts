import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'

let resolveBootstrap!: (port: number) => void
const bootstrap = new Promise<number>((resolve) => {
  resolveBootstrap = resolve
})
const holdBootstrapResponse = new Promise<never>(() => {
  // Deliberately withhold config to verify no Runtime workload starts early.
})
const callbackServer = createServer(async (request, response) => {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    sessionId: string
    pid: number
    port: number
  }
  if (request.url === '/api/daemon/runtimeWorker/attach') {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('null')
    return
  }
  if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
    resolveBootstrap(body.port)
    await holdBootstrapResponse
  }
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end('null')
})
await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))

const callbackPort = (callbackServer.address() as AddressInfo).port
const cliEntry = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url))
const worker = spawn(
  process.execPath,
  [
    cliEntry,
    '__internal',
    'worker',
    '--session-id',
    String(process.pid),
    '--worker-instance-id',
    `bootstrap-verify-${process.pid}`,
    '--daemon-url',
    `http://127.0.0.1:${callbackPort}`,
  ],
  { stdio: ['ignore', 'inherit', 'inherit'], detached: false },
)

try {
  const port = await Promise.race([
    bootstrap,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error('worker ready timeout')), 5_000),
    ),
  ])
  assert(worker.pid, 'worker did not expose a PID')
  const children = (await readFile(`/proc/${worker.pid}/task/${worker.pid}/children`, 'utf8'))
    .trim()
    .split(/\s+/)
    .filter(Boolean)
  assert.deepEqual(children, [], 'bootstrap spawned a Pi/CLI child before startup')

  const response = await fetch(`http://127.0.0.1:${port}/api/worker/input`, { method: 'POST' })
  assert.equal(response.status, 409, 'bootstrap accepted input before startup')

  worker.kill('SIGKILL')
  await once(worker, 'exit')
  await assert.rejects(readFile(`/proc/${worker.pid}/stat`, 'utf8'), { code: 'ENOENT' })
  await assert.rejects(fetch(`http://127.0.0.1:${port}/api/worker/input`, { method: 'POST' }))
  console.log(
    JSON.stringify({
      ok: true,
      workerPid: worker.pid,
      workerPort: port,
      preStartChildren: children,
    }),
  )
} finally {
  if (worker.exitCode === null && worker.signalCode === null) {
    worker.kill('SIGKILL')
    await once(worker, 'exit')
  }
  await new Promise<void>((resolve, reject) =>
    callbackServer.close((error) => (error ? reject(error) : resolve())),
  )
}
