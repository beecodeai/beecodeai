#!/usr/bin/env bun
/**
 * 编程引擎升级兼容性检测。
 *
 * SOP 是唯一真源：同目录 `README.md`。本文件只做编排，判据在 `lib.mjs`。
 *
 * 职责边界：只检测和报告，**不修代码、不提 PR**。发现的问题由执行 Agent 按 SOP
 * 给每个引擎开独立修复任务。
 *
 * 隔离：每次运行有自己的 HOME（`--home`，缺省临时目录）。安装、读版本、L2 全部
 * 用这个 HOME；产品前缀 `~/.local` 一个字节都不碰——把新引擎装进正在运行的产品
 * 前缀会让旧宿主与新 bootstrap 协议不匹配，会话工具通道会当场失效。
 *
 * 跨模块边界：引擎清单、版本来源、安装命令都属 daemon，只通过
 * `daemon/scripts/engine-compat-support.mjs` 子进程取值（禁止 import daemon 源码）。
 *
 * 用法：bun deploy/engine-compat/run.mjs --env-file=<abs> [options]
 * 退出码：0 全通过（含 skipped）/ 1 有失败、环境不可用、仅探测或未完成核实 / 2 用法或环境错误。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  engineStatus,
  installCliArgs,
  isPassing,
  l2JsonReportPath,
  mergeVerification,
  parseArgs,
  renderMarkdown,
  runtimeTestDir,
  selectEngines,
  shanghaiDate,
  skipReason,
  UsageError,
  versionMismatchReason,
} from './lib.mjs'
import {
  isolationEnv,
  lastJson,
  resolveInstalledBinary,
  run,
  runPool,
  stripAnsi,
  tail,
} from './proc.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '../..')
const daemonDir = join(repoRoot, 'daemon')
// 测试可以指向假清单/假版本源，避免单测依赖 registry；生产默认走 daemon 的 CLI。
const supportCli =
  process.env.ENGINE_COMPAT_SUPPORT_CLI ?? join(daemonDir, 'scripts/engine-compat-support.mjs')
const l2Cli = join(repoRoot, 'deploy/acceptance/bin/beecodeai-runtime-test.mjs')
const dshProbe = join(daemonDir, 'scripts/verify-deepseekharness-latest.ts')

/** 当前阶段：脚本崩溃时必须能说清崩在哪一步，而不是只丢一个栈。 */
let stage = '参数解析'
const setStage = (next) => {
  stage = next
}

function message(error) {
  return error instanceof Error ? error.message : String(error)
}

async function listEngines() {
  const result = await run(`bun ${JSON.stringify(supportCli)} engines`, { cwd: daemonDir })
  if (result.code !== 0) throw new Error(`读取引擎清单失败: ${tail(result.stderr)}`)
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
  if (result.code !== 0) throw new Error(`探测版本失败: ${tail(result.stderr)}`)
  return lastJson(result.stdout).versions
}

async function installCommandFor(engine, kind, version) {
  const args = installCliArgs(kind, process.platform, engine, version)
  const result = await run(
    `bun ${JSON.stringify(supportCli)} ${args.map((value) => JSON.stringify(value)).join(' ')}`,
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
async function installAndReadVersion(record, options) {
  const version = record.kind === 'npm' ? record.latestVersion : undefined
  const command = await installCommandFor(record.engine, record.kind, version)
  const install = await run(command, {
    // 在隔离 HOME 里执行安装：仓库根的 .mise.toml 会让 mise 去读原 HOME 的全局配置，
    // 在隔离 HOME 下该配置未受信，安装会被 mise 以 exit 1 判失败（二进制其实装上了）。
    cwd: options.home,
    env: isolationEnv(options.home),
    timeoutMs: 20 * 60_000,
  })
  if (install.code !== 0) {
    return `安装失败（exit ${install.code}）: ${tail(stripAnsi(install.stderr))}`
  }
  const binary = await resolveInstalledBinary(options.home, record.command)
  if (!binary) return `安装后在隔离 HOME 里找不到 ${record.command} 可执行文件`
  const readVersion = await run(`"${binary}" --version`, {
    cwd: repoRoot,
    env: isolationEnv(options.home),
  })
  if (readVersion.code !== 0) {
    return `${binary} --version 失败（exit ${readVersion.code}）: ${tail(stripAnsi(readVersion.stderr))}`
  }
  const installed = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(readVersion.stdout)
  if (!installed) return `${binary} --version 没有版本号: ${tail(stripAnsi(readVersion.stdout))}`
  record.installedVersion = installed[0]
  return undefined
}

async function runUnitTests(engine) {
  const result = await run(`bunx --bun vitest run tests/runtime/${runtimeTestDir(engine)}`, {
    cwd: daemonDir,
    timeoutMs: 20 * 60_000,
  })
  const match = /Tests\s+(\d+) passed(?:\s*\|\s*(\d+) failed)?/.exec(result.stdout)
  return {
    status: result.code === 0 ? 'passed' : 'failed',
    exitCode: result.code,
    summary: match ? match[0] : tail(result.stdout, 8),
    // 只保留尾部的断言失败现场，避免把整份测试输出塞进报告。
    failure: result.code === 0 ? undefined : tail(stripAnsi(`${result.stderr}\n${result.stdout}`), 30),
  }
}

/**
 * 读 L2 的结构化报告：stdout 里只有 markdown 路径，JSON 在同目录。
 *
 * 读不到/不是 JSON 时返回 undefined，调用方按「没有报告」用退出码兜底；
 * 不能把 markdown 当 JSON 解析，也不能猜字段。
 */
export async function readL2Report(stdout) {
  const jsonPath = l2JsonReportPath(stdout)
  if (!jsonPath) return undefined
  try {
    return JSON.parse(await readFile(jsonPath, 'utf8'))
  } catch {
    return undefined
  }
}

/** 安装与 L2 串行：两者都会写隔离前缀（daemon 发现引擎缺失时会自己装）。 */
let heavyChain = Promise.resolve()
function withHeavyLock(work) {
  const next = heavyChain.then(work, work)
  heavyChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

async function runL2(engine, options, commands) {
  const binDirs = new Set([join(options.home, '.local', 'bin')])
  for (const command of commands) {
    const binary = await resolveInstalledBinary(options.home, command)
    if (binary) binDirs.add(dirname(binary))
  }
  const env = isolationEnv(options.home)
  env.PATH = [...binDirs, ...(env.PATH ?? '').split(':')].join(':')
  const result = await run(
    [
      'node',
      JSON.stringify(l2Cli),
      'run --local',
      `--runtime=${engine}`,
      '--profile=quick',
      `--env-file=${options.envFile}`,
      `--acceptance-env-file=${options.envFile}`,
    ].join(' '),
    { cwd: repoRoot, env, timeoutMs: 40 * 60_000 },
  )
  // 真实报告是文件：CLI 只打印 `Report: <markdown>`，stdout 末尾没有 JSON。
  // 机器要读的是同目录的 report.json，不是 markdown。
  const reportPath = /^Report: (.+)$/m.exec(result.stdout)?.[1]?.trim()
  const report = await readL2Report(result.stdout)
  // 退出码 3 = 环境不可用/输入无效（setup 阶段就失败），不是引擎不兼容。
  const status =
    report?.status ?? (result.code === 0 ? 'passed' : result.code === 3 ? 'unavailable' : 'failed')
  return {
    status,
    exitCode: result.code,
    reportPath,
    setupStatus: report?.setup?.status,
    // daemon 实际解析到的版本（verifier 从 computer/runtime-info 取）。
    testedVersion: report?.target?.runtimeVersion,
    failure:
      status === 'passed'
        ? undefined
        : (report?.setup?.error ??
          // 失败原因在 stderr 末尾；stdout 放前面，避免数据库日志把真正的错误盖住。
          `${tail(stripAnsi(result.stdout), 8)}\n${tail(stripAnsi(result.stderr), 20)}`),
  }
}

async function runProbe(engine) {
  if (engine !== 'deepseekharness') return undefined
  const result = await run(`bun ${JSON.stringify(dshProbe)}`, { cwd: daemonDir, timeoutMs: 20 * 60_000 })
  const jsonMatch = /\{"runtime":"deepseekharness"[\s\S]*\}\s*$/.exec(result.stdout)
  let parsed
  try {
    parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : undefined
  } catch {
    parsed = undefined
  }
  return {
    status: result.code === 0 ? 'passed' : 'failed',
    exitCode: result.code,
    toolCount: parsed?.toolCount,
    failure: result.code === 0 ? undefined : tail(stripAnsi(`${result.stderr}\n${result.stdout}`), 30),
  }
}

async function checkEngine(engine, probed, options, commands) {
  const startedAt = Date.now()
  const record = {
    engine,
    command: probed.command,
    kind: probed.kind,
    latestVersion: probed.version,
    action: 'tested',
  }
  if (probed.error) {
    record.error = `版本探测失败: ${probed.error}`
    return { ...record, durationMs: Date.now() - startedAt }
  }
  if (options.install) {
    const error = await withHeavyLock(() => installAndReadVersion(record, options))
    if (error) {
      record.error = error
      return { ...record, durationMs: Date.now() - startedAt }
    }
  }
  if (options.skipTests) {
    record.action = 'probed'
    return { ...record, durationMs: Date.now() - startedAt }
  }

  record.unitTests = await runUnitTests(engine)
  record.l2 = await withHeavyLock(async () => {
    // 本轮环境已确认不可用（setup 阶段失败）时不再让后面每个引擎各付一次产品构建：
    // 环境是共享的，重复失败不会变成引擎结论。
    if (options.l2EnvironmentFailure) {
      return {
        status: 'unavailable',
        failure: `本轮 L2 环境已确认不可用，未单独重跑：${options.l2EnvironmentFailure}`,
        skippedByEnvironmentBreaker: true,
      }
    }
    const l2 = await runL2(engine, options, commands)
    if (l2.status === 'unavailable' || l2.status === 'invalid') {
      options.l2EnvironmentFailure = l2.failure ?? l2.status
    }
    return l2
  })
  record.probe = await runProbe(engine)

  // 版本一致性：L2 报告里的 runtimeVersion 是 daemon 实际用的版本；必须等于本轮装到的
  // 版本。脚本类安装器可能装到比 registry 探测更新的版本（qwen 实测 0.29.10 vs 0.30.0），
  // 所以基准用 installedVersion，另记一条 versionDrift 供人工判断。
  record.versionDrift =
    record.installedVersion !== undefined &&
    record.latestVersion !== undefined &&
    record.installedVersion !== record.latestVersion
      ? `安装器实际装到 ${record.installedVersion}，registry 探测 ${record.latestVersion}`
      : undefined
  const expectedVersion = record.installedVersion ?? record.latestVersion
  record.versionMismatch = versionMismatchReason(record.l2.testedVersion, expectedVersion)
  return { ...record, durationMs: Date.now() - startedAt }
}

async function loadState(statePath) {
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
      reason: `读不到上一实例状态（${message(error)}）`,
    }
  }
}

async function loadNotes(notesPath) {
  if (!notesPath) return {}
  const parsed = JSON.parse(await readFile(notesPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError('--notes 必须是 { "<engine>": { risks, pendingVerifications, fixTaskIds } }')
  }
  for (const [engine, note] of Object.entries(parsed)) {
    if (!note || typeof note !== 'object') throw new UsageError(`--notes 的 ${engine} 不是对象`)
    for (const key of ['risks', 'pendingVerifications']) {
      if (note[key] !== undefined && !Array.isArray(note[key])) {
        throw new UsageError(`--notes 的 ${engine}.${key} 必须是数组`)
      }
    }
    if (note.fixTaskIds !== undefined && !Array.isArray(note.fixTaskIds)) {
      throw new UsageError(`--notes 的 ${engine}.fixTaskIds 必须是数组`)
    }
  }
  return parsed
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const { state, reason } = await loadState(options.statePath)
  setStage('读人工核实输入')
  const notes = await loadNotes(options.notesPath)

  setStage('准备隔离 HOME')
  // 相对路径按调用方的当前目录解析，SOP 里的示例就是相对路径。
  options.reportDir = options.reportDir === undefined ? undefined : resolve(options.reportDir)
  options.home = options.home === undefined ? undefined : resolve(options.home)
  const createdHome = options.home === undefined
  options.home = options.home ?? (await mkdtemp(join(tmpdir(), 'engine-compat-')))
  await mkdir(join(options.home, '.local'), { recursive: true })

  try {
    setStage('读取引擎清单')
    const available = await listEngines()
    options.engines = selectEngines(options.requestedEngines, available)
    const commands = available.map((entry) => entry.command)
    const kinds = new Map(available.map((entry) => [entry.id, entry.kind]))
    const commandOf = new Map(available.map((entry) => [entry.id, entry.command]))
    const daemonSha = await daemonRevision()
    const date = shanghaiDate()

    console.log(
      `[engine-compat] 检测 ${options.engines.length} 个引擎（${reason ?? '沿用上一实例状态'}），` +
        `隔离 HOME ${options.home}`,
    )

    setStage('探测最新版本')
    const probed = await probeVersions(options.engines)
    const latest = new Map(
      options.engines.map((engine) => [
        engine,
        {
          ...(probed[engine] ?? {}),
          command: commandOf.get(engine),
          kind: kinds.get(engine),
        },
      ]),
    )

    setStage('安装与测试')
    const records = await runPool(options.engines, options.concurrency, async (engine) => {
      const entry = latest.get(engine)
      const skip = skipReason(state, engine, entry?.version, options)
      const previous = state.engines?.[engine]
      if (skip === 'ok') {
        const merged = mergeVerification(previous, notes[engine])
        // 跳过时人工结论仍要生效：--notes 里的 risks 没给就沿用上一实例，
        // 否则「跳过」会把上一轮的风险表悄悄清空。
        if (notes[engine]?.risks === undefined) merged.risks = previous?.risks ?? []
        const skipped = {
          engine,
          command: entry.command,
          kind: entry.kind,
          latestVersion: entry.version,
          action: 'skipped',
          skipReason: '版本与上次相同且已审阅通过',
          ...merged,
          durationMs: 0,
        }
        return { ...skipped, status: engineStatus(skipped) }
      }
      let record
      try {
        record = await checkEngine(engine, entry, options, commands)
      } catch (error) {
        // 单个引擎的未预期异常不能带崩整轮：记该引擎失败，其余继续。
        record = {
          engine,
          command: entry.command,
          kind: entry.kind,
          latestVersion: entry.version,
          action: 'tested',
          error: `未处理异常: ${message(error)}`,
        }
      }
      if (skip) record.skipReason = `未跳过：${skip}`
      const merged = mergeVerification(previous, notes[engine])
      const withVerification = { ...record, ...merged }
      return {
        ...withVerification,
        status: engineStatus(withVerification),
        previousVersion: previous?.version,
      }
    })

    // 状态：只有真正通过（含人工核实完成）的引擎才推进；失败/环境不可用/未核实
    // 都保留原样，保证下一轮不会因为「版本相同」被错误跳过。
    const now = new Date().toISOString()
    const nextState = {
      schemaVersion: 2,
      updatedAt: now,
      timeZone: 'Asia/Shanghai',
      engines: { ...state.engines },
    }
    for (const record of records) {
      // probed 没有验证，不写状态：--skip-tests 是调试模式，不能覆盖上一轮的真实结论。
      if (record.action === 'probed') continue
      const previous = state.engines?.[record.engine]
      const skipped = record.action === 'skipped'
      nextState.engines[record.engine] = {
        // 跳过的轮次没有重新测试，保留上次的状态字段（testedAt / platform 等）。
        ...(skipped ? previous : {}),
        // version 是 registry 探测值（给报告看）；installedVersion 才是增量基准。
        version: skipped ? previous?.version : record.latestVersion,
        installedVersion: skipped
          ? previous?.installedVersion
          : (record.installedVersion ?? null),
        status: record.status,
        ...(skipped ? {} : { testedAt: now, platform: process.platform }),
        reviewedTo: options.reviewed.get(record.engine) ?? previous?.reviewedTo ?? null,
        pendingVerifications: record.pendingVerifications ?? [],
        pendingRounds: record.pendingRounds ?? 0,
        fixTaskIds: record.fixTaskIds ?? [],
        risks: record.risks ?? [],
      }
    }

    const report = {
      schemaVersion: 2,
      date,
      timeZone: 'Asia/Shanghai',
      platform: process.platform,
      arch: process.arch,
      daemonSha,
      home: options.home,
      installPrefix: join(options.home, '.local'),
      engines: records,
    }

    setStage('写报告')
    const reportDir =
      options.reportDir ??
      join(repoRoot, 'tmp/engine-compat', `${date}-${new Date().toISOString().slice(11, 19).replaceAll(':', '')}`)
    await mkdir(reportDir, { recursive: true })
    await writeFile(
      join(reportDir, 'report.json'),
      `${JSON.stringify(report, null, 2)}\n`,
      'utf8',
    )
    await writeFile(join(reportDir, 'report.md'), renderMarkdown(report), 'utf8')
    // 只有 probed 的轮次没有验证任何东西：不写状态，避免把上一轮的真实结论
    // 换成一份「什么都没测」的快照。
    if (records.some((record) => record.action !== 'probed')) {
      await writeFile(
        join(reportDir, 'state.json'),
        `${JSON.stringify(nextState, null, 2)}\n`,
        'utf8',
      )
    }

    console.log(renderMarkdown(report))
    console.log(`[engine-compat] 报告目录: ${reportDir}`)

    process.exitCode = records.some((record) => !isPassing(record.status)) ? 1 : 0
  } finally {
    // 默认清掉隔离 HOME：里面只有本次装的引擎，留着只会占盘。
    if (createdHome && !options.keepHome) {
      await rm(options.home, { recursive: true, force: true })
    }
  }
}

if (import.meta.main) {
  try {
    await main()
  } catch (error) {
    console.error(`[engine-compat] 失败于「${stage}」: ${message(error)}`)
    process.exitCode = 2
  }
}
