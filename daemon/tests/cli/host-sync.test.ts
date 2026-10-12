import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runHostOnce } from '../../src/cli/host'
import {
  type HostSyncConnection,
  type HostSyncRequestBody,
  parseHostSyncResponse,
  postHostSync,
  probeInstalledBuildId,
} from '../../src/cli/host-sync'
import { daemonRuntimeStatePath, writeDaemonRuntimeState } from '../../src/daemon-runtime-state'

const FIXTURE = readFixture()

interface FixtureScenario {
  name: string
  description: string
  pre: {
    installedBuildId: string | null
    targetBuildId: string | null
    syncStatus: string | null
    lastError: string | null
    artifacts: string[]
  }
  request: HostSyncRequestBody
  response: Record<string, unknown>
  stored: Record<string, unknown>
}

interface ContractFixture {
  endpoint: string
  auth: { scheme: string; header: string; valueFormat: string }
  request: { required: string[]; optional: string[] }
  response: { none: Record<string, unknown>; install: Record<string, unknown> }
  errors: Record<string, { httpStatus: number; code: string }>
  builds: { installed: string; target: string; missing: string }
  sha256: string
  packageFile: string
  scenarios: FixtureScenario[]
}

function readFixture(): ContractFixture {
  return JSON.parse(
    readFileSync(
      new URL('../../../server/tests/fixtures/host-sync.contract.json', import.meta.url),
      'utf8',
    ),
  ) as ContractFixture
}

const TOKEN = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

function connection(serverUrl: string): HostSyncConnection {
  return { serverUrl, computerId: 1, computerToken: TOKEN }
}

const temporaryDirectories: string[] = []
const listeners: Server[] = []

afterEach(async () => {
  for (const listener of listeners.splice(0)) {
    await new Promise<void>((resolve) => listener.close(() => resolve()))
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

async function startListener(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const listener = createServer(handler)
  listeners.push(listener)
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  const address = listener.address()
  if (!address || typeof address === 'string') throw new Error('listener address')
  return `http://127.0.0.1:${address.port}`
}

function writeStatusResponse(
  response: ServerResponse,
  body: Record<string, unknown>,
  status = 200,
): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function healthyStatus(instanceId: string, buildId?: string): Record<string, unknown> {
  return {
    status: 'ok',
    instanceId,
    ...(buildId ? { buildId } : {}),
    computerControl: { register: { state: 'registered' } },
  }
}

function newDataRoot(): string {
  const base = mkdtempSync(join(tmpdir(), 'beecodeai-host-sync-'))
  temporaryDirectories.push(base)
  const dataRoot = join(base, '.beecodeai-v6-sync-test')
  mkdirSync(dataRoot)
  return dataRoot
}

function writeRuntimeState(dataRoot: string, port: number, instanceId: string): void {
  writeDaemonRuntimeState(daemonRuntimeStatePath(dataRoot), {
    port,
    instanceId,
    pid: 123,
    buildId: FIXTURE.builds.installed,
    startedAt: 1,
  })
}

function writeUserConfig(dataRoot: string, serverUrl: string): void {
  writeFileSync(
    join(dataRoot, 'daemon-config.json'),
    JSON.stringify({ computerId: 1, serverUrl, computerToken: TOKEN }),
  )
}

async function captureBody(
  request: IncomingMessage,
  onBody: (body: unknown) => void,
): Promise<void> {
  const chunks: Buffer[] = []
  request.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
  request.on('end', () => onBody(JSON.parse(Buffer.concat(chunks).toString())))
}

describe('probeInstalledBuildId', () => {
  it('accepts a healthy running daemon (reachable + buildId + register converged)', async () => {
    const dataRoot = newDataRoot()
    const url = await startListener((_request, response) =>
      writeStatusResponse(response, healthyStatus('instance-1', FIXTURE.builds.installed)),
    )
    writeRuntimeState(dataRoot, Number(new URL(url).port), 'instance-1')
    const probe = await probeInstalledBuildId({ dataRoot, fetchImpl: fetch })
    expect(probe.installedBuildId).toBe(FIXTURE.builds.installed)
  })

  it('returns null when daemon.runtime.json is missing', async () => {
    const dataRoot = newDataRoot()
    const probe = await probeInstalledBuildId({ dataRoot, fetchImpl: fetch })
    expect(probe.installedBuildId).toBeNull()
    expect(probe.reason).toContain('daemon.runtime.json')
  })

  it('returns null when the daemon status listener is unreachable', async () => {
    const dataRoot = newDataRoot()
    writeRuntimeState(dataRoot, 1, 'instance-1')
    const probe = await probeInstalledBuildId({ dataRoot, fetchImpl: fetch, timeoutMs: 300 })
    expect(probe.installedBuildId).toBeNull()
    expect(probe.reason).toContain('unreachable')
  })

  it('never falls back to the runtime-state buildId when /status has no buildId', async () => {
    const dataRoot = newDataRoot()
    const url = await startListener((_request, response) =>
      writeStatusResponse(response, healthyStatus('instance-1')),
    )
    // daemon.runtime.json carries a buildId, but the running daemon does not report one.
    writeRuntimeState(dataRoot, Number(new URL(url).port), 'instance-1')
    const probe = await probeInstalledBuildId({ dataRoot, fetchImpl: fetch })
    expect(probe.installedBuildId).toBeNull()
    expect(probe.reason).toContain('no buildId')
  })

  it('returns null when the register state is not converged', async () => {
    const dataRoot = newDataRoot()
    const url = await startListener((_request, response) =>
      writeStatusResponse(response, {
        status: 'ok',
        instanceId: 'instance-1',
        buildId: FIXTURE.builds.installed,
        computerControl: { register: { state: 'retrying' } },
      }),
    )
    writeRuntimeState(dataRoot, Number(new URL(url).port), 'instance-1')
    const probe = await probeInstalledBuildId({ dataRoot, fetchImpl: fetch })
    expect(probe.installedBuildId).toBeNull()
    expect(probe.reason).toContain('register')
  })

  it('returns null when the status instanceId does not match the published runtime state', async () => {
    const dataRoot = newDataRoot()
    const url = await startListener((_request, response) =>
      writeStatusResponse(response, healthyStatus('other-instance', FIXTURE.builds.installed)),
    )
    writeRuntimeState(dataRoot, Number(new URL(url).port), 'instance-1')
    const probe = await probeInstalledBuildId({ dataRoot, fetchImpl: fetch })
    expect(probe.installedBuildId).toBeNull()
    expect(probe.reason).toContain('instanceId')
  })
})

describe('hostSync fixture conformance', () => {
  for (const scenario of FIXTURE.scenarios) {
    it(`reports ${scenario.name} and handles the fixture response`, async () => {
      let capturedBody: unknown
      let capturedAuth: string | undefined
      const serverUrl = await startListener((request, response) => {
        void captureBody(request, (body) => {
          capturedBody = body
          capturedAuth = request.headers.authorization
          writeStatusResponse(response, scenario.response)
        })
      })
      const outcome = await postHostSync({
        connection: connection(serverUrl),
        request: scenario.request,
        fetchImpl: fetch,
        attempts: 1,
      })
      expect(capturedBody).toEqual(scenario.request)
      expect(capturedAuth).toBe(`Computer ${TOKEN}`)
      if (scenario.response.action === 'install') {
        expect(outcome).toEqual({
          kind: 'install',
          plan: {
            buildId: scenario.response.buildId,
            path: scenario.response.path,
            url: new URL(String(scenario.response.path), serverUrl).toString(),
            sha256: scenario.response.sha256,
          },
        })
      } else {
        expect(outcome).toEqual({ kind: 'none' })
      }
    })
  }
})

describe('hostSync response parsing', () => {
  it('rejects an install path outside the Server origin', () => {
    const parsed = parseHostSyncResponse(
      {
        action: 'install',
        buildId: FIXTURE.builds.target,
        path: 'https://evil.example.test/dl/x/y',
        sha256: FIXTURE.sha256,
      },
      'http://127.0.0.1:9630',
    )
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.message).toContain('same-origin')
  })

  it('rejects an unknown action and an invalid sha256', () => {
    expect(parseHostSyncResponse({ action: 'reboot' }, 'http://127.0.0.1:9630').ok).toBe(false)
    expect(
      parseHostSyncResponse(
        {
          action: 'install',
          buildId: FIXTURE.builds.target,
          path: `/dl/${FIXTURE.builds.target}/x`,
          sha256: 'not-a-hash',
        },
        'http://127.0.0.1:9630',
      ).ok,
    ).toBe(false)
  })
})

describe('postHostSync backoff', () => {
  it('does not retry a contract error (InvalidParams) and reports its code', async () => {
    let calls = 0
    const serverUrl = await startListener((_request, response) => {
      calls += 1
      writeStatusResponse(
        response,
        { code: FIXTURE.errors.InvalidParams.code, message: 'bad body' },
        400,
      )
    })
    const outcome = await postHostSync({
      connection: connection(serverUrl),
      request: { installedBuildId: null, status: 'ok' },
      fetchImpl: fetch,
      attempts: 3,
      sleep: async () => undefined,
    })
    expect(calls).toBe(1)
    expect(outcome).toMatchObject({
      kind: 'error',
      code: FIXTURE.errors.InvalidParams.code,
      retriable: false,
      attempts: 1,
    })
  })

  it('retries a 5xx and succeeds on the next attempt', async () => {
    let calls = 0
    const serverUrl = await startListener((_request, response) => {
      calls += 1
      if (calls === 1) {
        writeStatusResponse(response, { code: 'InternalError', message: 'boom' }, 500)
        return
      }
      writeStatusResponse(response, { action: 'none' })
    })
    const outcome = await postHostSync({
      connection: connection(serverUrl),
      request: { installedBuildId: null, status: 'ok' },
      fetchImpl: fetch,
      attempts: 3,
      sleep: async () => undefined,
    })
    expect(calls).toBe(2)
    expect(outcome).toEqual({ kind: 'none' })
  })

  it('stays bounded when every attempt fails', async () => {
    let calls = 0
    const serverUrl = await startListener((_request, response) => {
      calls += 1
      writeStatusResponse(response, { code: 'InternalError', message: 'boom' }, 500)
    })
    const outcome = await postHostSync({
      connection: connection(serverUrl),
      request: { installedBuildId: null, status: 'ok' },
      fetchImpl: fetch,
      attempts: 3,
      sleep: async () => undefined,
    })
    expect(calls).toBe(3)
    expect(outcome).toMatchObject({ kind: 'error', code: 'InternalError', attempts: 3 })
  })
})

describe('runHostOnce', () => {
  it('falls back to the user config, applies the install plan and reports the result', async () => {
    const statusUrl = await startListener((_request, response) =>
      writeStatusResponse(response, healthyStatus('instance-1', FIXTURE.builds.installed)),
    )
    const syncBodies: unknown[] = []
    const serverUrl = await startListener((request, response) => {
      void captureBody(request, (body) => {
        syncBodies.push(body)
        writeStatusResponse(response, {
          action: 'install',
          buildId: FIXTURE.builds.target,
          path: `/dl/${FIXTURE.builds.target}/${FIXTURE.packageFile}`,
          sha256: FIXTURE.sha256,
        })
      })
    })
    const dataRoot = newDataRoot()
    writeUserConfig(dataRoot, serverUrl)
    writeRuntimeState(dataRoot, Number(new URL(statusUrl).port), 'instance-1')

    const report = await runHostOnce(dataRoot, {
      rootTick: async () => undefined,
      upgrade: {
        recover: async () => ({
          present: false,
          healthy: false,
          rolledBack: false,
          health: null,
          error: null,
          steps: [],
        }),
        apply: async (plan) => ({ ok: true, buildId: plan.buildId, steps: ['applied'] }),
      },
    })
    expect(report.ok).toBe(true)
    expect(report.configSource).toBe('user')
    expect(report.installedBuildId).toBe(FIXTURE.builds.installed)
    expect(report.action).toBe('install')
    expect(report.target).toEqual({
      buildId: FIXTURE.builds.target,
      path: `/dl/${FIXTURE.builds.target}/${FIXTURE.packageFile}`,
      url: new URL(`/dl/${FIXTURE.builds.target}/${FIXTURE.packageFile}`, serverUrl).toString(),
      sha256: FIXTURE.sha256,
    })
    expect(report.upgrade).toEqual({ ok: true, buildId: FIXTURE.builds.target, steps: ['applied'] })
    expect(syncBodies).toEqual([
      { installedBuildId: FIXTURE.builds.installed, status: 'ok' },
      { installedBuildId: FIXTURE.builds.target, status: 'ok' },
    ])
  })

  it('returns a bounded failure report when no connection config exists', async () => {
    const dataRoot = newDataRoot()
    const report = await runHostOnce(dataRoot, { rootTick: async () => undefined })
    expect(report.ok).toBe(false)
    expect(report.error?.code).toBe('HostConfigUnavailable')
    expect(report.log.join('\n')).toContain('host run failed')
  })

  it('reports installedBuildId null (not the binary version) when the daemon is unhealthy', async () => {
    const statusUrl = await startListener((_request, response) =>
      writeStatusResponse(response, { status: 'ok', instanceId: 'instance-1' }),
    )
    let hostSyncBody: unknown
    const serverUrl = await startListener((request, response) => {
      void captureBody(request, (body) => {
        hostSyncBody = body
        writeStatusResponse(response, { action: 'none' })
      })
    })
    const dataRoot = newDataRoot()
    writeUserConfig(dataRoot, serverUrl)
    writeRuntimeState(dataRoot, Number(new URL(statusUrl).port), 'instance-1')

    const report = await runHostOnce(dataRoot, { rootTick: async () => undefined })
    expect(report.ok).toBe(true)
    expect(report.action).toBe('none')
    expect(report.installedBuildId).toBeNull()
    expect(hostSyncBody).toEqual({ installedBuildId: null, status: 'ok' })
    // Normal no-op run: one combined summary line, no standalone config/buildId lines.
    expect(report.log.filter((line) => line.startsWith('hostSync action=none'))).toEqual([
      'hostSync action=none installedBuildId=none (daemon status has no buildId)',
    ])
    expect(report.log.some((line) => line.startsWith('connection config: '))).toBe(false)
    expect(report.log.some((line) => line.startsWith('installed buildId: '))).toBe(false)
    expect(report.log).not.toContain('user config: user config valid')
  })

  it('invokes root-tick and logs its failure without changing the host outcome', async () => {
    const dataRoot = newDataRoot()
    let invoked = 0
    const report = await runHostOnce(dataRoot, {
      rootTick: async () => {
        invoked += 1
        throw new Error('SIGKILL')
      },
    })
    expect(invoked).toBe(1)
    expect(report.error?.code).toBe('HostConfigUnavailable')
    expect(report.log.some((line) => line.startsWith('root-tick failed:'))).toBe(true)
  })
})
