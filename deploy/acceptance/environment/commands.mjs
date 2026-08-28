import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startOwnedProcess } from './process-tree.mjs'
import { buildProductEnvironment } from './product-config.mjs'

export const acceptanceRoot = fileURLToPath(new URL('../', import.meta.url))
export const deployRoot = dirname(acceptanceRoot)
export const repositoryRoot = dirname(deployRoot)
export const serverRoot = join(repositoryRoot, 'server')
export const daemonRoot = join(repositoryRoot, 'daemon')
export const webappRoot = join(repositoryRoot, 'webapp')

export function productBuildCommand(directory) {
  return directory === 'daemon' ? 'bun' : 'npm'
}

export function runCommand(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit', shell: false })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`${command} failed with ${code === null ? `signal ${signal}` : `exit ${code}`}`))
    })
  })
}

export async function buildProducts() {
  for (const [directory, root] of [
    ['server', serverRoot],
    ['daemon', daemonRoot],
    ['webapp', webappRoot],
  ]) {
    await runCommand(productBuildCommand(directory), ['run', 'build'], {
      cwd: root,
      env: buildProductEnvironment(directory),
    })
  }
}

export function startProduct(args, { command = 'npm', cwd, env, logPath }) {
  const log = logPath ? createWriteStream(logPath, { flags: 'a', mode: 0o600 }) : null
  return startOwnedProcess(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: log ? ['ignore', log, log] : 'inherit',
    shell: false,
  })
}
