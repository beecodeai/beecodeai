import { spawn } from 'node:child_process'
import { closeSync, openSync } from 'node:fs'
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
  return directory === 'webapp' ? 'npm' : 'bun'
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
  for (const [directory, root, script] of [
    ['server', serverRoot, 'build:production'],
    ['daemon', daemonRoot, 'build'],
    ['webapp', webappRoot, 'build'],
  ]) {
    const env = buildProductEnvironment(directory)
    if (directory === 'server') {
      env.BEECODEAI_BUILD_ID ??= '20260101000000-000000000000'
      // 本地验收默认不接站点：显式设置 origin（配合 serverId）时才启用上报与 checkup。
      env.BEECODEAI_SITE_API_ORIGIN ??= ''
    }
    await runCommand(productBuildCommand(directory), ['run', script], { cwd: root, env })
  }
}

export function startProduct(args, { command = 'npm', cwd, env, logPath }) {
  const logFd = logPath ? openSync(logPath, 'a', 0o600) : null
  const child = startOwnedProcess(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: logFd === null ? 'inherit' : ['ignore', logFd, logFd],
    shell: false,
  })
  if (logFd !== null) child.once('close', () => closeSync(logFd))
  return child
}
