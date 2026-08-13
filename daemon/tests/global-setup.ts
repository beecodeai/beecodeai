import { type SpawnSyncReturns, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

type BuildRunner = (
  command: string,
  args: string[],
  options: {
    cwd: string
    encoding: BufferEncoding
    stdio: 'inherit'
  },
) => Pick<SpawnSyncReturns<string>, 'status' | 'signal' | 'error'>

const DAEMON_ROOT = fileURLToPath(new URL('..', import.meta.url))

export function buildDist(run: BuildRunner = spawnSync): void {
  const result = run('npm', ['run', 'build'], {
    cwd: DAEMON_ROOT,
    encoding: 'utf8',
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.signal) throw new Error(`Daemon test prebuild terminated by ${result.signal}`)
  if (result.status !== 0) {
    throw new Error(`Daemon test prebuild failed with exit status ${String(result.status)}`)
  }
}

export default function globalSetup(): void {
  buildDist()
}
