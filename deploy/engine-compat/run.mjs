#!/usr/bin/env bun
/**
 * 编程引擎升级兼容性检测。
 *
 * SOP 是唯一真源：同目录 `README.md`。本脚本只实现 SOP 里的判定和编排，
 * 不承载业务解释——要改流程先改 SOP。
 *
 * 职责边界：本脚本只检测和报告，**不修代码、不提 PR**。发现的问题由执行 Agent
 * 按 SOP 给每个引擎开独立修复任务。
 *
 * 跨模块边界：引擎清单、版本来源、安装命令都属 daemon，只通过
 * `daemon/scripts/engine-compat-support.mjs` 子进程取值（禁止 import daemon 源码）。
 *
 * 用法：bun deploy/engine-compat/run.mjs --env-file=<abs> [options]
 * 退出码：0 全通过（含 skipped）/ 1 有失败或未完成核实 / 2 用法或环境错误。
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const daemonDir = join(repoRoot, 'daemon')
const supportCli = join(daemonDir, 'scripts/engine-compat-support.mjs')
const l2Cli = join(repoRoot, 'deploy/acceptance/bin/beecodeai-runtime-test.mjs')
const dshProbe = join(daemonDir, 'scripts/verify-deepseekharness-latest.ts')

const usage = `用法: bun deploy/engine-compat/run.mjs --env-file=<abs> [options]

  --env-file=<abs>        验收 provider 配置（必填；同时作为 L2 的 --env-file 与 --acceptance-env-file）
  --engines=all|a,b       只测指定引擎，默认 all
  --state=<path>          上一实例的 state.json；缺省 = 全量重测
  --report-dir=<dir>      报告输出目录，默认 tmp/engine-compat/<runId>
  --reviewed=a=1.2.3,..   记录「更新日志已审阅到该版本」的引擎，写回 state
  --force                 忽略增量，全部重测
  --no-install            跳过安装，只验证当前已解析到的版本
  --concurrency=<n>       引擎间并发，默认 3
  --skip-tests            只探版本，不跑测试（调试用）`

function fail(message) {
  console.error(message)
  process.exit(2)
}

/** 跑一条命令；不抛错，把退出码与输出交回调用方判定。 */
export function run(command, { cwd = repoRoot, env = process.env, timeoutMs = 15 * 60_000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn('bash', ['-lc', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolvePromise({ code: 127, stdout, stderr: `${stderr}\n${error.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code: code ?? 127, stdout, stderr })
    })
  })
}

function tail(text, lines = 20) {
  return text.trimEnd().split('\n').slice(-lines).join('\n')
}

/** 取子进程 CLI 最后一行 JSON：daemon 侧的日志前缀不会污染解析。 */
function lastJson(stdout) {
  const line = stdout.trimEnd().split('\n').filter(Boolean).at(-1)
  if (!line) throw new Error('daemon 侧没有输出')
  return JSON.parse(line)
}

export function parseArgs(argv) {
  const values = new Map()
  const flags = new Set()
  for (const argument of argv) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argument)
    if (!match) fail(`未知参数: ${argument}\n\n${usage}`)
    const [, name, value] = match
    if (value === undefined) flags.add(name)
    else if (values.has(name)) fail(`--${name} 只能指定一次`)
    else values.set(name, value)
  }
  const known = new Set([
    'env-file',
    'engines',
    'state',
    'report-dir',
    'reviewed',
    'force',
    'no-install',
    'concurrency',
    'skip-tests',
  ])
  for (const name of [...values.keys(), ...flags]) {
    if (!known.has(name)) fail(`未知参数: --${name}\n\n${usage}`)
  }
  const envFile = values.get('env-file')
  if (!envFile || !envFile.startsWith('/')) fail(`--env-file 必须是绝对路径\n\n${usage}`)
  const reviewed = new Map()
  for (const pair of (values.get('reviewed') ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)) {
    const [id, version] = pair.split('=')
    if (!id || !version) fail(`--reviewed 格式应为 <引擎>=<版本>: ${pair}`)
    reviewed.set(id, version)
  }
  const concurrency = Number(values.get('concurrency') ?? '3')
  if (!Number.isInteger(concurrency) || concurrency < 1) fail('--concurrency 必须是正整数')
  return {
    envFile,
    requestedEngines: values.get('engines') ?? 'all',
    statePath: values.get('state'),
    reportDir:
      values.get('report-dir') ??
      join(repoRoot, 'tmp/engine-compat', new Date().toISOString().replaceAll(':', '-')),
    reviewed,
    force: flags.has('force'),
    install: !flags.has('no-install'),
    skipTests: flags.has('skip-tests'),
    concurrency,
  }
}

/** 引擎清单只有一个属主（daemon）；这里只解析选择项并校验。 */
export function selectEngines(requested, available) {
  const engines =
    requested === 'all'
      ? available.map((entry) => entry.id)
      : requested
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
  for (const id of engines) {
    if (!available.some((entry) => entry.id === id)) {
      fail(`未知引擎: ${id}（可用: ${available.map((entry) => entry.id).join(',')}）`)
    }
  }
  return engines
}

const semverPattern = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/

async function listEngines() {
  const result = await run(`bun ${JSON.stringify(supportCli)} engines`, { cwd: daemonDir })
  if (result.code !== 0) fail(`读取引擎清单失败: ${tail(result.stderr)}`)
  return lastJson(result.stdout).engines
}

/**
 * 探版本：只读 registry，不安装。
 *
 * 每天先付一次安装成本没有意义——版本没变就不该装。这一步顺带回答
 * 「用户今天会装到哪个版本」。
 */
async function probeVersions(engines) {
  const result = await run(
    `bun ${JSON.stringify(supportCli)} versions ${engines.map((id) => JSON.stringify(id)).join(' ')}`,
    { cwd: daemonDir },
  )
  if (result.code !== 0) fail(`探测版本失败: ${tail(result.stderr)}`)
  return lastJson(result.stdout).versions
}

async function installCommandFor(engine, version) {
  const result = await run(
    `bun ${JSON.stringify(supportCli)} install ${process.platform} ${JSON.stringify(engine)} ${JSON.stringify(version)}`,
    { cwd: daemonDir },
  )
  if (result.code !== 0) throw new Error(tail(result.stderr))
  return lastJson(result.stdout).command
}

async function daemonRevision() {
  const result = await run('git rev-parse HEAD && git status --porcelain', { cwd: repoRoot })
  const [sha, ...rest] = result.stdout.trimEnd().split('\n')
  return rest.length > 0 ? `${sha}-dirty` : sha
}

/** 安装最新版并读回真实版本：安装本身也验证「用户今天能不能装上」。 */
async function installAndReadVersion(engine, version, command) {
  const install = await run(await installCommandFor(engine, version))
  if (install.code !== 0) {
    return { error: `安装失败（exit ${install.code}）: ${tail(install.stderr)}` }
  }
  const binary = join(process.env.HOME ?? '', '.local/bin', command)
  const readVersion = await run(`"${binary}" --version`)
  if (readVersion.code !== 0) {
    return {
      error: `${binary} --version 失败（exit ${readVersion.code}）: ${tail(readVersion.stderr)}`,
    }
  }
  const installed = semverPattern.exec(readVersion.stdout)
  if (!installed) return { error: `${binary} --version 没有版本号: ${tail(readVersion.stdout)}` }
  return { version: installed[0] }
}

/** MiMo 的运行时测试目录是 mimo，其余与 Runtime 类型同名。 */
export function runtimeTestDir(engine) {
  return engine === 'mimocode' ? 'mimo' : engine
}

async function runUnitTests(engine) {
  const result = await run(`bunx --bun vitest run tests/runtime/${runtimeTestDir(engine)}`, {
    cwd: daemonDir,
  })
  const match = /Tests\s+(\d+) passed(?:\s*\|\s*(\d+) failed)?/.exec(result.stdout)
  return {
    passed: result.code === 0,
    exitCode: result.code,
    summary: match ? match[0] : tail(result.stdout, 8),
    // 只保留尾部的断言失败现场，避免把整份测试输出塞进报告。
    failure: result.code === 0 ? undefined : tail(result.stderr || result.stdout, 30),
  }
}

async function runL2(engine, envFile) {
  const result = await run(
    [
      'node',
      JSON.stringify(l2Cli),
      'run --local',
      `--runtime=${engine}`,
      '--profile=quick',
      `--env-file=${envFile}`,
      `--acceptance-env-file=${envFile}`,
    ].join(' '),
    { cwd: repoRoot },
  )
  const reportMatch = /\{"target":[\s\S]*\}\s*$/.exec(result.stdout)
  let report
  try {
    report = reportMatch ? JSON.parse(reportMatch[0]) : undefined
  } catch {
    report = undefined
  }
  return {
    passed: result.code === 0,
    exitCode: result.code,
    // 报告里的 runtimeVersion 是 daemon 实际解析到的版本；与探测版本不一致时
    // 不能声称测过最新版（见 SOP「版本一致性」）。
    testedVersion: report?.target?.runtimeVersion,
    scenarios: (report?.scenarios ?? []).map((scenario) => ({
      name: scenario.name,
      status: scenario.status,
    })),
    failure: result.code === 0 ? undefined : tail(result.stderr || result.stdout, 30),
  }
}

async function runProbe(engine) {
  if (engine !== 'deepseekharness') return undefined
  const result = await run(`bun ${JSON.stringify(dshProbe)}`, { cwd: daemonDir })
  const jsonMatch = /\{"runtime":"deepseekharness"[\s\S]*\}\s*$/.exec(result.stdout)
  let parsed
  try {
    parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : undefined
  } catch {
    parsed = undefined
  }
  return {
    passed: result.code === 0,
    exitCode: result.code,
    toolCount: parsed?.toolCount,
    tools: parsed?.tools,
    failure: result.code === 0 ? undefined : tail(result.stderr || result.stdout, 30),
  }
}

/** 返回 'ok'（可跳过）或不能跳过时的原因。 */
export function skipReason(state, engine, latest, options) {
  if (options.force) return undefined
  const previous = state.engines?.[engine]
  if (!previous || !latest) return undefined
  if (previous.version !== latest) return undefined
  if (previous.status !== 'passed') return '上次未通过'
  // --reviewed 是本次审阅的结论，与上一实例的水位取并集；否则「审阅完才能跳过」
  // 会永远晚一轮生效。
  const reviewedTo = options.reviewed?.get(engine) ?? previous.reviewedTo
  if (reviewedTo !== latest) return '更新日志未审阅到该版本'
  if ((previous.pendingVerifications ?? []).length > 0) return '有未完成的核实项'
  return 'ok'
}

export async function loadState(statePath) {
  if (!statePath) return { state: { engines: {} }, reason: '未提供上一实例状态' }
  try {
    const parsed = JSON.parse(await readFile(statePath, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || typeof parsed.engines !== 'object') {
      return { state: { engines: {} }, reason: '状态文件格式无效' }
    }
    return { state: parsed }
  } catch (error) {
    return {
      state: { engines: {} },
      reason: `读不到上一实例状态（${error instanceof Error ? error.message : String(error)}）`,
    }
  }
}

async function checkEngine(engine, probed, options) {
  const startedAt = Date.now()
  const record = {
    engine,
    command: probed.command,
    latestVersion: probed.version,
    action: 'tested',
  }
  if (probed.error) {
    return {
      ...record,
      status: 'failed',
      error: `版本探测失败: ${probed.error}`,
      durationMs: Date.now() - startedAt,
    }
  }
  if (options.install) {
    const installed = await installAndReadVersion(engine, probed.version, probed.command)
    if (installed.error) {
      return { ...record, status: 'failed', error: installed.error, durationMs: Date.now() - startedAt }
    }
    record.installedVersion = installed.version
  }
  if (options.skipTests) return { ...record, status: 'passed', durationMs: Date.now() - startedAt }

  record.unitTests = await runUnitTests(engine)
  record.l2 = await runL2(engine, options.envFile)
  record.probe = await runProbe(engine)

  // 版本一致性：daemon 实际解析到的版本必须就是我们探到的最新版，否则这轮
  // 测的不是最新版，不能算通过。
  const mismatched =
    record.l2.testedVersion !== undefined && record.l2.testedVersion !== record.latestVersion
  record.versionMismatch = mismatched
    ? `L2 实际测试版本 ${record.l2.testedVersion}，探测最新版 ${record.latestVersion}`
    : undefined

  const failed =
    !record.unitTests.passed || !record.l2.passed || record.probe?.passed === false || mismatched
  record.status = failed ? 'failed' : 'passed'
  return { ...record, durationMs: Date.now() - startedAt }
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        results[index] = await worker(items[index])
      }
    }),
  )
  return results
}

export function renderMarkdown(report) {
  const lines = [
    `# 编程引擎兼容性检测 · ${report.date}`,
    '',
    `平台 ${report.platform} · daemon ${report.daemonSha}`,
    '',
    '| 引擎 | 最新版 | 结果 | 单测 | L2 | 专项 | 说明 |',
    '|---|---|---|---|---|---|---|',
  ]
  for (const record of report.engines) {
    const note =
      record.action === 'skipped'
        ? `跳过（${record.skipReason}）`
        : (record.error ?? record.versionMismatch ?? record.skipReason ?? '')
    lines.push(
      `| ${record.engine} | ${record.latestVersion ?? '未知'} | ${record.status} | ` +
        `${record.unitTests ? (record.unitTests.passed ? '通过' : '失败') : '—'} | ` +
        `${record.l2 ? (record.l2.passed ? '通过' : '失败') : '—'} | ` +
        `${record.probe ? (record.probe.passed ? '通过' : '失败') : '—'} | ${note} |`,
    )
  }
  const failures = report.engines.filter((record) => record.status === 'failed')
  lines.push(
    '',
    failures.length === 0
      ? '结论：本轮全部通过（含跳过）。'
      : `结论：${failures.length} 个引擎需要修复，按 SOP 分引擎开独立任务：${failures
          .map((record) => record.engine)
          .join('、')}。`,
  )
  return `${lines.join('\n')}\n`
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const available = await listEngines()
  options.engines = selectEngines(options.requestedEngines, available)

  const { state, reason } = await loadState(options.statePath)
  const daemonSha = await daemonRevision()
  const date = new Date().toISOString().slice(0, 10)

  console.log(
    `[engine-compat] 检测 ${options.engines.length} 个引擎（${reason ?? '沿用上一实例状态'}）`,
  )

  const probed = await probeVersions(options.engines)
  const commands = new Map(available.map((entry) => [entry.id, entry.command]))
  const latest = new Map(
    options.engines.map((engine) => [
      engine,
      { ...(probed[engine] ?? {}), command: commands.get(engine) },
    ]),
  )

  const records = await runPool(options.engines, options.concurrency, async (engine) => {
    const entry = latest.get(engine)
    const skip = skipReason(state, engine, entry?.version, options)
    if (skip === 'ok') {
      return {
        engine,
        command: entry.command,
        latestVersion: entry.version,
        action: 'skipped',
        status: 'passed',
        skipReason: '版本与上次相同且已审阅通过',
        durationMs: 0,
      }
    }
    const record = await checkEngine(engine, entry, options)
    if (skip) record.skipReason = `未跳过：${skip}`
    return record
  })

  const engines = records.map((record) => ({
    ...record,
    previousVersion: state.engines?.[record.engine]?.version,
  }))

  // 状态：只有通过的引擎才推进；失败/未审阅的保留原值，保证下一轮不会因为
  // 「版本相同」被错误跳过。
  const nextState = {
    schemaVersion: 1,
    updatedAt: new Date().toISOString(),
    engines: { ...state.engines },
  }
  for (const record of engines) {
    if (record.status !== 'passed') continue
    nextState.engines[record.engine] = {
      version: record.latestVersion,
      status: 'passed',
      testedAt: new Date().toISOString(),
      platform: process.platform,
      // 只有执行 Agent 明确审阅过更新日志（--reviewed）才推进审阅水位：
      // 自动测试通过不等于风险已核实，否则下一轮会跳过没读过日志的版本。
      reviewedTo: options.reviewed.get(record.engine) ?? state.engines?.[record.engine]?.reviewedTo ?? null,
      pendingVerifications: [],
    }
  }

  const report = {
    schemaVersion: 1,
    date,
    platform: process.platform,
    arch: process.arch,
    daemonSha,
    engines,
  }

  await mkdir(options.reportDir, { recursive: true })
  await writeFile(
    join(options.reportDir, 'report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  )
  await writeFile(join(options.reportDir, 'report.md'), renderMarkdown(report), 'utf8')
  await writeFile(
    join(options.reportDir, 'state.json'),
    `${JSON.stringify(nextState, null, 2)}\n`,
    'utf8',
  )

  console.log(renderMarkdown(report))
  console.log(`[engine-compat] 报告目录: ${options.reportDir}`)

  process.exitCode = engines.some((record) => record.status !== 'passed') ? 1 : 0
}

if (import.meta.main) await main()
