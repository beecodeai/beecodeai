import { type ChildProcess, spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'

export interface DaemonHostOptions {
  executablePath: string
  logPath: string
  spawnImpl?: typeof spawn
  env?: NodeJS.ProcessEnv
}

export function spawnDaemonHost(options: DaemonHostOptions): ChildProcess {
  const spawnImpl = options.spawnImpl ?? spawn
  const log = createWriteStream(options.logPath, { flags: 'a' })
  const child = spawnImpl(options.executablePath, ['daemon', 'run', '--port', '9690'], {
    env: {
      ...process.env,
      ...options.env,
      BEECODEAI_ENV: 'v6',
      BUN_FEATURE_FLAG_NO_ORPHANS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout?.pipe(log, { end: false })
  child.stderr?.pipe(log, { end: false })
  const close = () => {
    if (!child.killed) child.kill('SIGTERM')
    log.end()
  }
  process.once('SIGTERM', close)
  process.once('SIGINT', close)
  child.once('exit', () => {
    process.off('SIGTERM', close)
    process.off('SIGINT', close)
    log.end()
  })
  return child
}
