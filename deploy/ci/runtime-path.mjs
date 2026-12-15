// 解析「产品用什么 PATH 找 Runtime 二进制」的唯一入口。
//
// 必须由 daemon 决定：产品用 getLoginEnvironment（`bash -lic` 捕获交互登录环境，再由
// mergeProductPath 前置 ~/.local/bin），CI 自己拼一份就会在厂商目录（~/.kimi-code/bin 等）上分叉。
// 本模块只负责调用 daemon 的只读 CLI（daemon/scripts/print-runtime-path.ts）并解析输出，
// 「用哪个 shell、怎么合并」的规则不在 daemon 之外复制。
import { execFileSync, spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const DEFAULT_DAEMON_DIR = join(REPO_ROOT, 'daemon')

function spawnWithTimeout(command, args, timeoutMs, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, timeoutMs)
    child.once('error', (failure) => {
      clearTimeout(timer)
      resolve({ exitCode: 1, output: output + String(failure) })
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? 1, output })
    })
  })
}

/**
 * 从 CLI 输出里取 PATH。登录 shell 的噪音走 stderr，而这里合并了两路输出，
 * 所以取最后一条能解析成 {path} 的 JSON 行；解析不到返回 undefined。
 * @param {string} output
 * @returns {string | undefined}
 */
export function parseRuntimePath(output) {
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]
    if (!line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      if (typeof parsed.path === 'string' && parsed.path.length > 0) return parsed.path
    } catch {
      // 不是 JSON 行，继续往前找
    }
  }
  return undefined
}

/**
 * 取 daemon 实际使用的登录环境 PATH；失败直接抛错，不静默退回调用方的 PATH。
 * @param {{ bunPath?: string, env?: NodeJS.ProcessEnv, daemonDir?: string, run?: typeof spawnWithTimeout, timeoutMs?: number }} [options]
 * @returns {Promise<string>}
 */
export async function resolveRuntimePath(options = {}) {
  const env = options.env ?? process.env
  const daemonDir = options.daemonDir ?? DEFAULT_DAEMON_DIR
  const executable =
    options.bunPath ?? env.BUN_PATH ?? execFileSync('sh', ['-c', 'command -v bun'], { encoding: 'utf8' }).trim()
  const cli = join(daemonDir, 'scripts', 'print-runtime-path.ts')
  const run = options.run ?? spawnWithTimeout
  const result = await run(executable, [cli, daemonDir], options.timeoutMs ?? 30_000, env)
  const path = parseRuntimePath(result.output)
  if (path) return path
  throw new Error(`解析登录环境 PATH 失败（${executable} ${cli}，exit ${result.exitCode}）: ${result.output.trim()}`)
}
