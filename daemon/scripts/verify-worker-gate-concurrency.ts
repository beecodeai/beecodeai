import { strict as assert } from 'node:assert'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ResourceGuard } from '../src/resources/resource-guard'
import { safeSessionId } from '../src/resources/utils'
import { RuntimeWorkerSupervisor } from '../src/runtime/worker/runtime-worker-supervisor'
import type { WorkerStartupResult } from '../src/runtime/worker/worker-protocol'

const cgroupRoot = process.env.RUNTIME_WORKER_VERIFY_CGROUP_ROOT
assert(cgroupRoot, 'RUNTIME_WORKER_VERIFY_CGROUP_ROOT is required')
const concurrency = Number(process.env.RUNTIME_WORKER_VERIFY_CONCURRENCY ?? 24)
assert(Number.isSafeInteger(concurrency) && concurrency > 0)

const tempRoot = mkdtempSync(join(tmpdir(), 'worker-gate-concurrency-'))
const gateEntry = fileURLToPath(
  new URL('../src/runtime/worker/worker-gate-entry.ts', import.meta.url),
)
const workload = fileURLToPath(
  new URL('./fixtures/worker-gate-stress-workload.mjs', import.meta.url),
)
const supervisors = new Map<number, RuntimeWorkerSupervisor>()
const guard = new ResourceGuard(cgroupRoot)

const callbackServer = createServer(async (request, response) => {
  try {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      sessionId: number
      pid: number
      port?: number
      status?: string
    }
    const supervisor = supervisors.get(body.sessionId)
    if (!supervisor) throw new Error(`unknown stress session ${body.sessionId}`)
    if (request.url === '/api/daemon/runtimeWorker/attach') {
      await supervisor.attach(body.pid)
      sendJson(response, null)
      return
    }
    if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
      sendJson(response, await supervisor.bootstrap(body.port!))
      return
    }
    if (request.url === '/api/daemon/runtimeWorker/startupResult') {
      supervisor.reportStartupResult(body as unknown as WorkerStartupResult)
      sendJson(response, null)
      return
    }
    response.writeHead(404)
    response.end('not found')
  } catch (error) {
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }))
  }
})
await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', resolve))
const daemonUrl = `http://127.0.0.1:${(callbackServer.address() as AddressInfo).port}`

const sentinel = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
assert(sentinel.pid)

try {
  const records = await Promise.all(
    Array.from({ length: concurrency }, async (_, index) => {
      const sessionId = process.pid * 1000 + index
      const workerInstanceId = `stress-${sessionId}`
      const outputPath = join(tempRoot, `${index}.json`)
      const scope = await guard.createScope(sessionId)
      const supervisor = new RuntimeWorkerSupervisor({
        scope,
        startConfig: {
          runtimeType: 'pi',
          sessionId,
          workerInstanceId,
          taskId: 1_000_001,
          agentId: 1,
          serverUrl: 'http://127.0.0.1:1',
          daemonUrl,
          computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          cliBinDir: tempRoot,
          wrappersDir: join(tempRoot, 'wrappers'),
          workdir: tempRoot,
          messageStorePath: join(tempRoot, `${index}.sqlite`),
        },
        bootstrapTimeoutMs: 10_000,
        startupTimeoutMs: 10_000,
        closeGraceMs: 10,
        signalGraceMs: 100,
        onScopeCleanup: (id) => {
          supervisors.delete(id)
          guard.unregisterScope(id)
        },
        spawn: () =>
          spawn(process.execPath, [
            ...process.execArgv,
            gateEntry,
            '--session-id',
            String(sessionId),
            '--worker-instance-id',
            workerInstanceId,
            '--daemon-url',
            daemonUrl,
            '--',
            process.execPath,
            workload,
            '--session-id',
            String(sessionId),
            '--daemon-url',
            daemonUrl,
            '--output',
            outputPath,
            '--port',
            String(20_000 + index),
          ]),
      })
      supervisors.set(sessionId, supervisor)
      const started = await supervisor.start()
      assert.equal(started.result.status, 'started')
      const record = JSON.parse(readFileSync(outputPath, 'utf8')) as {
        rootPid: number
        childPid: number
        grandchildPid: number
        cgroups: string[]
      }
      const expected = `0::${join(cgroupRoot, 'sessions', safeSessionId(sessionId)).slice('/sys/fs/cgroup'.length)}`
      assert(
        record.cgroups.every((value) => value === expected),
        JSON.stringify(record),
      )
      return { sessionId, supervisor, record }
    }),
  )

  await Promise.all(records.map(({ supervisor }) => supervisor.shutdown(async () => undefined)))
  for (const { sessionId, record } of records) {
    for (const pid of [record.rootPid, record.childPid, record.grandchildPid]) {
      await waitFor(() => !existsSync(`/proc/${pid}`), `PID ${pid} to be reaped`)
    }
    assert(!existsSync(join(cgroupRoot, 'sessions', safeSessionId(sessionId))))
  }
  assert(existsSync(`/proc/${sentinel.pid}`), 'unrelated sentinel process was killed')
  console.log(JSON.stringify({ ok: true, concurrency, checkedProcesses: concurrency * 3 }))
} finally {
  callbackServer.close()
  sentinel.kill('SIGTERM')
  if (sentinel.exitCode === null && sentinel.signalCode === null) await once(sentinel, 'exit')
  rmSync(tempRoot, { recursive: true, force: true })
}

function sendJson(response: import('node:http').ServerResponse, body: unknown): void {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 5_000
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
