#!/usr/bin/env node
// Full-gate test metrics collection: runs each module's package.json `check` chain
// (or the deploy test entrypoints), records per-phase timings and per-test records,
// then renders a report. See docs/development.md "测试指标".
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const MODULES = ['daemon', 'server', 'webapp', 'deploy']

/** Deploy has no package.json `check`; keep the documented entrypoints in one place. */
export const DEPLOY_PHASES = [
  {
    module: 'deploy',
    name: 'tests',
    // 顶层 glob 只覆盖一层目录，libbun/ 与 meilisearch-android/ 的子目录测试一直没被跑到（45763 盘点）。
    command:
      'node --test deploy/*.test.mjs deploy/ci/*.test.mjs deploy/libbun/*.test.mjs deploy/meilisearch-android/*.test.mjs deploy/acceptance/tests/*.test.mjs',
  },
  { module: 'deploy', name: 'rpc-contract', command: 'node deploy/check-rpc-contract.mjs' },
  { module: 'deploy', name: 'provision', command: 'bash deploy/provision/tests/run.sh' },
]

/**
 * 夜间专属阶段：浏览器 e2e、真实模型验收与「有文件没入口」的测试组（45763 盘点）。
 * 不进各模块的 `check`：本地 `npm run check` 要保持快，PR 门禁 3 分钟预算也不能吃这块。
 * 这些阶段排在所有模块 `check` 之后（plan = 模块阶段 + 夜间阶段）；
 * 夜间阶段内部顺序有意义：webapp:e2e 先构建 dist，后面的 st9 helper 测试读同一份 dist。
 */
export const ACCEPTANCE_ENV_FILE =
  process.env.BEECODEAI_ACCEPTANCE_ENV_FILE ??
  path.join(os.homedir(), '.beecodeai-ci', 'acceptance.env')

export const NIGHTLY_PHASES = [
  { module: 'webapp', name: 'e2e', command: 'npm run test:e2e', cwd: 'webapp' },
  {
    module: 'webapp',
    name: 'e2e-unit',
    command:
      'node --test tests/e2e/process-tree.test.mjs tests/e2e/system-boundaries.test.mjs tests/e2e/run-real-environment-e2e.test.mjs scripts/appium-ios/*.test.mjs scripts/playwright-android/st9-real-device-ui.test.mjs',
    cwd: 'webapp',
  },
  {
    module: 'webapp',
    name: 'acceptance-concurrent',
    command: 'npm run test:acceptance:local:concurrent',
    cwd: 'webapp',
  },
  {
    // 真实模型验收：依赖外部 provider，抖动不代表产品回归，失败只进报告不阻断门禁。
    module: 'webapp',
    name: 'acceptance-env',
    command: 'npm run acceptance:webapp-e2e -- --acceptance-env-file=' + ACCEPTANCE_ENV_FILE,
    cwd: 'webapp',
    reportOnly: true,
    requiredFiles: [ACCEPTANCE_ENV_FILE],
  },
  {
    module: 'daemon',
    name: 'desktop-format',
    command: 'npm run format:check',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'desktop-node',
    command: 'node --test scripts/build-windows.test.mjs scripts/rust-targets.test.mjs',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-protocol',
    command: 'cargo test --manifest-path protocol/Cargo.toml',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-desktop',
    command: 'cargo test --manifest-path src-tauri/Cargo.toml --no-default-features',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-gui',
    command: 'cargo test --manifest-path src-tauri/Cargo.toml --features gui --locked',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-windows',
    command: 'node scripts/test-rust.mjs windows',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-compile-windows',
    command: 'node scripts/test-rust.mjs compile-windows',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'verify-dsh-prompt-accept',
    command: 'bun scripts/verify-dsh-prompt-accept.ts',
    cwd: 'daemon',
  },
]

export function splitScriptChain(script) {
  if (!script) return []
  return script
    .split('&&')
    .map((part) => part.trim())
    .filter(Boolean)
}

/**
 * Turn a package.json into phases. Each top-level `&&` segment of `check` becomes one phase;
 * `npm test` / `bun run test` style segments are named after the script they invoke.
 */
export function resolvePhasesFromPackage({ module, packageJson, cwd }) {
  const script = packageJson?.scripts?.check
  if (!script) throw new Error(module + ': package.json has no scripts.check')
  return splitScriptChain(script).map((segment) => {
    const match = segment.match(/^(?:npm|bun)\s+(?:run\s+)?([\w:.-]+)$/)
    return { module, name: match?.[1] ?? segment, command: segment, cwd }
  })
}

export function readModulePhases(module, repoRoot = REPO_ROOT) {
  const cwd = path.join(repoRoot, module)
  const packageJson = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8'))
  return resolvePhasesFromPackage({ module, packageJson, cwd })
}

/**
 * Normalize vitest's JSON reporter output into one record per test and per file.
 */
export function normalizeVitestRun({ rawFiles, module, runId, sha, dirty, repoRoot = REPO_ROOT }) {
  const tests = []
  const files = []
  for (const { layer, json } of rawFiles) {
    for (const result of json.testResults) {
      const file = path.relative(path.join(repoRoot, module), result.name)
      const parts = file.split(path.sep)
      const testsIndex = parts.indexOf('tests')
      const afterTests = testsIndex === -1 ? [] : parts.slice(testsIndex + 1)
      const areaParts =
        module === 'webapp' && afterTests[0] === 'unit' ? afterTests.slice(1) : afterTests
      const area =
        areaParts.length > 1
          ? areaParts[0]
          : /^.*\.test\.tsx?$/.test(areaParts[0] || '')
            ? '(root)'
            : areaParts[0] || '(root)'
      let testDurationMs = 0
      for (const assertion of result.assertionResults) {
        testDurationMs += assertion.duration || 0
        tests.push({
          runId,
          sha,
          dirty,
          module,
          layer,
          file,
          area,
          suite: assertion.ancestorTitles.join(' > '),
          name: assertion.title,
          fullName: [...assertion.ancestorTitles, assertion.title].join(' > '),
          status: assertion.status,
          durationMs: Number((assertion.duration || 0).toFixed(3)),
          failure:
            assertion.status === 'failed'
              ? (
                  (assertion.failureMessages || [])
                    .join('\n')
                    .split('\n')
                    .find((line) => line.trim()) || ''
                ).slice(0, 500)
              : '',
        })
      }
      files.push({
        runId,
        module,
        layer,
        file,
        status: result.status,
        cases: result.assertionResults.length,
        durationMs: Number((result.endTime - result.startTime).toFixed(3)),
        testDurationMs: Number(testDurationMs.toFixed(3)),
      })
    }
  }
  return { tests, files }
}

const compareKey = (test) => [test.module, test.layer, test.file, test.fullName].join('|')

/** Compare two normalized runs; flips are flaky candidates, not failures by themselves. */
export function compareTestRuns(baseTests, currentTests) {
  const base = new Map(baseTests.map((test) => [compareKey(test), test]))
  const flips = []
  const newFailures = []
  const fixed = []
  const slower = []
  const faster = []
  for (const test of currentTests) {
    const previous = base.get(compareKey(test))
    if (!previous) {
      if (test.status === 'failed') newFailures.push({ test, previous: null })
      continue
    }
    if (previous.status !== test.status) flips.push({ test, previous })
    if (previous.status !== 'failed' && test.status === 'failed')
      newFailures.push({ test, previous })
    if (previous.status === 'failed' && test.status !== 'failed') fixed.push({ test, previous })
    const delta = test.durationMs - previous.durationMs
    const threshold = Math.max(200, previous.durationMs * 0.2)
    if (delta > threshold) slower.push({ test, previous, delta })
    if (delta < -threshold) faster.push({ test, previous, delta })
  }
  slower.sort((a, b) => b.delta - a.delta)
  faster.sort((a, b) => a.delta - b.delta)
  return { flips, newFailures, fixed, slower, faster }
}

const fmtMs = (ms) =>
  ms >= 60000
    ? (ms / 60000).toFixed(1) + ' min'
    : ms >= 1000
      ? (ms / 1000).toFixed(2) + ' s'
      : Math.round(ms) + ' ms'
const sum = (values) => values.reduce((a, b) => a + b, 0)
const percentile = (values, p) => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}
const table = (head, rows) =>
  [
    '| ' + head.join(' | ') + ' |',
    '|' + head.map(() => '---').join('|') + '|',
    ...rows.map((row) => '| ' + row.join(' | ') + ' |'),
  ].join('\n')

function git(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function timestamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z')
}

function parseFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error('unexpected argument: ' + arg)
    const key = arg.slice(2)
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) flags[key] = true
    else {
      flags[key] = next
      i += 1
    }
  }
  return flags
}

function readTimeFile(timePath) {
  try {
    const lines = fs.readFileSync(timePath, 'utf8').trim().split('\n')
    const parts = lines[lines.length - 1].trim().split(/\s+/)
    return {
      userMs: Math.round(Number(parts[1]) * 1000),
      sysMs: Math.round(Number(parts[2]) * 1000),
      maxRssKb: Number(parts[3]),
    }
  } catch {
    return { userMs: 0, sysMs: 0, maxRssKb: 0 }
  }
}

function runPhase(phase, outDir) {
  const missing = (phase.requiredFiles ?? []).filter((file) => !fs.existsSync(file))
  if (missing.length > 0) {
    // 依赖不具备时不执行、也不算失败：报告里记 skipped 与原因，避免把「没配密钥」当成产品回归。
    return Promise.resolve({
      module: phase.module,
      name: phase.name,
      command: phase.command,
      cwd: phase.cwd ? path.relative(REPO_ROOT, phase.cwd) || '.' : '.',
      startedAt: Date.now(),
      durationMs: 0,
      exitCode: 0,
      skipped: '缺少 ' + missing.join(', '),
      reportOnly: phase.reportOnly === true,
      userMs: 0,
      sysMs: 0,
      maxRssKb: 0,
      log: null,
    })
  }
  const rawDir = path.join(outDir, 'raw', phase.module)
  fs.mkdirSync(rawDir, { recursive: true })
  const logName = phase.module + '-' + phase.name.replaceAll(/[^a-zA-Z0-9_-]/g, '_')
  const logPath = path.join(outDir, 'raw', logName + '.log')
  const timePath = path.join(outDir, 'raw', logName + '.time')
  const env = { ...process.env, BEECODEAI_TEST_METRICS_DIR: rawDir }
  const useTime = process.platform === 'linux' && fs.existsSync('/usr/bin/time')
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const log = fs.createWriteStream(logPath)
    const child = useTime
      ? spawn('/usr/bin/time', ['-f', '%e %U %S %M', '-o', timePath, 'sh', '-c', phase.command], {
          cwd: phase.cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      : spawn(phase.command, {
          cwd: phase.cwd,
          env,
          shell: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
    child.stdout.pipe(log)
    child.stderr.pipe(log)
    child.on('error', (error) => {
      log.end()
      reject(error)
    })
    child.on('close', (code) => {
      log.end()
      resolve({
        module: phase.module,
        name: phase.name,
        command: phase.command,
        cwd: path.relative(REPO_ROOT, phase.cwd) || '.',
        startedAt,
        durationMs: Date.now() - startedAt,
        exitCode: code ?? 1,
        reportOnly: phase.reportOnly === true,
        ...(useTime ? readTimeFile(timePath) : { userMs: 0, sysMs: 0, maxRssKb: 0 }),
        log: path.relative(outDir, logPath),
      })
    })
  })
}

function readJsonl(file) {
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

function readPhaseLog(outDir, phase) {
  try {
    return fs.readFileSync(path.join(outDir, phase.log), 'utf8')
  } catch {
    return ''
  }
}

/** Vitest JSON keeps hook errors as "STACK_TRACE_ERROR"; the default reporter has the real message. */
function enrichFailures(outDir, phases, tests) {
  for (const phase of phases) {
    if (phase.module === 'deploy' || phase.name !== 'test') continue
    const log = readPhaseLog(outDir, phase)
    if (!log) continue
    for (const test of tests) {
      if (
        test.module !== phase.module ||
        test.status !== 'failed' ||
        !test.failure.startsWith('Error: STACK_TRACE_ERROR')
      )
        continue
      const marker = [
        'FAIL  ' + test.file + ' > ' + test.fullName,
        'FAIL  |' + test.layer + '| ' + test.file + ' > ' + test.fullName,
      ].find((candidate) => log.includes(candidate))
      if (!marker) continue
      const block = log.slice(log.indexOf(marker) + marker.length).split('\u2500\u2500')[0]
      const line = block
        .split('\n')
        .map((value) => value.trim())
        .find((value) => /^(AssertionError|Error|TypeError|RangeError|ReferenceError):/.test(value))
      if (line) test.failure = line
    }
  }
}

function lintSummary(outDir, phases) {
  const rows = []
  for (const phase of phases) {
    const log = readPhaseLog(outDir, phase)
    const matches = [...log.matchAll(/Found (\d+) (errors?|warnings?|infos?)/g)]
    if (matches.length === 0) continue
    const count = (kind) => {
      const found = [...log.matchAll(new RegExp('Found (\\d+) ' + kind, 'g'))].at(-1)
      return found ? Number(found[1]) : 0
    }
    rows.push([
      phase.module + ':' + phase.name,
      String(count('errors?')),
      String(count('warnings?')),
      String(count('infos?')),
      /Diagnostics not shown/.test(log) ? 'yes' : 'no',
    ])
  }
  return rows
}

function writeCsv(outDir, tests) {
  const escape = (value) => {
    const text = String(value ?? '')
    return /[",\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text
  }
  const rows = [
    ['module', 'layer', 'file', 'area', 'suite', 'name', 'status', 'duration_ms', 'failure'],
  ]
  for (const test of tests) {
    rows.push([
      test.module,
      test.layer,
      test.file,
      test.area,
      test.suite,
      test.name,
      test.status,
      test.durationMs,
      test.failure,
    ])
  }
  fs.writeFileSync(
    path.join(outDir, 'tests.csv'),
    '\uFEFF' + rows.map((row) => row.map(escape).join(',')).join('\n') + '\n',
  )
}

export function buildReport({ outDir, compareDir }) {
  const meta = JSON.parse(fs.readFileSync(path.join(outDir, 'meta.json'), 'utf8'))
  const phases = JSON.parse(fs.readFileSync(path.join(outDir, 'phases.json'), 'utf8'))
  const tests = readJsonl(path.join(outDir, 'tests.jsonl'))
  const files = readJsonl(path.join(outDir, 'files.jsonl'))
  const totalWall = sum(phases.map((phase) => phase.durationMs))
  const lines = []
  lines.push('# 测试指标报告', '')
  lines.push(
    '- run: ' +
      meta.runId +
      '（' +
      meta.sha.slice(0, 7) +
      (meta.dirty ? '，工作区有未提交改动' : '') +
      '）',
  )
  lines.push(
    '- 起止: ' +
      new Date(meta.startedAt).toISOString() +
      ' → ' +
      new Date(meta.finishedAt).toISOString(),
  )
  lines.push(
    '- 阶段墙钟合计: **' +
      fmtMs(totalWall) +
      '**；用例 ' +
      tests.length +
      ' 个；文件 ' +
      files.length +
      ' 个',
  )
  lines.push('')
  lines.push('## 阶段', '')
  lines.push(
    table(
      ['模块', '阶段', '结果', '墙钟', 'CPU', '峰值RSS'],
      phases.map((phase) => [
        phase.module,
        phase.name,
        phase.skipped
          ? '⏭ skipped：' + phase.skipped
          : phase.exitCode !== 0 && phase.reportOnly
            ? '⚠ report-only ' + phase.exitCode
            : phase.exitCode === 0
              ? '✅'
              : '❌ ' + phase.exitCode,
        fmtMs(phase.durationMs),
        ((phase.userMs + phase.sysMs) / 1000).toFixed(1) + 's',
        phase.maxRssKb > 0 ? (phase.maxRssKb / 1024).toFixed(0) + ' MB' : '—',
      ]),
    ),
    '',
  )
  lines.push('## 模块', '')
  lines.push(
    table(
      ['模块', '墙钟', '用例', '失败'],
      [...new Set(phases.map((phase) => phase.module))].map((module) => {
        const wall = sum(
          phases.filter((phase) => phase.module === module).map((phase) => phase.durationMs),
        )
        const moduleTests = tests.filter((test) => test.module === module)
        return [
          module,
          fmtMs(wall),
          String(moduleTests.length),
          String(moduleTests.filter((test) => test.status === 'failed').length),
        ]
      }),
    ),
    '',
  )
  lines.push('## 用例规模与结果', '')
  lines.push(
    table(
      ['模块', '层', '用例', '通过', '失败', '跳过'],
      [...new Set(tests.map((test) => test.module + '/' + test.layer))].map((key) => {
        const [module, layer] = key.split('/')
        const layerTests = tests.filter((test) => test.module === module && test.layer === layer)
        return [
          module,
          layer,
          String(layerTests.length),
          String(layerTests.filter((test) => test.status === 'passed').length),
          String(layerTests.filter((test) => test.status === 'failed').length),
          String(
            layerTests.filter((test) => test.status !== 'passed' && test.status !== 'failed')
              .length,
          ),
        ]
      }),
    ),
    '',
  )
  lines.push('## 耗时分布与分位', '')
  const durations = tests.filter((test) => test.status === 'passed').map((test) => test.durationMs)
  const buckets = [
    ['<10ms', 0, 10],
    ['10–100ms', 10, 100],
    ['100–500ms', 100, 500],
    ['0.5–1s', 500, 1000],
    ['1–5s', 1000, 5000],
    ['≥5s', 5000, Infinity],
  ]
  lines.push(
    table(
      ['区间', '用例'],
      buckets.map(([label, low, high]) => [
        label,
        String(durations.filter((value) => value >= low && value < high).length),
      ]),
    ),
    '',
  )
  lines.push(
    table(
      ['模块', '用例', '总耗时', 'p50', 'p90', 'p99', 'max'],
      [...new Set(tests.map((test) => test.module))].map((module) => {
        const values = tests.filter((test) => test.module === module).map((test) => test.durationMs)
        return [
          module,
          String(values.length),
          fmtMs(sum(values)),
          fmtMs(percentile(values, 50)),
          fmtMs(percentile(values, 90)),
          fmtMs(percentile(values, 99)),
          fmtMs(Math.max(...values, 0)),
        ]
      }),
    ),
    '',
  )
  lines.push('## 领域 Top10（按总耗时）', '')
  const areas = [...new Set(tests.map((test) => test.module + '/' + (test.area || '(root)')))]
    .map((key) => {
      const [module, area] = key.split('/')
      const areaTests = tests.filter(
        (test) => test.module === module && (test.area || '(root)') === area,
      )
      const total = sum(areaTests.map((test) => test.durationMs))
      return { row: [module, area, String(areaTests.length), fmtMs(total)], total }
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, 10)
  lines.push(
    table(
      ['模块', '领域', '用例', '总耗时'],
      areas.map((area) => area.row),
    ),
    '',
  )
  lines.push('## 最慢文件 Top10', '')
  lines.push(
    table(
      ['模块', '文件', '用例', '用例耗时合计'],
      [...files]
        .sort((a, b) => b.testDurationMs - a.testDurationMs)
        .slice(0, 10)
        .map((file) => [file.module, file.file, String(file.cases), fmtMs(file.testDurationMs)]),
    ),
    '',
  )
  lines.push('## 最慢用例 Top20', '')
  lines.push(
    table(
      ['模块', '文件', '用例', '耗时'],
      [...tests]
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 20)
        .map((test) => [
          test.module,
          test.file,
          test.fullName.slice(0, 70),
          fmtMs(test.durationMs),
        ]),
    ),
    '',
  )
  lines.push('## 失败', '')
  const failed = tests.filter((test) => test.status === 'failed')
  lines.push(
    failed.length > 0
      ? table(
          ['模块', '文件', '用例', '错误'],
          failed.map((test) => [
            test.module,
            test.file,
            test.fullName.slice(0, 60),
            (test.failure || '').slice(0, 120),
          ]),
        )
      : '无',
    '',
  )
  lines.push('## lint 诊断', '')
  lines.push(
    table(['模块:阶段', 'error', 'warning', 'info', '诊断被截断'], lintSummary(outDir, phases)),
    '',
  )
  if (compareDir) {
    const baseMeta = JSON.parse(fs.readFileSync(path.join(compareDir, 'meta.json'), 'utf8'))
    const comparison = compareTestRuns(readJsonl(path.join(compareDir, 'tests.jsonl')), tests)
    lines.push('## 与上一次对比', '')
    lines.push('基准：' + baseMeta.runId + '（' + baseMeta.sha.slice(0, 7) + '）')
    lines.push('')
    lines.push(
      table(
        ['指标', '数量'],
        [
          ['状态翻转（flaky 候选）', String(comparison.flips.length)],
          ['新增失败', String(comparison.newFailures.length)],
          ['修复', String(comparison.fixed.length)],
          ['变慢（>max(200ms, 20%)）', String(comparison.slower.length)],
          ['变快（>max(200ms, 20%)）', String(comparison.faster.length)],
        ],
      ),
      '',
    )
    if (comparison.flips.length > 0) {
      lines.push('### 状态翻转', '')
      lines.push(
        table(
          ['模块', '文件', '用例', '基准 → 本次'],
          comparison.flips
            .slice(0, 20)
            .map(({ test, previous }) => [
              test.module,
              test.file,
              test.fullName.slice(0, 60),
              previous.status + ' → ' + test.status,
            ]),
        ),
        '',
      )
    }
    if (comparison.slower.length > 0) {
      lines.push('### 变慢 Top10', '')
      lines.push(
        table(
          ['模块', '文件', '用例', '基准 → 本次'],
          comparison.slower
            .slice(0, 10)
            .map(({ test, previous }) => [
              test.module,
              test.file,
              test.fullName.slice(0, 60),
              fmtMs(previous.durationMs) + ' → ' + fmtMs(test.durationMs),
            ]),
        ),
        '',
      )
    }
  }
  fs.writeFileSync(path.join(outDir, 'report.md'), lines.join('\n') + '\n')
  writeCsv(outDir, tests)
  return { meta, phases, tests, files }
}

function normalizeRun(outDir, modules) {
  const meta = JSON.parse(fs.readFileSync(path.join(outDir, 'meta.json'), 'utf8'))
  const rawFiles = []
  for (const module of modules) {
    const rawDir = path.join(outDir, 'raw', module)
    if (!fs.existsSync(rawDir)) continue
    for (const entry of fs.readdirSync(rawDir)) {
      if (!entry.endsWith('.json')) continue
      rawFiles.push({
        module,
        layer: entry.replace(/\.json$/, ''),
        json: JSON.parse(fs.readFileSync(path.join(rawDir, entry), 'utf8')),
      })
    }
  }
  const normalized = { tests: [], files: [] }
  for (const module of modules) {
    const moduleFiles = rawFiles.filter((entry) => entry.module === module)
    if (moduleFiles.length === 0) continue
    const result = normalizeVitestRun({
      rawFiles: moduleFiles,
      module,
      runId: meta.runId,
      sha: meta.sha,
      dirty: meta.dirty,
      repoRoot: REPO_ROOT,
    })
    normalized.tests.push(...result.tests)
    normalized.files.push(...result.files)
  }
  const phases = JSON.parse(fs.readFileSync(path.join(outDir, 'phases.json'), 'utf8'))
  enrichFailures(outDir, phases, normalized.tests)
  fs.writeFileSync(
    path.join(outDir, 'tests.jsonl'),
    normalized.tests.map((test) => JSON.stringify(test)).join('\n') + '\n',
  )
  fs.writeFileSync(
    path.join(outDir, 'files.jsonl'),
    normalized.files.map((file) => JSON.stringify(file)).join('\n') + '\n',
  )
  return normalized
}

async function run(argv) {
  const flags = parseFlags(argv)
  const requested = flags.modules
    ? String(flags.modules)
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
    : MODULES
  for (const module of requested) {
    if (!MODULES.includes(module))
      throw new Error('unknown module: ' + module + ' (expected: ' + MODULES.join(', ') + ')')
  }
  if (
    requested.includes('server') &&
    (!process.env.PG_DATABASE_URL || !process.env.PG_APP_DATABASE_URL)
  ) {
    throw new Error(
      'server tests require PG_DATABASE_URL and PG_APP_DATABASE_URL (source the local PostgreSQL credential first)',
    )
  }
  const sha = git(['rev-parse', 'HEAD']) || 'unknown'
  const dirty = git(['status', '--porcelain']) !== ''
  const outDir = path.resolve(
    REPO_ROOT,
    flags.out
      ? String(flags.out)
      : path.join('tmp', 'test-metrics', timestamp() + '-' + sha.slice(0, 7)),
  )
  fs.mkdirSync(outDir, { recursive: true })
  const plan = [
    ...requested.flatMap((module) =>
      module === 'deploy' ? DEPLOY_PHASES : readModulePhases(module),
    ),
    ...(flags.nightly ? NIGHTLY_PHASES.filter((phase) => requested.includes(phase.module)) : []),
  ]
  const meta = {
    runId: path.basename(outDir),
    sha,
    dirty,
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
    startedAt: Date.now(),
    finishedAt: null,
    node: process.version,
    bun: (() => {
      try {
        return execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim()
      } catch {
        return ''
      }
    })(),
    platform: process.platform + ' ' + process.arch,
    cpuCount: os.cpus().length,
    totalMemBytes: os.totalmem(),
    argv,
  }
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2))
  const completed = []
  for (const phase of plan) {
    process.stdout.write(
      '[' +
        new Date().toISOString().slice(11, 19) +
        '] ' +
        phase.module +
        ':' +
        phase.name +
        ' ... ',
    )
    const record = await runPhase(
      { ...phase, cwd: phase.cwd ? path.resolve(REPO_ROOT, phase.cwd) : REPO_ROOT },
      outDir,
    )
    completed.push(record)
    fs.writeFileSync(path.join(outDir, 'phases.json'), JSON.stringify(completed, null, 2))
    console.log(
      record.skipped
        ? 'skipped（' + record.skipped + '）'
        : record.exitCode !== 0 && record.reportOnly
          ? 'report-only FAIL ' + record.exitCode + ' ' + fmtMs(record.durationMs)
          : (record.exitCode === 0 ? 'ok' : 'FAIL ' + record.exitCode) +
            ' ' +
            fmtMs(record.durationMs),
    )
  }
  meta.finishedAt = Date.now()
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2))
  const normalized = normalizeRun(outDir, requested)
  buildReport({ outDir })
  const failedTests = normalized.tests.filter((test) => test.status === 'failed').length
  // report-only 阶段的失败只进报告，不阻断门禁（真实模型 e2e 依赖外部 provider，抖动不代表产品回归）。
  const failedPhases = completed.filter(
    (phase) => phase.exitCode !== 0 && phase.reportOnly !== true,
  ).length
  console.log('')
  console.log('run dir: ' + outDir)
  console.log(
    'tests ' +
      normalized.tests.length +
      ', files ' +
      normalized.files.length +
      ', failed tests ' +
      failedTests +
      ', failed phases ' +
      failedPhases,
  )
  return failedPhases > 0 ? 1 : 0
}

function report(argv) {
  const flags = parseFlags(argv)
  if (!flags.run) throw new Error('--run <dir> is required')
  const outDir = path.resolve(REPO_ROOT, String(flags.run))
  const compareDir = flags.compare ? path.resolve(REPO_ROOT, String(flags.compare)) : ''
  buildReport({ outDir, compareDir })
  console.log('report: ' + path.join(outDir, 'report.md'))
  if (compareDir) {
    const comparison = compareTestRuns(
      readJsonl(path.join(compareDir, 'tests.jsonl')),
      readJsonl(path.join(outDir, 'tests.jsonl')),
    )
    console.log(
      'flips ' +
        comparison.flips.length +
        ', new failures ' +
        comparison.newFailures.length +
        ', fixed ' +
        comparison.fixed.length +
        ', slower ' +
        comparison.slower.length +
        ', faster ' +
        comparison.faster.length,
    )
  }
  return 0
}

export async function main(argv) {
  const [command, ...rest] = argv
  if (command === 'run') return run(rest)
  if (command === 'report') return report(rest)
  console.log(
    'usage: node deploy/test-metrics.mjs run [--modules daemon,server,webapp,deploy] [--out DIR] [--nightly]',
  )
  console.log('       node deploy/test-metrics.mjs report --run DIR [--compare DIR]')
  return command === undefined || command === '--help' || command === '-h' ? 0 : 2
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code
    },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 2
    },
  )
}
