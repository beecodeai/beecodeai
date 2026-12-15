#!/usr/bin/env node
// 真实 Runtime / 模型验证器矩阵：每条验证器跑在独立的 delegated systemd unit 里。
//
// 为什么需要 unit：这些验证器要往 session cgroup 写 cgroup.procs 并做 SIGKILL/清理断言。
// 在普通进程里直接指一个自建 cgroup root 会 EACCES（进程不在该 cgroup 域里），
// 用 `Delegate=` + `DelegateSubgroup=daemon` 的 unit 后 root cgroup 无进程、子域可控，
// 与生产 daemon 的部署形态一致（daemon 服务同样这么配置）。
//
// 密钥：不打印、不落盘；由调用方先把 acceptance env source 进环境变量，本脚本只透传
// `ACCEPTANCE_*` 与验证器声明需要的变量。缺密钥时直接失败，不静默跳过。
//
// 用法：
//   set -a; . ~/.beecodeai-ci/acceptance.env; set +a
//   node deploy/ci/run-runtime-verifiers.mjs [--only pi-sigkill,goose-write] [--list]
//
// 退出码：0 全通过；1 有失败；2 用法/环境不满足。
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..')
const DAEMON_DIR = join(REPO_ROOT, 'daemon')

/** 运行时名 -> sigkill 验证器的 RUNTIME_WORKER_VERIFY_RUNTIME 取值。 */
export const SIGKILL_RUNTIMES = [
  'pi',
  'claude',
  'codex',
  'codebuddy',
  'opencode',
  'mimocode',
  'qwencode',
  'goose',
]

/**
 * 已知失败、暂不纳入矩阵的验证器：每条都带实测失败原因，避免「静默跳过」慢慢变成假绿。
 * 修好后从这里删掉，让它回到矩阵里跑。
 */
export const KNOWN_FAILING = [
  {
    id: 'goose-terminal-sigkill',
    reason:
      'goose 1.63 把 Bash 工具命令放进新的进程组（实测 command pgid 283018 !== Worker pgid 282770），pgid 断言失败；Linux 靠 session cgroup 兜底，macOS 的 PGID scope 是否会漏杀需产品确认',
  },
]

/** 各 Runtime 的 CLI 命令（与 daemon/src/runtime/engine-install-catalog.js 一致）。 */
export const RUNTIME_BINARIES = {
  pi: 'pi',
  claude: 'claude',
  codex: 'codex',
  codebuddy: 'codebuddy',
  opencode: 'opencode',
  mimocode: 'mimo',
  qwencode: 'qwen',
  goose: 'goose',
  kimicode: 'kimi',
}

export function runtimeBinary(verifier) {
  const runtime = verifier.env.RUNTIME_WORKER_VERIFY_RUNTIME
  if (runtime) return RUNTIME_BINARIES[runtime] ?? null
  if (verifier.script.includes('goose')) return RUNTIME_BINARIES.goose
  return null
}

export const VERIFIERS = [
  ...SIGKILL_RUNTIMES.map((runtime) => ({
    id: `${runtime}-sigkill`,
    script: 'scripts/verify-runtime-worker-sigkill.ts',
    env: { RUNTIME_WORKER_VERIFY_RUNTIME: runtime },
    timeoutMs: 240_000,
    // 真实 provider 的瞬时失败重试一次，仍失败才红；产品行为本身不再依赖模型措辞。
    retries: 1,
  })),
  {
    id: 'pi-resume',
    script: 'scripts/verify-pi-worker-resume.ts',
    env: {},
    timeoutMs: 180_000,
    retries: 1,
  },
  {
    id: 'claude-worker-isolation',
    script: 'scripts/verify-claude-worker-isolation.ts',
    env: {},
    timeoutMs: 240_000,
  },
  {
    id: 'goose-shell-read',
    script: 'scripts/verify-goose-loopback.ts',
    env: { GOOSE_LOOPBACK_TOOL: 'shell-read' },
    timeoutMs: 180_000,
  },
  {
    id: 'goose-write',
    script: 'scripts/verify-goose-loopback.ts',
    env: { GOOSE_LOOPBACK_TOOL: 'write' },
    timeoutMs: 180_000,
  },
  {
    id: 'kimicode-sigkill',
    script: 'scripts/verify-runtime-worker-sigkill.ts',
    env: { RUNTIME_WORKER_VERIFY_RUNTIME: 'kimicode' },
    timeoutMs: 240_000,
  },
  {
    id: 'local-model-gateway',
    script: 'scripts/verify-local-model-gateway.ts',
    env: {},
    timeoutMs: 180_000,
    retries: 1,
  },
  {
    id: 'codex-model-gateway',
    script: 'scripts/verify-codex-model-gateway.ts',
    env: {},
    timeoutMs: 180_000,
    retries: 1,
  },
  {
    id: 'dsh-latest',
    script: 'scripts/verify-deepseekharness-latest.ts',
    env: {},
    timeoutMs: 300_000,
  },
  {
    id: 'goose-shell-failure',
    script: 'scripts/verify-goose-loopback.ts',
    env: { GOOSE_LOOPBACK_MODE: 'failure' },
    timeoutMs: 180_000,
  },
  {
    id: 'goose-shell-timeout',
    script: 'scripts/verify-goose-loopback.ts',
    env: { GOOSE_LOOPBACK_TOOL: 'shell-timeout' },
    timeoutMs: 180_000,
  },
  {
    id: 'goose-shell-interrupt',
    script: 'scripts/verify-goose-loopback.ts',
    env: { GOOSE_LOOPBACK_TOOL: 'shell-interrupt' },
    timeoutMs: 180_000,
  },
  {
    id: 'goose-edit',
    script: 'scripts/verify-goose-loopback.ts',
    env: { GOOSE_LOOPBACK_TOOL: 'edit' },
    timeoutMs: 180_000,
  },
  {
    id: 'goose-resume',
    script: 'scripts/verify-goose-resume.ts',
    env: {},
    timeoutMs: 180_000,
  },
  {
    id: 'goose-loopback',
    script: 'scripts/verify-goose-loopback.ts',
    env: {},
    timeoutMs: 180_000,
  },
  {
    id: 'worker-gate-concurrency',
    script: 'scripts/verify-worker-gate-concurrency.ts',
    env: {},
    timeoutMs: 240_000,
  },
  {
    id: 'dsh-anthropic',
    script: 'scripts/verify-deepseekharness.ts',
    env: { RUNTIME_WORKER_VERIFY_MODEL_API: 'anthropic.messages' },
    timeoutMs: 240_000,
    retries: 1,
  },
  {
    id: 'dsh-openai-chat',
    script: 'scripts/verify-deepseekharness.ts',
    env: { RUNTIME_WORKER_VERIFY_MODEL_API: 'openai.chat' },
    timeoutMs: 240_000,
    retries: 1,
  },
  {
    id: 'dsh-openai-responses',
    script: 'scripts/verify-deepseekharness.ts',
    env: { RUNTIME_WORKER_VERIFY_MODEL_API: 'openai.responses' },
    timeoutMs: 240_000,
    retries: 1,
  },
].filter((verifier) => !KNOWN_FAILING.some((entry) => entry.id === verifier.id))

export function parseArgs(argv) {
  const options = { only: null }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--list') {
      options.list = true
      continue
    }
    if (argument === '--doctor') {
      options.doctor = true
      continue
    }
    if (argument === '--only') {
      const value = argv[index + 1]
      if (!value) throw new Error('--only needs a comma-separated list')
      options.only = value.split(',').map((entry) => entry.trim()).filter(Boolean)
      index += 1
      continue
    }
    throw new Error(`unexpected argument: ${argument}`)
  }
  return options
}

export function selectVerifiers(only) {
  if (!only) return VERIFIERS
  const known = new Set([...VERIFIERS.map((verifier) => verifier.id), ...KNOWN_FAILING.map((entry) => entry.id)])
  const unknown = only.filter((id) => !known.has(id))
  if (unknown.length > 0) {
    throw new Error(`unknown verifier: ${unknown.join(', ')} (known: ${[...known].join(', ')})`)
  }
  const selected = VERIFIERS.filter((verifier) => only.includes(verifier.id))
  if (selected.length === 0) {
    const knownFailing = KNOWN_FAILING.filter((entry) => only.includes(entry.id)).map((entry) => entry.id)
    throw new Error(
      knownFailing.length > 0
        ? `no runnable verifier selected: ${knownFailing.join(', ')} is in KNOWN_FAILING`
        : `no runnable verifier selected: ${only.join(', ')}`,
    )
  }
  return selected
}

/**
 * 验收凭据映射：acceptance.env 只提供 ACCEPTANCE_*，验证器读的是各协议的通用变量。
 * 映射放在这里，调用方不必先手工 export 一遍。
 */
export function mapCredentials(baseEnv = process.env) {
  const pairs = {
    ANTHROPIC_AUTH_TOKEN: 'ACCEPTANCE_ANTHROPIC_API_KEY',
    ANTHROPIC_BASE_URL: 'ACCEPTANCE_ANTHROPIC_BASE_URL',
    ANTHROPIC_MODEL: 'ACCEPTANCE_ANTHROPIC_MODEL',
    OPENAI_API_KEY: 'ACCEPTANCE_OPENAI_API_KEY',
    OPENAI_BASE_URL: 'ACCEPTANCE_OPENAI_BASE_URL',
    OPENAI_MODEL: 'ACCEPTANCE_OPENAI_MODEL',
  }
  const mapped = {}
  for (const [target, source] of Object.entries(pairs)) {
    if (baseEnv[source]) mapped[target] = baseEnv[source]
  }
  return mapped
}

/** 透传给 unit 的环境：只带绝对必要的，避免把调用方的会话环境污染进验证器。 */
export function unitEnvironment(verifier, { unitName, baseEnv = process.env }) {
  const env = {
    RUNTIME_WORKER_VERIFY_CGROUP_ROOT: `/sys/fs/cgroup/system.slice/${unitName}.service`,
    HOME: baseEnv.HOME ?? homedir(),
    PATH: baseEnv.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    LANG: baseEnv.LANG ?? 'C.UTF-8',
    ...mapCredentials(baseEnv),
    ...verifier.env,
  }
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && key.startsWith('ACCEPTANCE_')) env[key] = value
  }
  return env
}

export function missingCredentials(verifier, baseEnv = process.env) {
  const runtime = verifier.env.RUNTIME_WORKER_VERIFY_RUNTIME
  const api = verifier.env.RUNTIME_WORKER_VERIFY_MODEL_API
  // codebuddy 走内置登录，不需要模型密钥。
  if (runtime === 'codebuddy') return []
  if (api === 'anthropic.messages') {
    return baseEnv.ACCEPTANCE_ANTHROPIC_API_KEY ? [] : ['ACCEPTANCE_ANTHROPIC_API_KEY']
  }
  if (api === 'openai.chat') {
    return baseEnv.ACCEPTANCE_OPENAI_API_KEY ? [] : ['ACCEPTANCE_OPENAI_API_KEY']
  }
  if (api === 'openai.responses') {
    return baseEnv.ACCEPTANCE_OPENAI_RESPONSE_API_KEY ? [] : ['ACCEPTANCE_OPENAI_RESPONSE_API_KEY']
  }
  const mapped = mapCredentials(baseEnv)
  if (runtime === 'claude') return mapped.ANTHROPIC_AUTH_TOKEN ? [] : ['ACCEPTANCE_ANTHROPIC_API_KEY']
  if (mapped.OPENAI_API_KEY || mapped.ANTHROPIC_AUTH_TOKEN) return []
  return ['ACCEPTANCE_ANTHROPIC_API_KEY/ACCEPTANCE_OPENAI_API_KEY']
}

export function buildSystemdRunArgs({ unitName, timeoutMs, bunPath, script, env }) {
  const args = [
    'systemd-run',
    `--unit=${unitName}`,
    '--wait',
    '--pipe',
    '--property=Type=exec',
    '--property=User=' + (process.env.USER ?? 'ubuntu'),
    '--property=Group=' + (process.env.USER ?? 'ubuntu'),
    '--property=Delegate=cpu io memory pids',
    '--property=DelegateSubgroup=daemon',
    `--property=RuntimeMaxSec=${Math.ceil(timeoutMs / 1000)}`,
    `--property=WorkingDirectory=${DAEMON_DIR}`,
  ]
  for (const [key, value] of Object.entries(env)) args.push(`--setenv=${key}=${value}`)
  args.push(bunPath, script)
  return args
}

export function summarise(results) {
  const passed = results.filter((result) => result.ok).length
  const failed = results.filter((result) => !result.ok)
  const lines = [`runtime verifier matrix: ${passed}/${results.length} passed`]
  for (const result of results) {
    if (result.ok && (result.attempts ?? 1) > 1) {
      lines.push(`  RETRIED ${result.id} (passed on attempt ${result.attempts})`)
    }
  }
  for (const result of failed) lines.push(`  FAIL ${result.id} (${(result.durationMs / 1000).toFixed(1)}s, exit ${result.exitCode})`)
  return { ok: failed.length === 0, lines }
}

export async function runMatrix(verifiers, { run, baseEnv = process.env, log = console.log, error = console.error }) {
  const results = []
  for (const verifier of verifiers) {
    const unitName = `beecodeai-verify-${verifier.id}`
    const missing = missingCredentials(verifier, baseEnv)
    if (missing.length > 0) {
      results.push({ id: verifier.id, ok: false, exitCode: 2, durationMs: 0, output: `missing ${missing.join(' or ')}` })
      error(`FAIL ${verifier.id}: missing ${missing.join(' or ')}`)
      continue
    }
    // 上次失败会留下 loaded 的 unit，同名再起会被 systemd 拒绝；先清掉失败状态。
    await run(['systemctl', 'reset-failed', unitName], 10_000, baseEnv)
    const binary = runtimeBinary(verifier)
    if (binary) {
      // 不能用 sudo 的 secure_path 检查：Runtime 装在 runner 用户 home 的 PATH 里。
     const found = await spawnWithTimeout('sh', ['-c', `command -v ${binary}`], 20_000, baseEnv)
      // 版本只取 stdout：stderr 里常有代理/实验性警告，混进来会把版本挤掉。
      const check =
        found.exitCode === 0
          ? await spawnWithTimeout('sh', ['-c', `${binary} --version 2>/dev/null | head -1`], 20_000, baseEnv)
          : found
      const version = check.output.trim()
      if (found.exitCode !== 0) {
        const message = `runtime binary not found: ${binary} (install via daemon engine catalog; see deploy/ci/README.md)`
        results.push({ id: verifier.id, ok: false, exitCode: 2, durationMs: 0, output: message })
        error(`FAIL ${verifier.id}: ${message}`)
        continue
      }
      log(`RUNTIME ${binary}: ${version}`)
    }
    const env = unitEnvironment(verifier, { unitName, baseEnv })
    const args = buildSystemdRunArgs({
      unitName,
      timeoutMs: verifier.timeoutMs,
      bunPath: baseEnv.BUN_PATH ?? 'bun',
      script: verifier.script,
      env,
    })
    const attempts = (verifier.retries ?? 0) + 1
    let result = { id: verifier.id, ok: false, exitCode: 1, durationMs: 0, output: '', attempts: 0 }
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      log(
        `\n=== ${verifier.id} (limit ${Math.round(verifier.timeoutMs / 1000)}s, attempt ${attempt}/${attempts}) ===`,
      )
      const startedAt = Date.now()
      const { exitCode, output } = await run(args, verifier.timeoutMs + 30_000, baseEnv)
      result = {
        id: verifier.id,
        ok: exitCode === 0,
        exitCode,
        durationMs: Date.now() - startedAt,
        output,
        attempts: attempt,
      }
      if (result.ok) {
        log(`PASS ${verifier.id} (${(result.durationMs / 1000).toFixed(1)}s)`)
        break
      }
      error(`FAIL ${verifier.id} (${(result.durationMs / 1000).toFixed(1)}s, exit ${exitCode})`)
      error(tail(output, 40))
      if (attempt < attempts) {
        // 真实 provider 抖动：重试一次仍失败才红，避免把外部波动当成产品回归。
        log(`RETRY ${verifier.id}: 本次失败按外部波动重试`)
        await run(['systemctl', 'reset-failed', unitName], 10_000, baseEnv)
      }
    }
    results.push(result)
  }
  return results
}

function tail(text, lines) {
  const parts = text.trimEnd().split('\n')
  return parts.slice(Math.max(0, parts.length - lines)).join('\n')
}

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
 * 产品解析引擎二进制用的 PATH（`bash -lic` 捕获的登录环境 + 产品 bin 目录前置）。
 *
 * 不能在这里自己拼：CI 与 daemon 必须是同一份，否则矩阵验的是「runner 碰巧有没有」而不是
 * 「daemon 能不能看到」。实现归 daemon（`scripts/print-runtime-path.ts`，bun 跑），这里只调 CLI。
 */
export async function resolveRuntimePath({ bunPath, env = process.env } = {}) {
  const executable =
    bunPath ?? env.BUN_PATH ?? execFileSync('sh', ['-c', 'command -v bun'], { encoding: 'utf8' }).trim()
  const cli = join(DAEMON_DIR, 'scripts', 'print-runtime-path.ts')
  const result = await spawnWithTimeout(executable, [cli, DAEMON_DIR], 30_000, env)
  // 登录 shell 的噪音走 stderr，而 spawnWithTimeout 合并了两路输出：取最后一条能解析的 JSON。
  const lines = result.output.split('\n').map((line) => line.trim()).filter(Boolean)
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
  throw new Error(`解析登录环境 PATH 失败（${executable} ${cli}，exit ${result.exitCode}）: ${result.output.trim()}`)
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.list) {
    for (const verifier of VERIFIERS) console.log(verifier.id)
    return
  }
  if (options.doctor) {
    // 矩阵依赖产品同一条登录环境解析出的 Runtime；换 runner / 升级后先跑这个看版本。
    const runtimePath = await resolveRuntimePath()
    console.log(`login PATH: ${runtimePath}`)
    const doctorEnv = { ...process.env, PATH: runtimePath }
    let missing = 0
    for (const [runtime, binary] of Object.entries(RUNTIME_BINARIES)) {
      const found = await spawnWithTimeout('sh', ['-c', `command -v ${binary}`], 20_000, doctorEnv)
      if (found.exitCode !== 0) {
        missing += 1
        console.error(`MISSING ${runtime}: ${binary}`)
        continue
      }
      const version = await spawnWithTimeout('sh', ['-c', `${binary} --version 2>/dev/null | head -1`], 20_000, doctorEnv)
      console.log(`${runtime} (${binary}): ${found.output.trim()} · ${version.output.trim() || 'unknown version'}`)
    }
    if (missing > 0) process.exitCode = 1
    return
  }
  const acceptanceEnv = process.env.BEECODEAI_ACCEPTANCE_ENV_FILE ?? join(homedir(), '.beecodeai-ci', 'acceptance.env')
  if (!existsSync(acceptanceEnv)) {
    throw new Error(`acceptance env not found: ${acceptanceEnv} (run: set -a; . ${acceptanceEnv}; set +a)`)
  }
  const probe = await spawnWithTimeout('sudo', ['-n', 'true'], 10_000, process.env)
  if (probe.exitCode !== 0) throw new Error('passwordless sudo is required to start verifier units')

  // systemd 的 ExecStart 只接受绝对路径；bun 在 CI 主机上走 mise shim。
  const bunPath = process.env.BUN_PATH ?? execFileSync('sh', ['-c', 'command -v bun'], { encoding: 'utf8' }).trim()
  // preflight 与验证器子进程都用产品同一条登录环境 PATH：不能用 workflow 的原始 PATH
  // （非交互 shell 看不到 ~/.kimi-code/bin、~/.mimocode/bin 这类厂商目录）。
  const runtimePath = await resolveRuntimePath({ bunPath })
  const baseEnv = { ...process.env, BUN_PATH: bunPath, PATH: runtimePath }
  const verifiers = selectVerifiers(options.only)
  for (const entry of KNOWN_FAILING) {
    if (options.only && !options.only.includes(entry.id)) continue
    console.error(`KNOWN-FAIL ${entry.id}: ${entry.reason}`)
  }
  const results = await runMatrix(verifiers, {
    baseEnv,
    run: (args, timeoutMs, env) => spawnWithTimeout('sudo', ['-n', ...args], timeoutMs, env),
  })
  const summary = summarise(results)
  for (const line of summary.lines) (summary.ok ? console.log : console.error)(line)
  if (!summary.ok) process.exitCode = 1
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((failure) => {
    console.error('FAIL: ' + (failure instanceof Error ? failure.message : String(failure)))
    process.exitCode = 2
  })
}
