#!/usr/bin/env node
// 对「刚构建出的 Server 镜像」跑真实部署验证：起容器 + 临时库 + 浏览器 e2e。
//
// 为什么需要它：`webapp` 的 `test:e2e:server` 只能对一台已部署的 Server 跑，仓库级 CI 没有
// 这样的目标；而镜像里的 Web 产物、部署代号、认领/登录链路恰恰是「打包后」才可能坏的部分。
// 夜间 package-build 构建完镜像后，这里用一次性容器 + 临时 PostgreSQL 库把它跑一遍。
//
// 用法：
//   node deploy/ci/run-server-image-e2e.mjs [--image <ref>] [--archive <path>]
//     --image     复用本机已有镜像（开发机复现用，不 docker load）
//     --archive   镜像归档（默认 build/beecodeai-server-<host-arch>.docker）
//     --deployment 部署代号（默认 qa；决定页面标题与 health.deployment）
//     --port      容器端口（默认随机空闲端口）
//
// 前置：docker、bun、PostgreSQL 凭据（PG_DATABASE_URL / PG_APP_DATABASE_URL）、webapp 依赖。
// 退出码：0 通过；1 验证失败；2 用法/配置错误。
//
// 安全：连接串、管理员密码、登录码都不打印；容器日志只打印尾部，且不含这些值。
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const CONTAINER_ATTACHMENTS_DIR = '/var/lib/beecodeai-server/attachments'
const HEALTH_TIMEOUT_MS = 180_000
const DEFAULT_DEPLOYMENT = 'qa'

export function parseArgs(argv) {
  const options = { deployment: DEFAULT_DEPLOYMENT }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--image' || argument === '--archive' || argument === '--deployment' || argument === '--port') {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${argument} needs a value`)
      }
      options[argument.slice(2)] = value
      index += 1
      continue
    }
    throw new Error(`unexpected argument: ${argument}`)
  }
  if (options.port !== undefined) {
    const port = Number(options.port)
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
      throw new Error('--port must be a TCP port')
    }
    options.port = port
  }
  if (!/^[a-z0-9-]+$/.test(options.deployment)) {
    throw new Error('--deployment must match [a-z0-9-]+')
  }
  return options
}

/** buildx 的归档名用 docker 架构名（x64 → amd64）。 */
export function hostServerArch(arch = process.arch) {
  if (arch === 'x64') return 'amd64'
  if (arch === 'arm64') return 'arm64'
  throw new Error(`unsupported host architecture: ${arch}`)
}

export function appDatabaseUrl(baseUrl, databaseName) {
  if (!/^beecodeai_[a-z0-9_]{1,51}$/.test(databaseName)) {
    throw new Error('invalid managed database name')
  }
  const url = new URL(baseUrl)
  url.pathname = `/${databaseName}`
  return url.toString()
}

/** 一次性运行代号：只含 [a-z0-9]，同一时刻不会与其它作业撞库。 */
export function runId(now = Date.now(), suffix = randomBytes(3).toString('hex')) {
  return `ci${now}${suffix}`.toLowerCase()
}

/** 8 位登录码：服务端要求恰好 8 个字符。 */
export function bootstrapCode(random = randomBytes(8)) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  return [...random].map((byte) => alphabet[byte % alphabet.length]).join('')
}

export function buildContainerRunArgs({ image, name, env, attachmentsDir }) {
  const args = [
    'run',
    '--detach',
    '--name',
    name,
    '--network',
    'host',
    '--volume',
    `${attachmentsDir}:${CONTAINER_ATTACHMENTS_DIR}`,
  ]
  for (const [key, value] of Object.entries(env).sort(([left], [right]) => left.localeCompare(right))) {
    args.push('--env', `${key}=${value}`)
  }
  args.push(image)
  return args
}

export function writeEnvFile(path, lines) {
  writeFileSync(path, lines.join('\n') + '\n', { mode: 0o600 })
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: { ...process.env, ...options.env },
      stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
      options.onStdout?.(chunk)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
      options.onStderr?.(chunk)
    })
    child.once('error', reject)
    child.once('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}

export async function waitForServerReady(url, { fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), timeoutMs = HEALTH_TIMEOUT_MS } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = 'no response'
  while (Date.now() < deadline) {
    try {
      const response = await fetchImpl(`${url}/api/server/health`)
      const health = await response.json()
      if (health?.ready === true) return health
      last = `ready=${String(health?.ready)} state=${String(health?.state)} error=${String(health?.error)}`
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await sleep(1000)
  }
  throw new Error(`Server did not become ready in ${timeoutMs}ms (${last})`)
}

function logTail(text, lines = 80) {
  const parts = text.trimEnd().split('\n')
  return parts.slice(Math.max(0, parts.length - lines)).join('\n')
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const arch = hostServerArch()
  const archive = options.archive ?? join(REPO_ROOT, 'build', `beecodeai-server-${arch}.docker`)
  const id = runId()
  const databaseName = `beecodeai_test_r${id}`
  const appUrl = process.env.PG_APP_DATABASE_URL
  if (!appUrl) throw new Error('PG_APP_DATABASE_URL is required')
  if (!process.env.PG_DATABASE_URL) throw new Error('PG_DATABASE_URL is required')

  const tempDir = mkdtempSync(join(tmpdir(), 'server-image-e2e-'))
  const attachmentsDir = join(tempDir, 'attachments')
  mkdirSync(attachmentsDir, { recursive: true })
  const humanEnvFile = join(tempDir, 'human.env')
  const serverEnvFile = join(tempDir, 'server.env')
  const containerName = `beecodeai-server-e2e-${id}`
  const port = options.port ?? (await freePort())
  const deployment = options.deployment
  const code = bootstrapCode()
  const password = randomBytes(12).toString('base64url')
  let image = options.image
  let loaded = false
  let databaseCreated = false

  const provision = async (action) => {
    const result = await run('bun', ['run', 'db:provision', '--', action, 'run', id], {
      cwd: join(REPO_ROOT, 'server'),
      env: { PG_DATABASE_URL: process.env.PG_DATABASE_URL, PG_APP_DATABASE_URL: appUrl },
    })
    if (result.code !== 0) {
      throw new Error(`db:provision ${action} failed: ${logTail(result.stderr || result.stdout, 20)}`)
    }
    databaseCreated = action === 'create'
  }

  try {
    if (image === undefined) {
      const infoPath = join(REPO_ROOT, 'dist', 'build-info.json')
      const buildId = JSON.parse(readFileSync(infoPath, 'utf8')).buildId
      if (typeof buildId !== 'string' || buildId.length === 0) {
        throw new Error(`${infoPath} has no buildId`)
      }
      const load = await run('docker', ['load', '--input', archive], { onStdout: (chunk) => process.stdout.write(chunk) })
      if (load.code !== 0) throw new Error(`docker load failed: ${logTail(load.stderr, 20)}`)
      image = `beecodeai-server:${buildId}`
      loaded = true
    }

    await provision('create')
    writeEnvFile(humanEnvFile, [
      'BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT=admin',
      `BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD=${password}`,
    ])
    writeEnvFile(serverEnvFile, [`BEECODEAI_SERVER_BOOTSTRAP_CODE=${code}`])

    const containerEnv = {
      BEECODEAI_SERVER_DATABASE_URL: appDatabaseUrl(appUrl, databaseName),
      BEECODEAI_SERVER_SECRET_KEY: randomBytes(32).toString('hex'),
      BEECODEAI_SERVER_PUBLIC_URL: `http://127.0.0.1:${port}`,
      BEECODEAI_SERVER_DEPLOYMENT: deployment,
      BEECODEAI_SERVER_BOOTSTRAP_CODE: code,
      BEECODEAI_SERVER_ID: id,
      BEECODEAI_SERVER_PORT: String(port),
    }
    console.log(`启动 Server 镜像 ${image}（部署代号 ${deployment}，端口 ${port}，临时库 ${databaseName}）`)
    const started = await run('docker', buildContainerRunArgs({ image, name: containerName, env: containerEnv, attachmentsDir }))
    if (started.code !== 0) throw new Error(`docker run failed: ${logTail(started.stderr, 20)}`)

    const health = await waitForServerReady(`http://127.0.0.1:${port}`)
    if (health.deployment !== deployment) {
      throw new Error(`health.deployment=${String(health.deployment)} != ${deployment}`)
    }

    const e2e = await run(
      'npm',
      [
        '--prefix',
        'webapp',
        'run',
        'test:e2e:server',
        '--',
        `--human-env-file=${humanEnvFile}`,
        `--server-env-file=${serverEnvFile}`,
      ],
      {
        env: {
          BEECODEAI_SERVER_URL: `http://127.0.0.1:${port}`,
          BEECODEAI_SERVER_DEPLOYMENT: deployment,
        },
        stdio: ['ignore', 'inherit', 'inherit'],
      },
    )
    if (e2e.code !== 0) throw new Error(`test:e2e:server failed with exit code ${e2e.code}`)
    console.log('PASS: 镜像部署验证通过（health / 部署代号 / 标题 / WebSocket / 登录或认领）')
  } catch (error) {
    try {
      const logs = await run('docker', ['logs', '--tail', '80', containerName])
      console.error('--- 容器日志（尾部） ---')
      console.error(logTail(logs.stdout + logs.stderr, 80))
    } catch {
      // 容器没起来时没有日志可打印。
    }
    throw error
  } finally {
    await run('docker', ['rm', '--force', containerName]).catch(() => {})
    if (loaded) await run('docker', ['rmi', image]).catch(() => {})
    if (databaseCreated) await provision('drop').catch(() => {})
    rmSync(tempDir, { recursive: true, force: true })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    () => {},
    (error) => {
      console.error('FAIL: ' + (error instanceof Error ? error.message : String(error)))
      process.exitCode = 1
    },
  )
}
