import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, isAbsolute, join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const COMPUTER_MARKER = 'ST5_COMPUTER_CREATED '
const childStopTimeoutMs = 5_000
const webappRoot = fileURLToPath(new URL('../../', import.meta.url))
const repositoryRoot = dirname(webappRoot)
const resultsRoot = join(webappRoot, 'test-results', 'real-environment')

export function parseRunnerArguments(argv) {
  let acceptanceEnvFile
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
    throw new Error(`Unknown argument: ${argument}`)
  }
  if (!acceptanceEnvFile) throw new Error('--acceptance-env-file is required')
  if (!isAbsolute(acceptanceEnvFile)) throw new Error('--acceptance-env-file must be absolute')
  return { acceptanceEnvFile, keepData }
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
  if (typeof value.computerId !== 'string' || !/^\S{1,256}$/.test(value.computerId)) {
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
    return Promise.resolve({ name, code: child.exitCode, signal: child.signalCode })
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
  const { acceptanceEnvFile, keepData } = parseRunnerArguments(argv)
  const runResultsRoot = options.resultsRoot ?? resultsRoot
  const ports = options.ports ?? [9630, 9690, 9380]
  await rm(runResultsRoot, { recursive: true, force: true })
  await mkdir(runResultsRoot, { recursive: true })
  const environmentLog = createWriteStream(join(runResultsRoot, 'environment.log'), {
    flags: 'wx',
    mode: 0o600,
  })
  const webSetupReady = deferred()
  const fullReady = deferred()
  const streamFailure = deferred()
  const markerFailure = deferred()
  const signals = installSignalHandlers()
  let dataRoot = null
  let markerId = null
  let environment
  let playwright
  let primaryError = null

  try {
    const environmentCommand = options.environmentCommand ?? {
      command: process.execPath,
      args: [
        join(repositoryRoot, 'scripts', 'local-acceptance.mjs'),
        '--defer-computer',
        ...(keepData ? ['--keep-data'] : []),
      ],
      cwd: repositoryRoot,
      env: process.env,
    }
    environment = spawn(environmentCommand.command, environmentCommand.args, {
      cwd: environmentCommand.cwd,
      env: environmentCommand.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    })
    const environmentExit = childExit(environment, 'local acceptance')
    const environmentLine = (line) => {
      if (line === 'Local acceptance web setup is ready') webSetupReady.resolve()
      if (line === 'Local acceptance environment is ready') fullReady.resolve()
      if (line.startsWith('Data:    ')) {
        dataRoot = line.slice('Data:    '.length).replace(/ \(.+\)$/, '')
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
      webSetupReady.promise,
      exitFailure(environmentExit, 'Local acceptance before web setup'),
      signals.promise,
      streamFailure.promise.then((error) => {
        throw error
      }),
    ])

    const playwrightCommand = options.playwrightCommand ?? {
      command: process.execPath,
      args: [
        join(webappRoot, 'node_modules', '@playwright', 'test', 'cli.js'),
        'test',
        '--config',
        'playwright.real.config.ts',
      ],
      cwd: webappRoot,
      env: {
        ...process.env,
        PLAYWRIGHT_BASE_URL: 'http://127.0.0.1:9380',
        PLAYWRIGHT_SERVER_URL: 'http://127.0.0.1:9630',
        ST5_RUN_PREFIX: runPrefix(),
        ST5_ACCEPTANCE_ENV_FILE: acceptanceEnvFile,
      },
    }
    playwright = spawn(playwrightCommand.command, playwrightCommand.args, {
      cwd: playwrightCommand.cwd,
      env: playwrightCommand.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    })
    observeLines(playwright.stdout, {
      write: (chunk) => process.stdout.write(chunk),
      onLine: (line) => {
        const marker = parseComputerCreatedMarker(line.trim())
        if (!marker) return
        if (markerId !== null) throw new Error('ST5 Computer marker was emitted more than once')
        markerId = marker.computerId
        environment.stdin.end(`${marker.computerId}\n`)
      },
      onError: (error) => markerFailure.resolve(error),
    })
    observeLines(playwright.stderr, {
      write: (chunk) => process.stderr.write(chunk),
      onLine: () => {},
      onError: (error) => streamFailure.resolve(error),
    })
    const playwrightExit = childExit(playwright, 'Playwright')
    const playwrightResult = await Promise.race([
      playwrightExit,
      exitFailure(environmentExit, 'Local acceptance during Playwright'),
      signals.promise,
      streamFailure.promise.then((error) => {
        throw error
      }),
      markerFailure.promise.then((error) => {
        throw error
      }),
    ])
    if (playwrightResult.code !== 0) {
      throw new Error(
        `Playwright failed (${playwrightResult.code === null ? playwrightResult.signal : playwrightResult.code})`,
      )
    }
    if (!markerId) throw new Error('Playwright did not emit the ST5 Computer marker')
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
    environmentLog.end()
    await new Promise((resolve) => environmentLog.once('close', resolve))
    for (const port of ports) {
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
