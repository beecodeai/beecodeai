import { spawn, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const daemonRoot = fileURLToPath(new URL('..', import.meta.url))
const testEnvironment = { ...process.env, BEECODEAI_ENV: 'dev' }

const commands = {
  build: ['build', 'npm', ['run', 'build']],
  runnerContracts: [
    'runner contracts',
    process.execPath,
    ['--test', 'scripts/run-test-suite.test.mjs', 'scripts/build-production.test.mjs'],
  ],
  unit: [
    'unit',
    'bunx',
    ['--bun', 'vitest', 'run', '--config', 'vitest.config.ts', '--maxWorkers=1'],
  ],
  bunIntegration: [
    'bun integration',
    'bunx',
    ['--bun', 'vitest', 'run', '--config', 'vitest.integration.config.ts', '--maxWorkers=1'],
  ],
  nodeIntegration: [
    'node integration',
    'npx',
    ['vitest', 'run', '--config', 'vitest.node.config.ts', '--maxWorkers=1'],
  ],
}

for (const [key, [name, command, args]] of Object.entries(commands)) {
  commands[key] = { name, command, args, cwd: daemonRoot, env: testEnvironment }
}

export function createSuiteCommands(mode) {
  switch (mode) {
    case 'unit':
      return [commands.runnerContracts, commands.unit]
    case 'integration':
      return [commands.build, commands.bunIntegration, commands.nodeIntegration]
    case 'full':
      return [
        commands.build,
        commands.runnerContracts,
        commands.unit,
        commands.bunIntegration,
        commands.nodeIntegration,
      ]
    case 'bun':
      return [commands.build, commands.runnerContracts, commands.unit, commands.bunIntegration]
    case 'node-integration':
      return [commands.build, commands.nodeIntegration]
    default:
      throw new Error(`unknown test suite: ${mode}`)
  }
}

export class TestCommandError extends Error {
  constructor(message, { code, commandName, exitCode, signal }) {
    super(message)
    this.name = 'TestCommandError'
    this.code = code
    this.commandName = commandName
    this.exitCode = exitCode
    this.signal = signal
  }
}

function processTree(pid) {
  const result = spawnSync('ps', ['-e', '-o', 'pid=,ppid=,pgid=,stat=,etime=,args='], {
    encoding: 'utf8',
  })
  if (result.status !== 0) return `process tree unavailable for pid ${pid}`
  const lines = result.stdout.trim().split('\n')
  const related = new Set([pid])
  for (let changed = true; changed; ) {
    changed = false
    for (const line of lines) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+/)
      if (match && related.has(Number(match[2])) && !related.has(Number(match[1]))) {
        related.add(Number(match[1]))
        changed = true
      }
    }
  }
  return lines.filter((line) => related.has(Number(line.trim().split(/\s+/, 1)[0]))).join('\n')
}

function signalTree(child, signal) {
  if (!child.pid) return
  if (process.platform === 'win32') {
    const args = ['/pid', String(child.pid), '/t']
    if (signal === 'SIGKILL') args.push('/f')
    spawnSync('taskkill', args, { stdio: 'ignore' })
    return
  }
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (error?.code !== 'ESRCH') throw error
  }
}

function treeIsRunning(child) {
  if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null
  try {
    process.kill(-child.pid, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    throw error
  }
}

async function waitForTreeExit(child, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (treeIsRunning(child) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  return !treeIsRunning(child)
}

export async function runCommand(command, options) {
  const child = spawn(command.command, command.args ?? [], {
    cwd: command.cwd,
    env: command.env,
    detached: process.platform !== 'win32',
    stdio: options.stdio ?? 'inherit',
  })
  let termination

  const exit = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
  })

  const beginTermination = (reason) => {
    if (termination) return termination
    termination = (async () => {
      console.error(`[test-suite] ${reason.message}\n${processTree(child.pid)}`)
      signalTree(child, 'SIGTERM')
      if (!(await waitForTreeExit(child, options.terminateGraceMs ?? 2_000))) {
        signalTree(child, 'SIGKILL')
        if (!(await waitForTreeExit(child, 2_000))) {
          throw new TestCommandError(`${command.name} process group survived SIGKILL`, {
            code: 'TEST_SUITE_CLEANUP_FAILED',
            commandName: command.name,
            exitCode: 1,
          })
        }
      }
      throw new TestCommandError(reason.message, reason)
    })()
    return termination
  }

  let rejectCancellation
  const cancellation = new Promise((_, reject) => {
    rejectCancellation = reject
  })
  const handlers = new Map(
    [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ].map(([signal, exitCode]) => [
      signal,
      () =>
        beginTermination({
          code: 'TEST_SUITE_CANCELLED',
          commandName: command.name,
          exitCode,
          signal,
          message: `${command.name} cancelled by ${signal}`,
        }).catch(rejectCancellation),
    ]),
  )
  for (const [signal, handler] of handlers) process.once(signal, handler)

  const timeout = setTimeout(() => {
    beginTermination({
      code: 'TEST_SUITE_TIMEOUT',
      commandName: command.name,
      exitCode: 124,
      signal: 'SIGTERM',
      message: `${command.name} timed out after ${options.timeoutMs}ms`,
    }).catch(rejectCancellation)
  }, options.timeoutMs)

  try {
    const { exitCode, signal } = await Promise.race([exit, cancellation])
    if (termination) return await termination
    if (exitCode !== 0) {
      throw new TestCommandError(`${command.name} exited with ${exitCode ?? signal}`, {
        code: 'TEST_COMMAND_FAILED',
        commandName: command.name,
        exitCode: exitCode ?? 1,
        signal,
      })
    }
  } finally {
    clearTimeout(timeout)
    for (const [signal, handler] of handlers) process.off(signal, handler)
  }
}

export async function runSequence(sequence, options) {
  const deadline = Date.now() + options.timeoutMs
  for (const command of sequence) {
    options.onStart?.(command.name)
    const remainingMs = deadline - Date.now()
    if (remainingMs <= 0) {
      throw new TestCommandError('test suite timed out before the next command', {
        code: 'TEST_SUITE_TIMEOUT',
        commandName: command.name,
        exitCode: 124,
      })
    }
    await runCommand(command, { ...options, timeoutMs: remainingMs })
  }
}

async function main() {
  const mode = process.argv[2]
  try {
    await runSequence(createSuiteCommands(mode), {
      timeoutMs: mode === 'full' ? 10 * 60_000 : 5 * 60_000,
      onStart: (name) => console.log(`[test-suite] starting ${name}`),
    })
  } catch (error) {
    console.error(`[test-suite] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = error?.exitCode ?? 1
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) await main()
