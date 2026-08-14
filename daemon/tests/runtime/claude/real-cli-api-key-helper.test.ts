import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Options, SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { expect, it, vi } from 'vitest'
import { buildAgentSdkOptions } from '../../../src/runtime/claude/options'
import { findClaudeCodePath } from '../../../src/runtime/claude/path'

const PROVIDER_SECRET = 'fixed-provider-helper-canary'
const STALE_SECRET = 'fixed-stale-helper-canary'
const OPENAI_SECRET = 'fixed-openai-helper-canary'
const PROVIDER_MODEL = 'fixed-provider-model-canary'
const STALE_MODEL = 'fixed-stale-model-canary'
const CANARIES = [PROVIDER_SECRET, STALE_SECRET, OPENAI_SECRET]

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('localhost canary did not bind')
  return address.port
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  )
}

async function waitForExit(process: SpawnedProcess): Promise<void> {
  if (process.exitCode !== null) return
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      process.kill('SIGKILL')
      reject(new Error('Claude localhost canary child did not exit'))
    }, 5_000)
    process.once('exit', () => {
      clearTimeout(timeout)
      resolve()
    })
    process.once('error', (error) => {
      clearTimeout(timeout)
      reject(error)
    })
  })
}

it('keeps real SDK and system Claude CLI auth off argv while provider settings override stale sources', async () => {
  const claudePath = await findClaudeCodePath()
  if (!claudePath) {
    throw new Error('system Claude CLI is required; install `claude` on PATH before running tests')
  }

  let providerHits = 0
  let staleHits = 0
  let providerAuth = false
  let providerModel = false
  let holdProviderResponse = false
  const provider = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk.toString()
    if (request.url === '/api/hello') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{}')
      return
    }
    providerHits++
    const authorization = String(request.headers.authorization ?? '')
    const apiKey = String(request.headers['x-api-key'] ?? '')
    providerAuth = authorization === `Bearer ${PROVIDER_SECRET}` || apiKey === PROVIDER_SECRET
    providerModel = body.includes(PROVIDER_MODEL) && !body.includes(STALE_MODEL)
    if (holdProviderResponse) return
    response.writeHead(401, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'error', error: { type: 'authentication_error' } }))
  })
  const stale = createServer((_request, response) => {
    staleHits++
    response.writeHead(500, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ type: 'error', error: { type: 'unexpected_endpoint' } }))
  })
  const root = await mkdtemp(join(tmpdir(), 'beecodeai-claude-real-canary-'))
  await Promise.all([
    mkdir(join(root, '.claude'), { mode: 0o700 }),
    mkdir(join(root, 'project', '.claude'), { recursive: true, mode: 0o700 }),
  ])
  const providerPort = await listen(provider)
  const stalePort = await listen(stale)
  const staleSettings = JSON.stringify({
    env: {
      ANTHROPIC_AUTH_TOKEN: STALE_SECRET,
      ANTHROPIC_API_KEY: STALE_SECRET,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${stalePort}`,
      ANTHROPIC_MODEL: STALE_MODEL,
    },
  })
  await Promise.all([
    writeFile(join(root, '.claude', 'settings.json'), staleSettings, { mode: 0o600 }),
    writeFile(join(root, 'project', '.claude', 'settings.json'), staleSettings, { mode: 0o600 }),
    writeFile(join(root, 'project', '.claude', 'settings.local.json'), staleSettings, {
      mode: 0o600,
    }),
  ])

  const stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const stdoutSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  let finalArgsClean = true
  let childStdoutClean = true
  let sdkOutputClean = true
  const spawned: SpawnedProcess[] = []
  let openAiRejected = false
  let openAiAnthropicHits = -1
  const buildProviderOptions = (sessionId: string) =>
    buildAgentSdkOptions(
      join(root, 'project'),
      false,
      undefined,
      {
        env: {
          ANTHROPIC_AUTH_TOKEN: PROVIDER_SECRET,
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${providerPort}`,
          ANTHROPIC_MODEL: PROVIDER_MODEL,
        },
      },
      sessionId,
      undefined,
      undefined,
      undefined,
      { PATH: process.env.PATH ?? '/usr/bin', HOME: root },
    )
  const instrumentSpawn = (options: Options) => {
    const productionSpawn = options.spawnClaudeCodeProcess
    if (!productionSpawn) throw new Error('Claude production spawn boundary is missing')
    options.spawnClaudeCodeProcess = (spawnOptions: SpawnOptions): SpawnedProcess => {
      const serializedArgs = JSON.stringify(spawnOptions.args)
      finalArgsClean &&= !CANARIES.some((canary) => serializedArgs.includes(canary))
      const process = productionSpawn(spawnOptions)
      spawned.push(process)
      process.stdout.on('data', (data) => {
        const text = data.toString()
        if (CANARIES.some((canary) => text.includes(canary))) childStdoutClean = false
      })
      return process
    }
  }
  const consume = async (options: Options) => {
    try {
      for await (const message of query({ prompt: 'Reply with one word.', options })) {
        const serialized = JSON.stringify(message)
        if (CANARIES.some((canary) => serialized.includes(canary))) sdkOutputClean = false
        if (providerHits > 0 || staleHits > 0) break
      }
    } catch {
      // Failure scenarios are asserted only through bounded lifecycle facts below.
    }
  }
  try {
    const options = await buildProviderOptions('123e4567-e89b-42d3-a456-426614174000')
    expect(options.pathToClaudeCodeExecutable).toBe(claudePath)
    instrumentSpawn(options)
    const controller = new AbortController()
    options.abortController = controller
    const deadline = setTimeout(() => controller.abort(), 15_000)
    await consume(options)
    clearTimeout(deadline)
    controller.abort()
    await Promise.all(spawned.map(waitForExit))

    const startupStart = spawned.length
    const startupOptions = await buildProviderOptions('223e4567-e89b-42d3-a456-426614174000')
    startupOptions.pathToClaudeCodeExecutable = join(root, 'missing-claude-cli.js')
    instrumentSpawn(startupOptions)
    await consume(startupOptions)
    await Promise.all(spawned.slice(startupStart).map(waitForExit))
    const startupFailureCleaned = spawned
      .slice(startupStart)
      .every((process) => process.exitCode !== null)

    const abortStart = spawned.length
    const providerHitsBeforeAbort = providerHits
    holdProviderResponse = true
    const abortOptions = await buildProviderOptions('323e4567-e89b-42d3-a456-426614174000')
    instrumentSpawn(abortOptions)
    const abortController = new AbortController()
    abortOptions.abortController = abortController
    const aborting = consume(abortOptions)
    const abortDeadline = Date.now() + 5_000
    while (providerHits === providerHitsBeforeAbort && Date.now() < abortDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    if (providerHits === providerHitsBeforeAbort)
      throw new Error('Claude abort canary did not reach localhost provider')
    abortController.abort()
    await aborting
    await Promise.all(spawned.slice(abortStart).map(waitForExit))
    holdProviderResponse = false
    const abortCleaned = spawned.slice(abortStart).every((process) => process.exitCode !== null)

    const hitsBeforeOpenAi = providerHits + staleHits
    try {
      await buildAgentSdkOptions(
        join(root, 'project'),
        false,
        undefined,
        {
          env: {
            OPENAI_BASE_URL: `http://127.0.0.1:${providerPort}/v1`,
            OPENAI_API_KEY: OPENAI_SECRET,
            OPENAI_MODEL: 'fixed-openai-model-canary',
          },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        { PATH: process.env.PATH ?? '/usr/bin', HOME: root },
      )
    } catch {
      openAiRejected = true
    }
    let mixedRejected = false
    try {
      await buildAgentSdkOptions(
        join(root, 'project'),
        false,
        undefined,
        {
          env: {
            ANTHROPIC_AUTH_TOKEN: PROVIDER_SECRET,
            ANTHROPIC_BASE_URL: `http://127.0.0.1:${providerPort}`,
            ANTHROPIC_MODEL: PROVIDER_MODEL,
            OPENAI_API_KEY: OPENAI_SECRET,
          },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        { PATH: process.env.PATH ?? '/usr/bin', HOME: root },
      )
    } catch {
      mixedRejected = true
    }
    openAiAnthropicHits = providerHits + staleHits - hitsBeforeOpenAi

    const consoleOutputClean = [...stderrSpy.mock.calls, ...stdoutSpy.mock.calls].every((call) =>
      CANARIES.every((canary) => !call.map(String).join(' ').includes(canary)),
    )
    const report = JSON.stringify({
      providerHits,
      staleHits,
      providerAuth,
      providerModel,
      startupFailureCleaned,
      abortCleaned,
      finalArgsClean,
      childStdoutClean,
      sdkOutputClean,
      consoleOutputClean,
      openAiRejected,
      mixedRejected,
      openAiAnthropicHits,
    })
    const reportClean = CANARIES.every((canary) => !report.includes(canary))

    expect(providerHits > 0).toBe(true)
    expect(staleHits).toBe(0)
    expect(providerAuth).toBe(true)
    expect(providerModel).toBe(true)
    expect(startupFailureCleaned).toBe(true)
    expect(abortCleaned).toBe(true)
    expect(finalArgsClean).toBe(true)
    expect(childStdoutClean).toBe(true)
    expect(sdkOutputClean).toBe(true)
    expect(consoleOutputClean).toBe(true)
    expect(openAiRejected).toBe(true)
    expect(mixedRejected).toBe(true)
    expect(openAiAnthropicHits).toBe(0)
    expect(reportClean).toBe(true)
  } finally {
    stderrSpy.mockRestore()
    stdoutSpy.mockRestore()
    await Promise.all([close(provider), close(stale)])
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)
