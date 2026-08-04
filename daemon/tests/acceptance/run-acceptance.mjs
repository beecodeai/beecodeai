#!/usr/bin/env node
/**
 * Runtime Acceptance Test Runner
 *
 * 用法：
 *   npm run acceptance:test      # 自动跑完所有 selfTest，输出报告，退出
 *   npm run acceptance:server    # 启动 daemon + webapp，输出 TailScale 地址，保持运行
 *   npm run acceptance:webapp-e2e # 启动真实 acceptance 环境后执行 webapp Playwright
 *
 * 选项：
 *   --timeout=120000  每个 runtime 的超时时间（ms）
 *   --skip-webapp     不启动 webapp（仅 server 模式有效）
 *   --keep-artifacts  E2E 结束后保留 daemon 日志和隔离数据库（默认清理）
 */

import { execSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildRuntimeAcceptanceResult,
  hasFailedRuntime,
  parseAcceptanceArgs,
  shouldCleanWebappE2eArtifacts,
} from './runner-options.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = join(__dirname, '../..')
const REPO_ROOT = join(PROJECT_ROOT, '..')
const WEBAPP_DIR = join(REPO_ROOT, 'webapp')

// ─── tmux 工具 ──────────────────────────────────────────────
//
// 使用独立 tmux socket（-L <name>）隔离于系统默认 socket，避免：
//   1. 与已有 tmux session 冲突
//   2. 嵌套 session 因父 session 退出而被连带清理
//   3. kill-session 误杀无关 session

let TMUX_SOCKET = null // 在 main() 中设置为 `acc-${runId}`

function tmux(args) {
  return `tmux -L ${TMUX_SOCKET} ${args}`
}

/** 创建后台 tmux session，返回 session 名称 */
function startTmuxSession(name, command) {
  // kill 同名 session（如果存在）
  try {
    execSync(tmux(`kill-session -t ${name}`), { stdio: 'ignore' })
  } catch {
    /* ignore */
  }
  execSync(tmux(`new-session -d -s ${name} ${JSON.stringify(command)}`), {
    stdio: 'pipe',
    timeout: 5000,
  })
  return name
}

/** 终止整个 acceptance tmux server（清理所有 session） */
function killTmuxServer() {
  try {
    execSync(tmux('kill-server'), { stdio: 'ignore', timeout: 3000 })
  } catch {
    /* server 可能已结束 */
  }
}

/** 捕获 tmux session 的最后 N 行输出 */
function captureTmuxPane(name, lines = 100) {
  try {
    return execSync(tmux(`capture-pane -t ${name} -p -S -${lines}`), {
      stdio: 'pipe',
      timeout: 3000,
    }).toString()
  } catch {
    return '(unable to capture pane)'
  }
}

// ─── 配置 ──────────────────────────────────────────────────

const RUNTIME_AGENTS = [
  { runtime: 'codebuddy', agentId: 'rt-codebuddy' },
  { runtime: 'codex', agentId: 'rt-codex' },
  { runtime: 'claude', agentId: 'rt-claude' },
  { runtime: 'opencode', agentId: 'rt-opencode' },
  { runtime: 'goose', agentId: 'rt-goose' },
  { runtime: 'kimicode', agentId: 'rt-kimicode' },
  { runtime: 'mimocode', agentId: 'rt-mimocode' },
  { runtime: 'qwencode', agentId: 'rt-qwencode' },
  { runtime: 'pi', agentId: 'rt-pi' },
]

// ─── 参数解析 ──────────────────────────────────────────────

// ─── 工具函数 ──────────────────────────────────────────────

/** 获取空闲端口 */
function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

/** 加载 .env.acceptance 文件（daemon 项目根目录） */
function loadEnvFile() {
  const envPath = join(PROJECT_ROOT, '.env.acceptance')
  if (!existsSync(envPath)) {
    console.warn('⚠️  .env.acceptance not found, using placeholder keys')
    return
  }
  const content = readFileSync(envPath, 'utf-8')
  for (const line of content.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx < 0) continue
    const key = trimmed.slice(0, eqIdx).trim()
    const value = trimmed.slice(eqIdx + 1).trim()
    if (!process.env[key]) process.env[key] = value
  }
}

/** 调用 selfTest */
async function selfTest(port, agentId, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs + 10_000)
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/agent/selfTest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent_id: agentId }),
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!res.ok) {
      const body = await res.text()
      return {
        ok: false,
        failure_reason: 'http_error',
        error: `HTTP ${res.status}: ${body.slice(0, 300)}`,
        duration_ms: 0,
      }
    }
    return res.json()
  } catch (e) {
    clearTimeout(timer)
    if (e.name === 'AbortError') {
      return {
        ok: false,
        failure_reason: 'client_timeout',
        error: `Client timeout (${timeoutMs}ms)`,
        duration_ms: timeoutMs,
      }
    }
    return {
      ok: false,
      failure_reason: 'client_error',
      error: String(e.message || e),
      duration_ms: 0,
    }
  }
}

/** 等待 daemon 就绪 */
async function waitForDaemon(port, maxWaitMs = 30_000) {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/status`)
      const data = await res.json()
      if (data.status === 'ok') return true
    } catch {
      // daemon not ready yet
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  return false
}

/** 等待 webapp Vite 服务可访问。 */
async function waitForWebapp(port, maxWaitMs = 30_000) {
  const start = Date.now()
  while (Date.now() - start < maxWaitMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}`)
      if (res.ok) return true
    } catch {
      // webapp not ready yet
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  return false
}

/** 获取 TailScale IP */
function getTailscaleIp() {
  try {
    const output = execSync('tailscale ip -4 2>/dev/null', { encoding: 'utf-8' }).trim()
    return output || null
  } catch {
    return null
  }
}

// （old cleanup functions removed — replaced by tmux kill-session）

// ─── 主流程 ──────────────────────────────────────────────

async function main() {
  const opts = parseAcceptanceArgs(process.argv.slice(2))
  const runId = `acceptance-${Date.now()}`
  const runDir = join(PROJECT_ROOT, 'tmp', 'acceptance', runId)
  let dataDir = null

  // 设置独立 tmux socket，隔离于系统默认 socket
  TMUX_SOCKET = `acc-${runId}`

  // 加载环境变量
  loadEnvFile()

  console.log(`\n🚀 Acceptance Test Run: ${runId}`)
  console.log(`   Mode: ${opts.mode}`)
  console.log(`   Timeout: ${opts.timeout}ms\n`)

  // 注册信号处理，确保任何退出都能清理
  let cleaned = false
  const cleanup = (exit = false) => {
    if (cleaned) return
    cleaned = true
    killTmuxServer()
    if (shouldCleanWebappE2eArtifacts(opts)) {
      rmSync(runDir, { recursive: true, force: true })
      if (dataDir) rmSync(dataDir, { recursive: true, force: true })
    }
    if (exit) process.exit(0)
  }
  process.on('SIGINT', () => cleanup(true))
  process.on('SIGTERM', () => cleanup(true))
  process.on('exit', () => cleanup(false))

  try {
    // 1. 创建空 DB（daemon 启动时会自动运行 migration）
    console.log('📦 Creating empty DB...')
    // 使用独立的 data 目录，确保 task workdir 路径正确
    dataDir = join(PROJECT_ROOT, 'data', 'acceptance', runId)
    const dbPath = join(dataDir, 'beecodeai.db')
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(runDir, { recursive: true })
    // 确保 tasks 目录存在
    mkdirSync(join(dataDir, 'tasks'), { recursive: true })
    execSync(`npx tsx ${join(__dirname, 'seed.ts')} ${dbPath}`, {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
      env: { ...process.env },
    })

    // 2. 分配端口
    const daemonPort = await getFreePort()
    const shouldStartWebapp =
      (opts.mode === 'server' && !opts.skipWebapp) || opts.mode === 'webapp-e2e'
    const webappPort = shouldStartWebapp ? await getFreePort() : null

    console.log(`\n🔌 Ports:`)
    console.log(`   Daemon: ${daemonPort}`)
    if (webappPort) console.log(`   Webapp: ${webappPort}`)

    // 3. 通过 tmux 启动 daemon（tmux 提供 PTY，避免 Node.js pipe 干扰子进程）
    console.log('\n🖥️  Starting daemon via tmux...')
    const daemonLogPath = join(runDir, 'daemon.log')

    const daemonEnvVars = [
      `BEECODEAI_ENV=dev`,
      `BEECODEAI_DIR=${dataDir}`,
      `BEECODEAI_DB_PATH=${dbPath}`,
      `PORT=${daemonPort}`,
      `BEECODEAI_PORT=${daemonPort}`,
      `HOST=0.0.0.0`,
      `NO_PROXY=127.0.0.1,localhost`,
      `no_proxy=127.0.0.1,localhost`,
      `BEECODEAI_RECURRING_SCHEDULER_ENABLED=0`,
      `BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED=0`,
    ].join(' ')

    const daemonCmd = `${daemonEnvVars} npx tsx src/cli/index.ts daemon run --port ${daemonPort} 2>&1 | tee ${daemonLogPath}`
    const daemonSession = startTmuxSession(`acceptance-daemon-${runId}`, daemonCmd)

    // 等待 daemon 就绪（daemon 启动时自动运行 migration）
    const ready = await waitForDaemon(daemonPort)
    if (!ready) {
      console.error('   ❌ Daemon failed to start. Last log:')
      console.error(captureTmuxPane(daemonSession, 30))
      throw new Error('Daemon failed to start')
    }
    console.log(`   ✅ Daemon ready on port ${daemonPort}`)

    // 插入 seed 数据（migration 已完成，表已创建）
    console.log('🌱 Inserting seed data...')
    execSync(`npx tsx ${join(__dirname, 'seed.ts')} ${dbPath} --with-data`, {
      cwd: PROJECT_ROOT,
      stdio: 'inherit',
      env: { ...process.env },
    })

    // 4. 启动 webapp（server / webapp-e2e 模式均通过 tmux）
    if (webappPort) {
      console.log('\n🌐 Starting webapp via tmux...')
      const webappCmd = `cd ${WEBAPP_DIR} && npm run dev -- --host 0.0.0.0 --port ${webappPort} 2>&1`
      const webappSession = startTmuxSession(`acceptance-webapp-${runId}`, webappCmd)
      const webappReady = await waitForWebapp(webappPort)
      if (!webappReady) {
        console.error('   ❌ Webapp failed to start. Last log:')
        console.error(captureTmuxPane(webappSession, 30))
        throw new Error('Webapp failed to start')
      }
      console.log(`   ✅ Webapp ready on port ${webappPort}`)
    }

    // 5. 输出访问地址
    const tailscaleIp = getTailscaleIp()
    if (tailscaleIp) {
      console.log(`\n📍 Access URLs:`)
      console.log(`   Daemon: http://${tailscaleIp}:${daemonPort}`)
      if (webappPort) {
        console.log(
          `   Webapp: http://${tailscaleIp}:${webappPort}/?daemon=${tailscaleIp}:${daemonPort}`,
        )
      }
    }

    // 6. 跑后端 selfTest（仅 mode=test 时）
    if (opts.mode === 'test') {
      console.log('\n🧪 Running runtime selfTests...\n')
      const results = []

      // 过滤要测试的 runtime
      const runtimesToTest = opts.runtime
        ? RUNTIME_AGENTS.filter(({ runtime }) => runtime === opts.runtime)
        : RUNTIME_AGENTS

      if (opts.runtime && runtimesToTest.length === 0) {
        console.error(`❌ Unknown runtime: ${opts.runtime}`)
        console.error(`   Available: ${RUNTIME_AGENTS.map((r) => r.runtime).join(', ')}`)
        cleanup()
        process.exit(1)
      }

      for (const { runtime, agentId } of runtimesToTest) {
        console.log(`--- [${runtime}] testing ${agentId} ---`)
        const start = Date.now()
        const result = await selfTest(daemonPort, agentId, opts.timeout)
        const duration = result.duration_ms || Date.now() - start

        console.log(`   ok=${result.ok} duration=${(duration / 1000).toFixed(1)}s`)
        console.log(
          `   evidence: comment=${result.comment_received === true} clean_completion=${result.clean_completion === true} turn_result=${result.turn_result || 'none'} terminal_seq=${result.turn_terminal_seq ?? 'none'}`,
        )
        if (result.failure_reason) console.log(`   failure_reason: ${result.failure_reason}`)
        if (result.error) console.log(`   error: ${result.error}`)
        if (result.agent_comment) console.log(`   comment: ${result.agent_comment}`)

        results.push(
          buildRuntimeAcceptanceResult({
            runtime,
            agentId,
            result,
            durationMs: duration,
          }),
        )

        // 间隔 10s（最后一个不等）
        const idx = runtimesToTest.findIndex((a) => a.agentId === agentId)
        if (idx < runtimesToTest.length - 1) {
          await new Promise((r) => setTimeout(r, 10_000))
        }
      }

      // 输出报告
      console.log('\n📊 Results:\n')
      console.log(
        '| Runtime | Agent | Result | Comment | Clean | Turn | Terminal seq | Failure reason | Duration | Error |',
      )
      console.log(
        '|---------|-------|--------|---------|-------|------|--------------|----------------|----------|-------|',
      )
      for (const r of results) {
        const status = r.ok ? '✅' : '❌'
        const dur = `${(r.duration_ms / 1000).toFixed(1)}s`
        console.log(
          `| ${r.runtime.padEnd(10)} | ${r.agent_id.padEnd(15)} | ${status} | ${r.comment_received ? 'yes' : 'no'} | ${r.clean_completion ? 'yes' : 'no'} | ${r.turn_result} | ${r.turn_terminal_seq ?? ''} | ${r.failure_reason} | ${dur.padEnd(5)} | ${r.error.slice(0, 50)} |`,
        )
      }

      const okCount = results.filter((r) => r.ok).length
      console.log(`\nTotal: ${okCount}/${results.length} passed`)

      // 写 JSON 报告
      const reportPath = join(runDir, 'result.json')
      writeFileSync(reportPath, JSON.stringify({ runId, results, timestamp: Date.now() }, null, 2))
      console.log(`\n📄 Report: ${reportPath}`)
      console.log(`📄 Daemon log: ${daemonLogPath}`)
      if (hasFailedRuntime(results)) {
        throw new Error(`Runtime acceptance failed: ${okCount}/${results.length} passed`)
      }
      console.log('\n✅ Done')
    }

    if (opts.mode === 'webapp-e2e') {
      if (!webappPort) throw new Error('Webapp port was not allocated')
      console.log('\n🧪 Running webapp Playwright against acceptance daemon...\n')
      const result = spawnSync('npx', ['playwright', 'test', ...opts.playwrightArgs], {
        cwd: WEBAPP_DIR,
        env: {
          ...process.env,
          PLAYWRIGHT_BASE_URL: `http://127.0.0.1:${webappPort}`,
          PLAYWRIGHT_DAEMON_HOST: `127.0.0.1:${daemonPort}`,
        },
        stdio: 'inherit',
      })
      if (result.error) throw result.error
      if (result.status !== 0) {
        throw new Error(`Webapp Playwright failed with exit code ${result.status ?? 'unknown'}`)
      }
      console.log('\n✅ Webapp acceptance E2E passed')
    }

    // 7. mode=server 时保持运行
    if (opts.mode === 'server') {
      console.log('\n⏳ Press Ctrl+C to stop...')
      // 保持运行直到被信号中断
      // 使用 setInterval 避免事件循环意外退出
      const keepAlive = setInterval(() => {}, 60_000)
      process.on('SIGINT', () => {
        clearInterval(keepAlive)
      })
      process.on('SIGTERM', () => {
        clearInterval(keepAlive)
      })
      await new Promise(() => {})
    }
  } finally {
    // 确保清理所有子进程
    cleanup()
  }
}

main().catch((err) => {
  console.error('Fatal:', err)
  process.exit(1)
})
