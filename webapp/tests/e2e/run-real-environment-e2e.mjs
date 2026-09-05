import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { basename, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildDatabaseName } from '../../../deploy/acceptance/environment/database.mjs'

const COMPUTER_MARKER = 'ST5_COMPUTER_CREATED '
const NETWORK_MARKER = 'LOCAL_ACCEPTANCE_NETWORK '
const READY_MARKER = 'LOCAL_ACCEPTANCE_READY '
const HUMAN_BOOTSTRAP_CODE = 'st5code1'
const HUMAN_EMAIL = 'st5-admin@example.test'
const HUMAN_PASSWORD = 'st5-password'
const NETWORK_FIELDS = [
  'daemonPort',
  'daemonUrl',
  'dataRoot',
  'serverPort',
  'serverUrl',
  'webappPort',
  'webappUrl',
]

export function parseNetworkMarker(line, prefix) {
  if (!line.startsWith(prefix)) return null
  let value
  try {
    value = JSON.parse(line.slice(prefix.length))
  } catch {
    throw new Error(`${prefix.trim()} marker contains invalid JSON`)
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`${prefix.trim()} marker must contain an object`)
  if (Object.keys(value).sort().join(',') !== NETWORK_FIELDS.join(','))
    throw new Error(`${prefix.trim()} marker contains unexpected fields`)
  for (const key of ['serverUrl', 'daemonUrl', 'webappUrl', 'dataRoot'])
    if (typeof value[key] !== 'string' || value[key].length === 0)
      throw new Error(`${prefix.trim()} marker contains invalid ${key}`)
  for (const key of ['serverPort', 'daemonPort', 'webappPort'])
    if (!Number.isInteger(value[key]) || value[key] < 1 || value[key] > 65535)
      throw new Error(`${prefix.trim()} marker contains invalid ${key}`)
  for (const [urlKey, portKey] of [
    ['serverUrl', 'serverPort'],
    ['daemonUrl', 'daemonPort'],
    ['webappUrl', 'webappPort'],
  ]) {
    let url
    try {
      url = new URL(value[urlKey])
    } catch {
      throw new Error(`${prefix.trim()} marker contains invalid ${urlKey}`)
    }
    if (url.protocol !== 'http:')
      throw new Error(`${prefix.trim()} marker contains invalid ${urlKey}`)
    const authority = value[urlKey].slice('http://'.length).split(/[/?#]/, 1)[0]
    const portMatch = authority.match(/:(\d+)$/)
    if (!portMatch || Number(portMatch[1]) !== value[portKey])
      throw new Error(`${prefix.trim()} marker ${urlKey} port does not match ${portKey}`)
  }
  return value
}

function assertSameNetwork(expected, actual) {
  if (JSON.stringify(expected) !== JSON.stringify(actual))
    throw new Error('LOCAL_ACCEPTANCE markers do not describe the same network')
}
const childStopTimeoutMs = 5_000
const webappRoot = fileURLToPath(new URL('../../', import.meta.url))
const resultsRoot = join(webappRoot, 'test-results', 'real-environment')
const reportRoot = join(webappRoot, 'playwright-report', 'real-environment')

export function parseRunnerArguments(argv) {
  let acceptanceEnvFile
  let businessSpec
  let keepData = false
  for (const argument of argv) {
    if (argument === '--keep-data') {
      keepData = true
      continue
    }
    if (argument.startsWith('--acceptance-env-file=')) {
      if (acceptanceEnvFile !== undefined) {
        throw new Error('--acceptance-env-file must be provided exactly once')
      }
      acceptanceEnvFile = argument.slice('--acceptance-env-file='.length)
      continue
    }
    if (argument.startsWith('--business-spec=')) {
      businessSpec = argument.slice('--business-spec='.length)
      continue
    }
    throw new Error(`Unknown argument: ${argument}`)
  }
  if (!acceptanceEnvFile) throw new Error('--acceptance-env-file is required')
  if (!isAbsolute(acceptanceEnvFile)) throw new Error('--acceptance-env-file must be absolute')
  return { acceptanceEnvFile, businessSpec, keepData }
}

export function parseComputerCreatedMarker(line) {
  if (!line.startsWith(COMPUTER_MARKER)) return null
  let value
  try {
    value = JSON.parse(line.slice(COMPUTER_MARKER.length))
  } catch {
    throw new Error('ST5 Computer marker contains invalid JSON')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('ST5 Computer marker must contain an object')
  }
  if (Object.keys(value).sort().join(',') !== 'computerId') {
    throw new Error('ST5 Computer marker contains unexpected fields')
  }
  if (!Number.isSafeInteger(value.computerId) || value.computerId <= 0) {
    throw new Error('ST5 Computer marker contains an invalid computerId')
  }
  return { computerId: value.computerId }
}

function deferred() {
  let resolve
  const promise = new Promise((res) => {
    resolve = res
  })
  return { promise, resolve }
}

export function observeLines(stream, { write, onLine, onError }) {
  let buffered = ''
  const report = (error) => onError(error instanceof Error ? error : new Error(String(error)))
  const deliver = (line) => {
    try {
      onLine(line)
    } catch (error) {
      report(error)
    }
  }
  stream.setEncoding('utf8')
  stream.on('data', (chunk) => {
    write(chunk)
    buffered += chunk
    while (true) {
      const newline = buffered.indexOf('\n')
      if (newline < 0) break
      const line = buffered.slice(0, newline).replace(/\r$/, '')
      buffered = buffered.slice(newline + 1)
      deliver(line)
    }
  })
  stream.on('end', () => {
    if (buffered) deliver(buffered.replace(/\r$/, ''))
  })
  stream.on('error', report)
}

function childExit(child, name) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({
      name,
      code: child.exitCode,
      signal: child.signalCode,
    })
  }
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => resolve({ name, code, signal }))
  })
}

export async function stopOwnedChild(child, name, timeoutMs = childStopTimeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  let timer
  await Promise.race([
    childExit(child, name),
    new Promise((resolve) => {
      timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        void childExit(child, name).then(resolve)
      }, timeoutMs)
    }),
  ])
  if (timer) clearTimeout(timer)
}

async function assertPortReleased(port) {
  await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () =>
      server.close((error) => (error ? reject(error) : resolve())),
    )
  })
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

function runPrefix() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '')
  return `st5-${stamp}-${crypto.randomUUID().slice(0, 8)}`
}

export function databaseNameFromDataRoot(dataRoot) {
  return buildDatabaseName(basename(dataRoot))
}

function exitFailure(exitPromise, name) {
  return exitPromise.then((result) => {
    throw new Error(`${name} exited (${result.code === null ? result.signal : result.code})`)
  })
}

function installSignalHandlers() {
  const caught = deferred()
  let signal = null
  const handlers = new Map()
  for (const name of ['SIGINT', 'SIGTERM']) {
    const handler = () => {
      if (signal === null) {
        signal = name
        caught.resolve(new Error(`E2E runner received ${name}`))
      }
    }
    handlers.set(name, handler)
    process.on(name, handler)
  }
  return {
    promise: caught.promise.then((error) => {
      throw error
    }),
    signal: () => signal,
    dispose: () => {
      for (const [name, handler] of handlers) process.off(name, handler)
    },
  }
}

export async function runRealEnvironmentE2E(argv = process.argv.slice(2), options = {}) {
  const { acceptanceEnvFile, businessSpec, keepData } = parseRunnerArguments(argv)
  const runResultsRoot = options.resultsRoot ?? resultsRoot
  const runReportRoot = options.reportRoot ?? reportRoot
  let ports = null
  await Promise.all([
    rm(runResultsRoot, { recursive: true, force: true }),
    rm(runReportRoot, { recursive: true, force: true }),
  ])
  await Promise.all([
    mkdir(runResultsRoot, { recursive: true }),
    mkdir(runReportRoot, { recursive: true }),
  ])
  const logOptions = { flags: 'wx', mode: 0o600 }
  const environmentLog = createWriteStream(join(runResultsRoot, 'environment.log'), logOptions)
  const playwrightLog = createWriteStream(join(runResultsRoot, 'playwright.log'), logOptions)
  const controlLog = createWriteStream(join(runResultsRoot, 'control.log'), logOptions)
  const networkReady = deferred()
  const fullReady = deferred()
  const streamFailure = deferred()
  const markerFailure = deferred()
  const signals = installSignalHandlers()
  let dataRoot = null
  let networkMarker = null
  let readyMarker = null
  let markerId = null
  let environment
  let playwright
  let primaryError = null

  try {
    const environmentCommand = options.environmentCommand ?? {
      command: process.execPath,
      args: [
        join(webappRoot, 'tests', 'e2e', 'system', 'local-environment.mjs'),
        '--defer-computer',
        ...(keepData ? ['--keep-data'] : []),
      ],
      cwd: webappRoot,
      env: {
        ...process.env,
        BEECODEAI_SERVER_BOOTSTRAP_CODE: HUMAN_BOOTSTRAP_CODE,
        BEECODEAI_ACCEPTANCE_HUMAN_EMAIL: HUMAN_EMAIL,
        BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD: HUMAN_PASSWORD,
      },
    }
    environment = spawn(environmentCommand.command, environmentCommand.args, {
      cwd: environmentCommand.cwd,
      env: environmentCommand.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })
    const environmentExit = childExit(environment, 'local acceptance')
    const environmentLine = (line) => {
      const network = parseNetworkMarker(line, NETWORK_MARKER)
      if (network) {
        if (networkMarker)
          throw new Error('LOCAL_ACCEPTANCE_NETWORK marker was emitted more than once')
        if (dataRoot && dataRoot !== network.dataRoot)
          throw new Error('Data root does not match acceptance marker')
        networkMarker = network
        dataRoot = network.dataRoot
        ports = [network.serverPort, network.daemonPort, network.webappPort]
        networkReady.resolve(network)
      }
      const ready = parseNetworkMarker(line, READY_MARKER)
      if (ready) {
        if (!networkMarker) throw new Error('LOCAL_ACCEPTANCE_READY appeared before network marker')
        assertSameNetwork(networkMarker, ready)
        if (readyMarker) throw new Error('LOCAL_ACCEPTANCE_READY marker was emitted more than once')
        readyMarker = ready
        fullReady.resolve(ready)
      }
      if (line.startsWith('Data:    ')) {
        const reported = line.slice('Data:    '.length).replace(/ \(.+\)$/, '')
        if (dataRoot && reported !== dataRoot)
          throw new Error('Data root does not match acceptance marker')
        dataRoot = reported
      }
    }
    observeLines(environment.stdout, {
      write: (chunk) => {
        process.stdout.write(chunk)
        environmentLog.write(chunk)
      },
      onLine: environmentLine,
      onError: (error) => streamFailure.resolve(error),
    })
    observeLines(environment.stderr, {
      write: (chunk) => {
        process.stderr.write(chunk)
        environmentLog.write(chunk)
      },
      onLine: () => {},
      onError: (error) => streamFailure.resolve(error),
    })

    await Promise.race([
      networkReady.promise,
      exitFailure(environmentExit, 'Local acceptance before network marker'),
      signals.promise,
      streamFailure.promise.then((error) => {
        throw error
      }),
    ])

    if (!networkMarker) throw new Error('Local acceptance did not emit a network marker')
    const prefix = runPrefix()
    controlLog.write('PHASE1_START\n')
    const playwrightCommandFor = (phase) => {
      if (options.playwrightCommand) return options.playwrightCommand(phase, markerId)
      return {
        command: process.execPath,
        args: [
          join(webappRoot, 'node_modules', '@playwright', 'test', 'cli.js'),
          'test',
          '--config',
          'playwright.real.config.ts',
          phase === 'setup' ? '--grep' : '--grep-invert',
          '@phase1',
          ...(phase === 'business' && businessSpec ? [businessSpec] : []),
        ],
        cwd: webappRoot,
        env: {
          ...process.env,
          PLAYWRIGHT_BASE_URL: networkMarker.webappUrl,
          PLAYWRIGHT_SERVER_URL: networkMarker.serverUrl,
          ST5_DAEMON_PORT: String(networkMarker.daemonPort),
          ST5_RUN_PREFIX: prefix,
          ST5_ACCEPTANCE_ENV_FILE: acceptanceEnvFile,
          ST5_HUMAN_BOOTSTRAP_CODE: HUMAN_BOOTSTRAP_CODE,
          ST5_HUMAN_EMAIL: HUMAN_EMAIL,
          ST5_HUMAN_PASSWORD: HUMAN_PASSWORD,
          ST5_DATABASE_NAME: databaseNameFromDataRoot(networkMarker.dataRoot),
          ST5_PHASE: phase,
          ...(phase === 'business' ? { ST5_COMPUTER_ID: markerId } : {}),
        },
      }
    }
    const runPlaywrightPhase = async (phase) => {
      const command = playwrightCommandFor(phase)
      playwright = spawn(command.command, command.args, {
        cwd: command.cwd,
        env: command.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      })
      observeLines(playwright.stdout, {
        write: (chunk) => {
          process.stdout.write(chunk)
          playwrightLog.write(chunk)
        },
        onLine: (line) => {
          const marker = parseComputerCreatedMarker(line.trim())
          if (!marker) return
          if (phase !== 'setup') throw new Error('ST5 Computer marker was emitted outside phase 1')
          if (markerId !== null) throw new Error('ST5 Computer marker was emitted more than once')
          markerId = marker.computerId
          const frame = JSON.stringify({ computerId: marker.computerId })
          controlLog.write(`PHASE1_MARKER ${frame}\n`)
          controlLog.write(`STDIN_HANDOFF ${frame}\n`)
          environment.stdin.end(`${marker.computerId}\n`)
        },
        onError: (error) => markerFailure.resolve(error),
      })
      observeLines(playwright.stderr, {
        write: (chunk) => {
          process.stderr.write(chunk)
          playwrightLog.write(chunk)
        },
        onLine: () => {},
        onError: (error) => streamFailure.resolve(error),
      })
      const phaseExit = childExit(playwright, `Playwright ${phase}`)
      const result = await Promise.race([
        phaseExit,
        exitFailure(environmentExit, `Local acceptance during Playwright ${phase}`),
        signals.promise,
        streamFailure.promise.then((error) => {
          throw error
        }),
        markerFailure.promise.then((error) => {
          throw error
        }),
      ])
      if (result.code !== 0) {
        throw new Error(
          `Playwright ${phase} failed (${result.code === null ? result.signal : result.code})`,
        )
      }
    }

    await runPlaywrightPhase('setup')
    if (!markerId) throw new Error('Playwright phase 1 did not emit the ST5 Computer marker')
    await Promise.race([
      fullReady.promise,
      exitFailure(environmentExit, 'Local acceptance before full readiness'),
      signals.promise,
      streamFailure.promise.then((error) => {
        throw error
      }),
      markerFailure.promise.then((error) => {
        throw error
      }),
    ])
    const phase2Frame = JSON.stringify({ computerId: markerId })
    controlLog.write(`FULL_READY ${phase2Frame}\n`)
    controlLog.write(`PHASE2_START ${phase2Frame}\n`)
    await runPlaywrightPhase('business')
  } catch (error) {
    primaryError = error instanceof Error ? error : new Error(String(error))
  } finally {
    signals.dispose()
    const cleanupErrors = []
    for (const [child, name] of [
      [playwright, 'Playwright cleanup'],
      [environment, 'local acceptance cleanup'],
    ]) {
      try {
        await stopOwnedChild(child, name)
      } catch (error) {
        cleanupErrors.push(error)
      }
    }
    for (const log of [environmentLog, playwrightLog, controlLog]) log.end()
    await Promise.all(
      [environmentLog, playwrightLog, controlLog].map(
        (log) => new Promise((resolve) => log.once('close', resolve)),
      ),
    )
    for (const port of ports ?? []) {
      try {
        await assertPortReleased(port)
      } catch (error) {
        cleanupErrors.push(new Error(`Port ${port} was not released`, { cause: error }))
      }
    }
    if (!keepData) {
      if (!dataRoot)
        cleanupErrors.push(new Error('Local acceptance did not report its data directory'))
      else if (await pathExists(dataRoot)) {
        cleanupErrors.push(new Error(`Local acceptance data was not removed: ${dataRoot}`))
      }
    }
    if (cleanupErrors.length > 0) {
      primaryError = new AggregateError(
        primaryError ? [primaryError, ...cleanupErrors] : cleanupErrors,
        'Real-environment E2E cleanup failed',
      )
    }
  }

  if (primaryError) {
    if (signals.signal()) primaryError.exitCode = signals.signal() === 'SIGINT' ? 130 : 143
    throw primaryError
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runRealEnvironmentE2E().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1
  })
}
