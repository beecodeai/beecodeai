import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  assertInstallPreflight,
  parseComputerConfig,
  writeComputerConfigAtomic,
} from './config-contract.mjs'

function parseOptions(args) {
  if (args.length % 2 !== 0) throw new Error('install helper options must be key/value pairs')
  const options = new Map()
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]
    const value = args[index + 1]
    if (!key?.startsWith('--') || value === undefined)
      throw new Error('invalid install helper option')
    if (options.has(key)) throw new Error(`duplicate option: ${key}`)
    options.set(key, value)
  }
  return options
}

function required(options, name) {
  const value = options.get(name)
  if (value === undefined) throw new Error(`missing option: ${name}`)
  return value
}

function integerOption(options, name) {
  const raw = required(options, name)
  const value = Number(raw)
  if (!Number.isInteger(value) || value < 0)
    throw new Error(`${name} must be a non-negative integer`)
  return value
}

function configCommandInput(args) {
  const options = parseOptions(args)
  if (options.size !== 5) throw new Error('unexpected install helper option')
  const path = required(options, '--path')
  const expected = parseComputerConfig({
    computerId: Number(required(options, '--computer-id')),
    serverUrl: required(options, '--server-url'),
  })
  return {
    path,
    expected,
    uid: integerOption(options, '--uid'),
    gid: integerOption(options, '--gid'),
  }
}

async function requestJson(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(2000) })
  if (
    !response.ok ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
  ) {
    throw new Error(`HTTP ${response.status}`)
  }
  return response.json()
}

export async function waitForDaemonReady({ baseUrl, computerId, timeoutMs, intervalMs = 500 }) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'not started'
  while (Date.now() < deadline) {
    try {
      const status = await requestJson(`${baseUrl}/api/daemon/status`)
      const health = await requestJson(`${baseUrl}/api/daemon/computer/health`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ computerId }),
      })
      if (health?.ok !== true || health?.computerId !== computerId) {
        throw new Error('health identity mismatch')
      }
      if (status?.computerControl?.register?.state === 'registered') return
      lastError = `register state: ${String(status?.computerControl?.register?.state)}`
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`readiness timeout: ${lastError}`)
}

export async function runInstallHelper(argv) {
  const [command, ...args] = argv
  if (command === 'preflight' || command === 'write') {
    const input = configCommandInput(args)
    const snapshot = await assertInstallPreflight(input)
    if (command === 'write') {
      await writeComputerConfigAtomic(input.path, input.expected, {
        uid: input.uid,
        gid: input.gid,
        dataRoot: dirname(input.path),
        expectedSnapshot: snapshot,
      })
    }
    return
  }
  if (command === 'ready') {
    const options = parseOptions(args)
    if (options.size !== 3) throw new Error('unexpected readiness option')
    await waitForDaemonReady({
      baseUrl: required(options, '--base-url'),
      computerId: Number(required(options, '--computer-id')),
      timeoutMs: integerOption(options, '--timeout-ms'),
    })
    return
  }
  throw new Error(`unknown install helper command: ${String(command)}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runInstallHelper(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
