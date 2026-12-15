import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  engineStatus,
  installCliArgs,
  isPassing,
  l2Status,
  l2RecordFromSuite,
  l2JsonReportPath,
  mergeVerification,
  parseArgs,
  renderMarkdown,
  runtimeTestDir,
  selectEngines,
  shanghaiDate,
  skipReason,
  versionMismatchReason,
} from './lib.mjs'
import {
  isolationEnv,
  readL2Report,
  resolveInstalledBinary,
  writeLoginProfile,
} from './proc.mjs'

// 用 Bun 跑：Node 会把自己的 --env-file 当成入口参数吃掉（Node 26 实测）。
const script = join(fileURLToPath(new URL('.', import.meta.url)), 'run.mjs')
const daemonDir = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'daemon')
const ENGINES = [
  { id: 'claude', command: 'claude', kind: 'npm' },
  { id: 'mimocode', command: 'mimo', kind: 'script' },
]

test('parseArgs 读取必填与可选项', () => {
  const options = parseArgs([
    '--env-file=/tmp/acceptance.env',
    '--state=/tmp/state.json',
    '--notes=/tmp/notes.json',
    '--home=/tmp/home',
    '--reviewed=claude=2.1.346,pi=1.10.0',
    '--concurrency=2',
    '--keep-home',
    '--force',
  ])
  assert.equal(options.envFile, '/tmp/acceptance.env')
  assert.equal(options.statePath, '/tmp/state.json')
  assert.equal(options.notesPath, '/tmp/notes.json')
  assert.equal(options.home, '/tmp/home')
  assert.equal(options.keepHome, true)
  assert.equal(options.concurrency, 2)
  assert.equal(options.force, true)
  assert.equal(options.install, true)
  assert.deepEqual([...options.reviewed.entries()], [
    ['claude', '2.1.346'],
    ['pi', '1.10.0'],
  ])
})

test('parseArgs 缺 env-file、相对路径、未知参数都按用法错误退出 2', () => {
  for (const args of [
    [],
    ['--env-file=relative.env'],
    ['--env-file=/tmp/a.env', '--nope=1'],
    ['--env-file=/tmp/a.env', '--force=1'],
  ]) {
    assert.throws(
      () =>
        execFileSync('bun', [script, ...args], {
          encoding: 'utf8',
          stdio: 'pipe',
        }),
      (error) => error.status === 2,
    )
  }
})

test('selectEngines 只接受 daemon 清单里的引擎', () => {
  assert.deepEqual(selectEngines('all', ENGINES), ['claude', 'mimocode'])
  assert.deepEqual(selectEngines('claude,mimocode', ENGINES), ['claude', 'mimocode'])
  assert.throws(
    () =>
      execFileSync('bun', [script, '--env-file=/tmp/a.env', '--engines=nope'], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    (error) => error.status === 2,
  )
  // 相对路径是常见写法（SOP 示例），不能拦
  assert.ok(parseArgs(['--env-file=/tmp/a.env', '--state=./tmp/state.json']).statePath)
})

test('runtimeTestDir 把 mimocode 映射到 mimo 目录', () => {
  assert.equal(runtimeTestDir('mimocode'), 'mimo')
  assert.equal(runtimeTestDir('claude'), 'claude')
})

test('installCliArgs 只给 npm 类引擎传版本', () => {
  assert.deepEqual(installCliArgs('npm', 'linux', 'claude', '2.1.346'), [
    'install',
    'linux',
    'claude',
    '2.1.346',
  ])
  // 脚本类引擎的安装器不接受版本参数，传了整轮会崩在第一个脚本类引擎上。
  assert.deepEqual(installCliArgs('script', 'linux', 'mimocode', '0.1.18'), [
    'install',
    'linux',
    'mimocode',
  ])
  assert.deepEqual(installCliArgs('script', 'linux', 'mimocode', undefined), [
    'install',
    'linux',
    'mimocode',
  ])
})

test('skipReason 只在版本相同、上次通过、日志已审阅且无待核实项时跳过', () => {
  const base = {
    version: '1.2.3',
    installedVersion: '1.2.3',
    status: 'passed',
    reviewedTo: '1.2.3',
    pendingVerifications: [],
    fixTaskIds: [],
  }
  const options = { force: false }
  const state = { engines: { claude: { ...base } } }

  assert.equal(skipReason(state, 'claude', '1.2.3', options), 'ok')
  // 版本变了必须重测
  assert.equal(skipReason(state, 'claude', '1.2.4', options), '上次安装 1.2.3，本次探测 1.2.4')
  // 上次没通过
  assert.equal(skipReason({ engines: { claude: { ...base, status: 'failed' } } }, 'claude', '1.2.3', options), '上次未通过')
  // 环境不可用也不算通过
  assert.equal(skipReason({ engines: { claude: { ...base, status: 'unavailable' } } }, 'claude', '1.2.3', options), '上次未通过')
  // skipped 只会在上次真实测试通过后出现：不能把它当未通过，否则隔天全量重测
  assert.equal(skipReason({ engines: { claude: { ...base, status: 'skipped' } } }, 'claude', '1.2.3', options), 'ok')
  // 即使 state 异常地同时是 skipped + 有待核实项，后面的核实项检查也要拦住
  assert.equal(
    skipReason(
      { engines: { claude: { ...base, status: 'skipped', pendingVerifications: ['windows'] } } },
      'claude',
      '1.2.3',
      options,
    ),
    '有未完成的核实项',
  )
  // 日志没审阅到这个版本
  assert.equal(skipReason({ engines: { claude: { ...base, reviewedTo: '1.2.2' } } }, 'claude', '1.2.3', options), '更新日志未审阅到该版本')
  // 有未完成核实
  assert.equal(
    skipReason({ engines: { claude: { ...base, pendingVerifications: ['windows'] } } }, 'claude', '1.2.3', options),
    '有未完成的核实项',
  )
  // 上次开的修复任务没关
  assert.equal(
    skipReason({ engines: { claude: { ...base, fixTaskIds: [45801] } } }, 'claude', '1.2.3', options),
    '上次开的修复任务未关闭',
  )
  // 本次审阅过（--reviewed）也算审阅水位，不用等下一轮
  assert.equal(skipReason({ engines: { claude: { ...base, reviewedTo: null } } }, 'claude', '1.2.3', { force: false, reviewed: new Map([['claude', '1.2.3']]) }), 'ok')
  // 强制重测
  assert.equal(skipReason(state, 'claude', '1.2.3', { force: true }), undefined)
  // 没有上一实例状态
  assert.equal(skipReason({ engines: {} }, 'claude', '1.2.3', options), undefined)
  // 增量基准是「实际安装版本」：registry 没变但安装器装到了更新的版本，不能跳过
  assert.equal(
    skipReason(
      { engines: { qwencode: { ...base, version: '0.29.10', installedVersion: '0.30.0' } } },
      'qwencode',
      '0.29.10',
      options,
    ),
    '上次安装 0.30.0，本次探测 0.29.10',
  )
  // 旧状态没有安装版本：按全量重测，不能拿 registry 值当基准
  assert.equal(
    skipReason({ engines: { claude: { ...base, installedVersion: undefined } } }, 'claude', '1.2.3', options),
    '缺少上次安装版本',
  )
})

test('mergeVerification 不会洗掉未核实项，只有显式给空数组才清空', () => {
  const previous = {
    pendingVerifications: ['Windows 未实测'],
    pendingRounds: 2,
    fixTaskIds: [45801],
    risks: ['旧风险：Windows 路径'],
  }
  // 本轮没给 notes：沿用上一实例的风险、核实项和修复任务，轮次加一
  assert.deepEqual(mergeVerification(previous, undefined), {
    risks: ['旧风险：Windows 路径'],
    pendingVerifications: ['Windows 未实测'],
    pendingRounds: 3,
    fixTaskIds: [45801],
  })
  // 显式空数组：人工确认已覆盖，清空；没给的 risks 仍沿用
  assert.deepEqual(mergeVerification(previous, { pendingVerifications: [], fixTaskIds: [] }), {
    risks: ['旧风险：Windows 路径'],
    pendingVerifications: [],
    pendingRounds: 0,
    fixTaskIds: [],
  })
  // 显式空 risks 才清空风险表
  assert.deepEqual(mergeVerification(previous, { risks: [] }).risks, [])
})

test('engineStatus 区分引擎不兼容与 L2 环境不可用', () => {
  const base = { action: 'tested', unitTests: { status: 'passed' }, probe: undefined }
  assert.equal(engineStatus({ ...base, l2: { status: 'passed' } }), 'passed')
  assert.equal(engineStatus({ ...base, l2: { status: 'failed' } }), 'failed')
  // 环境起不来：不是引擎不兼容
  assert.equal(engineStatus({ ...base, l2: { status: 'unavailable' } }), 'unavailable')
  assert.equal(engineStatus({ ...base, l2: { status: 'invalid' } }), 'unavailable')
  // 自动测试过了但人工核实没完成
  assert.equal(
    engineStatus({ ...base, l2: { status: 'passed' }, pendingVerifications: ['Windows 未实测'] }),
    'pending',
  )
  // 版本不一致不能算通过
  assert.equal(
    engineStatus({ ...base, l2: { status: 'passed' }, versionMismatch: '1.0 vs 1.1' }),
    'failed',
  )
  // 只探版本不是通过
  assert.equal(engineStatus({ action: 'probed' }), 'probed')
  assert.equal(engineStatus({ action: 'skipped' }), 'skipped')
  // 跳过复测但还有人工核实项：状态必须是 pending，不能写成 skipped
  assert.equal(
    engineStatus({ action: 'skipped', pendingVerifications: ['Windows 未实测'] }),
    'pending',
  )
  assert.equal(isPassing('probed'), false)
  assert.equal(isPassing('skipped'), true)
})

test('l2Status 把 setup 阶段失败归为环境不可用', () => {
  // 首轮真实报告的形态：ComputerOffline 没有 acceptanceStatus，report.status 落到 failed
  const setupFailed = {
    status: 'failed',
    setup: { status: 'failed', error: 'ComputerOffline: Daemon is unreachable' },
    summary: { total: 0 },
    cases: [],
  }
  assert.equal(l2Status(setupFailed, 1), 'unavailable')
  assert.equal(l2Status({ ...setupFailed, setup: { status: 'unavailable' } }, 1), 'unavailable')
  assert.equal(l2Status({ ...setupFailed, setup: { status: 'invalid' } }, 1), 'invalid')
  // setup 过了、用例失败：这才是引擎不兼容
  assert.equal(l2Status({ status: 'failed', setup: { status: 'passed' } }, 1), 'failed')
  assert.equal(l2Status({ status: 'passed', setup: { status: 'passed' } }, 0), 'passed')
  // 没有报告：按退出码兜底，保持原行为
  assert.equal(l2Status(undefined, 0), 'passed')
  assert.equal(l2Status(undefined, 3), 'unavailable')
  assert.equal(l2Status(undefined, 1), 'failed')
})

test('l2JsonReportPath 从 Report: 的 markdown 路径读同目录 JSON，并比较实际版本', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-compat-l2-'))
  try {
    const markdown = join(dir, 'report.md')
    const json = join(dir, 'report.json')
    await writeFile(json, JSON.stringify({ status: 'failed', target: { runtimeVersion: '1.2.3' } }))
    // CLI 只打印 markdown 路径，解析器必须换成同目录的 report.json
    const stdout = `some noise\nReport: ${markdown}\n`
    assert.equal(l2JsonReportPath(stdout), json)
    // 走生产代码里的同一个函数：Report: → report.json → JSON.parse
    const report = await readL2Report(stdout)
    assert.equal(report.target.runtimeVersion, '1.2.3')
    // 没有 Report: 行就返回 undefined，不能把 markdown 当 JSON
    assert.equal(await readL2Report('noise only'), undefined)
    assert.equal(versionMismatchReason('1.2.3', '1.2.3'), undefined)
    assert.match(
      versionMismatchReason('1.2.3', '1.2.4'),
      /L2 实际测试版本 1\.2\.3，本轮安装版本 1\.2\.4/,
    )
    // 没有版本数据（setup 失败）不能判失败
    assert.equal(versionMismatchReason(undefined, '1.2.4'), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('shanghaiDate 用任务时区：UTC 深夜仍是北京的当天', () => {
  assert.equal(shanghaiDate(new Date('2026-12-13T22:00:00Z')), '2026-12-14')
  assert.equal(shanghaiDate(new Date('2026-12-14T00:00:00Z')), '2026-12-14')
})

test('isolationEnv 把 HOME 和 PATH 指到隔离目录', () => {
  const env = isolationEnv('/tmp/engine-compat-x', { HOME: '/home/ubuntu', PATH: '/usr/bin:/bin' })
  assert.equal(env.HOME, '/tmp/engine-compat-x')
  assert.equal(env.PATH, '/tmp/engine-compat-x/.local/bin:/usr/bin:/bin')
  // mise 包装的 npm 在隔离 HOME 里 reshim 会 exit 1（真实用户配置未受信）；
  // 隔离安装不归 mise 管，直接关掉 reshim。
  assert.equal(env.MISE_SKIP_RESHIM, '1')
})

test('writeLoginProfile 让登录 shell 看到脚本类引擎的 bin 目录', async () => {
  const home = await mkdtemp(join(tmpdir(), 'engine-compat-profile-'))
  try {
    const bin = join(home, '.mimocode', 'bin')
    await mkdir(bin, { recursive: true })
    await writeFile(join(bin, 'mimo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    await writeLoginProfile(home, [join(home, '.local', 'bin'), bin])
    const profile = await readFile(join(home, '.profile'), 'utf8')
    assert.match(profile, /\.mimocode\/bin/)
    assert.match(await readFile(join(home, '.zprofile'), 'utf8'), /\.mimocode\/bin/)
    // daemon 的 buildLoginSeed 只给系统目录；登录 shell 必须从 rc 找回引擎目录
    const result = spawnSync('bash', ['-lic', 'command -v mimo'], {
      encoding: 'utf8',
      env: {
        HOME: home,
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        USER: 'engine-compat',
        LOGNAME: 'engine-compat',
        SHELL: '/bin/bash',
      },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /\.mimocode\/bin\/mimo/)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('resolveInstalledBinary 找得到 npm 前缀和脚本安装器的目录', async () => {
  const home = await mkdtemp(join(tmpdir(), 'engine-compat-binary-'))
  try {
    await mkdir(join(home, '.local', 'bin'), { recursive: true })
    await writeFile(join(home, '.local', 'bin', 'claude'), '')
    assert.equal(await resolveInstalledBinary(home, 'claude'), join(home, '.local', 'bin', 'claude'))

    await mkdir(join(home, '.mimocode', 'bin'), { recursive: true })
    await writeFile(join(home, '.mimocode', 'bin', 'mimo'), '')
    assert.equal(await resolveInstalledBinary(home, 'mimo'), join(home, '.mimocode', 'bin', 'mimo'))

    assert.equal(await resolveInstalledBinary(home, 'not-installed'), undefined)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('renderMarkdown 标出跳过、修复、环境不可用和未完成核实', () => {
  const markdown = renderMarkdown({
    date: '2026-12-14',
    timeZone: 'Asia/Shanghai',
    home: '/tmp/engine-compat-x',
    platform: 'linux',
    daemonSha: 'abc123',
    engines: [
      {
        engine: 'claude',
        latestVersion: '2.1.346',
        action: 'skipped',
        status: 'skipped',
        skipReason: '版本与上次相同且已审阅通过',
      },
      {
        engine: 'mimocode',
        latestVersion: '0.1.18',
        action: 'tested',
        status: 'failed',
        unitTests: { status: 'passed' },
        l2: { status: 'failed' },
        versionMismatch: 'L2 实际测试版本 0.1.15，探测最新版 0.1.18',
      },
      {
        engine: 'pi',
        latestVersion: '1.10.0',
        action: 'tested',
        status: 'unavailable',
        unitTests: { status: 'passed' },
        l2: { status: 'unavailable', failure: 'build noise\ncomputer/installConfig invalid' },
      },
      {
        engine: 'codex',
        latestVersion: '0.177.4',
        action: 'tested',
        status: 'pending',
        unitTests: { status: 'passed' },
        l2: { status: 'passed' },
        risks: ['Windows 路径风险', '长'.repeat(400)],
        pendingVerifications: ['Windows 未实测'],
        pendingRounds: 3,
      },
      {
        engine: 'goose',
        latestVersion: '1.63.0',
        action: 'tested',
        status: 'failed',
        // 安装失败的 stderr 是多行且含竖线：不能把表格撑坏
        error: '安装失败（exit 1）: line one | pipe\nline two\nline three',
      },
    ],
  })
  assert.match(markdown, /跳过（版本与上次相同且已审阅通过）/)
  assert.match(markdown, /需要修复：mimocode、goose/)
  // 表格每行都必须是一个完整的行，不能把 stderr 的换行带进来
  const gooseRow = markdown.split('\n').find((line) => line.startsWith('| goose '))
  assert.ok(gooseRow)
  assert.match(gooseRow, /line one \\\| pipe line two line three/)
  assert.match(markdown, /L2 环境不可用：pi。这是环境问题，不是引擎不兼容/)
  // 真正的原因（最后一行）要出现在表格里
  assert.match(markdown, /\| pi \|.*computer\/installConfig invalid/)
  assert.match(markdown, /未完成核实：codex（Windows 未实测）/)
  assert.match(markdown, /升级：codex 已连续 3 轮未覆盖/)
  // 风险要进 report.md，不能只藏在 JSON/state 里；用列表完整显示，不按表格截断
  assert.match(markdown, /### 风险与核实/)
  assert.match(markdown, /- \*\*codex\*\*\n {2}- 风险：Windows 路径风险\n {2}- 风险：长+/)
  assert.match(markdown, / {2}- 未覆盖：Windows 未实测/)
  assert.ok(markdown.includes('长'.repeat(400)))
})

test('renderMarkdown 对 probed 明确写「仅探测」，不能说全部通过', () => {
  const markdown = renderMarkdown({
    date: '2026-12-14',
    timeZone: 'Asia/Shanghai',
    home: '/tmp/engine-compat-x',
    platform: 'linux',
    daemonSha: 'abc123',
    engines: [
      { engine: 'claude', latestVersion: '2.1.346', action: 'probed', status: 'probed' },
    ],
  })
  assert.match(markdown, /仅探测未验证：claude/)
  assert.match(markdown, /probed 不算通过/)
  assert.match(markdown, /结论：本轮仅探测，未验证/)
  assert.doesNotMatch(markdown, /全部通过/)
})

/** 造一个只认 claude 的假 daemon CLI：单测不依赖 registry。 */
async function writeFakeSupport(dir) {
  const path = join(dir, 'fake-support.mjs')
  await writeFile(
    path,
    [
      "const cmd = process.argv[2]",
      "const out = (value) => console.log(JSON.stringify(value))",
      "if (cmd === 'engines') out({ engines: [{ id: 'claude', command: 'claude', kind: 'npm' }, { id: 'qwencode', command: 'qwen', kind: 'script' }] })",
      "else if (cmd === 'versions') out({ versions: { claude: { version: '2.1.346', command: 'claude', kind: 'npm' }, qwencode: { version: '0.29.10', command: 'qwen', kind: 'script' } } })",
      "else { console.error(`unexpected ${cmd}`); process.exit(1) }",
    ].join('\n'),
  )
  return path
}

function runCli(args, fakeSupport) {
  return spawnSync('bun', [script, '--env-file=/tmp/fake.env', ...args], {
    encoding: 'utf8',
    env: { ...process.env, ENGINE_COMPAT_SUPPORT_CLI: fakeSupport },
  })
}

function runCliWithEnv(args, fakeSupport, extraEnv, envFile = '/tmp/fake.env') {
  return spawnSync('bun', [script, `--env-file=${envFile}`, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ENGINE_COMPAT_SUPPORT_CLI: fakeSupport, ...extraEnv },
  })
}

test('run.mjs 把 skipped 轮次的 --reviewed / --notes 写回 state（state 输入 → state 输出）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-compat-state-'))
  try {
    const fakeSupport = await writeFakeSupport(dir)
    const statePath = join(dir, 'state.json')
    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 2,
        engines: {
          claude: {
            version: '2.1.346',
            installedVersion: '2.1.346',
            status: 'passed',
            reviewedTo: null,
            testedAt: '2026-12-01T00:00:00.000Z',
            platform: 'linux',
            pendingVerifications: [],
            pendingRounds: 0,
            fixTaskIds: [],
          },
        },
      }),
    )
    const notesPath = join(dir, 'notes.json')
    await writeFile(
      notesPath,
      JSON.stringify({
        claude: {
          pendingVerifications: ['Windows 未实测'],
          fixTaskIds: [45801],
          risks: ['0.1.18 重复投递'],
        },
      }),
    )
    const reportDir = join(dir, 'report')
    const result = runCli(
      [
        '--engines=claude',
        `--state=${statePath}`,
        `--notes=${notesPath}`,
        '--reviewed=claude=2.1.346',
        '--no-install',
        '--skip-tests',
        `--report-dir=${reportDir}`,
      ],
      fakeSupport,
    )
    // pending 不是通过；exit 1 才会让每日任务把它当未完成
    assert.equal(result.status, 1, result.stderr)
    const next = JSON.parse(await readFile(join(reportDir, 'state.json'), 'utf8'))
    assert.equal(next.engines.claude.reviewedTo, '2.1.346')
    assert.deepEqual(next.engines.claude.pendingVerifications, ['Windows 未实测'])
    assert.deepEqual(next.engines.claude.fixTaskIds, [45801])
    assert.deepEqual(next.engines.claude.risks, ['0.1.18 重复投递'])
    assert.equal(next.engines.claude.status, 'pending')
    assert.equal(next.engines.claude.installedVersion, '2.1.346')
    // 跳过复测不代表重新验证，上次测试时间与平台保留
    assert.equal(next.engines.claude.testedAt, '2026-12-01T00:00:00.000Z')
    assert.equal(next.engines.claude.platform, 'linux')
    const report = JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8'))
    assert.equal(report.engines[0].status, 'pending')
    const markdown = await readFile(join(reportDir, 'report.md'), 'utf8')
    assert.match(markdown, /跳过复测，但仍有未完成核实项/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('run.mjs 跳过的引擎把本轮探测版本写进 state', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-compat-version-'))
  try {
    const fakeSupport = await writeFakeSupport(dir)
    const statePath = join(dir, 'state.json')
    await writeFile(statePath, JSON.stringify({ schemaVersion: 2, engines: {
      qwencode: { version: '0.28.0', installedVersion: '0.29.10', status: 'passed', reviewedTo: '0.29.10', pendingVerifications: [], fixTaskIds: [] },
    } }))
    const result = runCli(['--engines=qwencode', `--state=${statePath}`, '--reviewed=qwencode=0.29.10', '--no-install', '--skip-tests', `--report-dir=${join(dir, 'report')}`], fakeSupport)
    assert.equal(result.status, 0, result.stderr)
    const next = JSON.parse(await readFile(join(dir, 'report', 'state.json'), 'utf8'))
    // version 是 registry 探测值：跳过的轮次也要写成本轮探测到的 0.29.10，不能留 0.28.0
    assert.equal(next.engines.qwencode.version, '0.29.10')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('run.mjs 的 --reviewed 在 skipped 轮次推进 reviewedTo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-compat-reviewed-'))
  try {
    const fakeSupport = await writeFakeSupport(dir)
    const statePath = join(dir, 'state.json')
    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 2,
        engines: {
          claude: {
            version: '2.1.346',
            installedVersion: '2.1.346',
            status: 'passed',
            reviewedTo: null,
            risks: ['旧风险：Windows 路径'],
            pendingVerifications: [],
            pendingRounds: 0,
            fixTaskIds: [],
          },
        },
      }),
    )
    const reportDir = join(dir, 'report')
    const result = runCli(
      [
        '--engines=claude',
        `--state=${statePath}`,
        '--reviewed=claude=2.1.346',
        '--no-install',
        '--skip-tests',
        `--report-dir=${reportDir}`,
      ],
      fakeSupport,
    )
    assert.equal(result.status, 0, result.stderr)
    const next = JSON.parse(await readFile(join(reportDir, 'state.json'), 'utf8'))
    assert.equal(next.engines.claude.reviewedTo, '2.1.346')
    assert.equal(next.engines.claude.status, 'skipped')
    // 不给 --notes 时，上一实例的风险表不能被清空
    assert.deepEqual(next.engines.claude.risks, ['旧风险：Windows 路径'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('run.mjs 的 skipped state 能继续跳过，不会隔一轮全量', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-compat-skip-loop-'))
  try {
    const fakeSupport = await writeFakeSupport(dir)
    const statePath = join(dir, 'state.json')
    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 2,
        engines: {
          claude: {
            version: '2.1.346',
            installedVersion: '2.1.346',
            status: 'skipped',
            reviewedTo: '2.1.346',
            pendingVerifications: [],
            pendingRounds: 0,
            fixTaskIds: [],
          },
        },
      }),
    )
    const firstDir = join(dir, 'first')
    const first = runCli(
      ['--engines=claude', `--state=${statePath}`, '--no-install', `--report-dir=${firstDir}`],
      fakeSupport,
    )
    assert.equal(first.status, 0, first.stderr)
    // 跳过轮次沿用 skipped；这份 state 必须还能让下一轮继续跳过
    const firstState = JSON.parse(await readFile(join(firstDir, 'state.json'), 'utf8'))
    assert.equal(firstState.engines.claude.status, 'skipped')
    const secondDir = join(dir, 'second')
    const second = runCli(
      [
        '--engines=claude',
        `--state=${join(firstDir, 'state.json')}`,
        '--no-install',
        `--report-dir=${secondDir}`,
      ],
      fakeSupport,
    )
    assert.equal(second.status, 0, second.stderr)
    const report = JSON.parse(await readFile(join(secondDir, 'report.json'), 'utf8'))
    assert.equal(report.engines[0].action, 'skipped')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('run.mjs 的 previousVersion 用实际安装版本，不用 registry 值', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-compat-previous-'))
  try {
    const fakeSupport = await writeFakeSupport(dir)
    const statePath = join(dir, 'state.json')
    await writeFile(
      statePath,
      JSON.stringify({
        schemaVersion: 2,
        engines: {
          qwencode: {
            version: '0.29.10',
            installedVersion: '0.30.0',
            status: 'passed',
            reviewedTo: '0.30.0',
            pendingVerifications: [],
            pendingRounds: 0,
            fixTaskIds: [],
          },
        },
      }),
    )
    const reportDir = join(dir, 'report')
    const result = runCli(
      ['--engines=qwencode', `--state=${statePath}`, '--no-install', '--skip-tests', `--report-dir=${reportDir}`],
      fakeSupport,
    )
    // 漂移时不允许跳过，走 probed；报告里的上一版本必须是实际装的 0.30.0
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8'))
    assert.equal(report.engines[0].previousVersion, '0.30.0')
    assert.match(report.engines[0].skipReason, /上次安装 0\.30\.0/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('run.mjs 的 --skip-tests 退出 1，且不写 state、不算通过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'engine-compat-probed-'))
  try {
    const fakeSupport = await writeFakeSupport(dir)
    const reportDir = join(dir, 'report')
    const result = runCli(
      ['--engines=claude', '--no-install', '--skip-tests', `--report-dir=${reportDir}`],
      fakeSupport,
    )
    assert.equal(result.status, 1, result.stderr)
    const report = JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8'))
    assert.equal(report.engines[0].status, 'probed')
    const markdown = await readFile(join(reportDir, 'report.md'), 'utf8')
    assert.match(markdown, /结论：本轮仅探测，未验证/)
    await assert.rejects(readFile(join(reportDir, 'state.json'), 'utf8'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('l2RecordFromSuite 把 suite 条目翻译成单引擎 l2 记录', () => {
  assert.deepEqual(
    l2RecordFromSuite(
      {
        runtimeType: 'claude',
        status: 'passed',
        setup: { status: 'passed' },
        durationMs: 38_000,
        testedVersion: '2.1.346',
        reportMarkdownPath: '/reports/claude/report.md',
        reportJsonPath: '/reports/claude/report.json',
        aborted: false,
      },
      { exitCode: 0, failure: 'irrelevant' },
    ),
    {
      status: 'passed',
      exitCode: 0,
      durationMs: 38_000,
      reportPath: '/reports/claude/report.md',
      setupStatus: 'passed',
      testedVersion: '2.1.346',
      failure: undefined,
    },
  )
  // setup 阶段失败仍是环境不可用，不是引擎不兼容。
  assert.deepEqual(
    l2RecordFromSuite(
      {
        runtimeType: 'codex',
        status: 'unavailable',
        setup: { status: 'unavailable', error: 'Daemon is unreachable' },
        durationMs: 0,
        aborted: false,
      },
      { exitCode: 3 },
    ),
    {
      status: 'unavailable',
      exitCode: 3,
      durationMs: 0,
      reportPath: undefined,
      setupStatus: 'unavailable',
      testedVersion: undefined,
      failure: 'Daemon is unreachable',
    },
  )
  // 用例失败带出失败原因。
  assert.equal(
    l2RecordFromSuite(
      {
        runtimeType: 'claude',
        status: 'failed',
        setup: { status: 'passed' },
        error: 'kickoff failed',
        aborted: false,
      },
      { exitCode: 1 },
    ).failure,
    'kickoff failed',
  )
  // suite 里没有这个引擎：没有结论，一律 unavailable——退出码 0 也不能记通过。
  assert.deepEqual(l2RecordFromSuite(undefined, { exitCode: 0, failure: 'no suite entry' }), {
    status: 'unavailable',
    exitCode: 0,
    failure: 'no suite entry',
  })
  assert.equal(l2RecordFromSuite(undefined, { exitCode: 1, failure: 'boom' }).status, 'unavailable')
  assert.equal(
    l2RecordFromSuite(undefined, { exitCode: 3 }).failure,
    '批量 L2 没有给出这个引擎的 suite 条目',
  )
})

/** 造一个假的批量 L2 CLI：只打印 Report: 并写出 suite。 */
async function writeFakeL2(dir, suite) {
  const suiteDir = join(dir, 'l2-suite')
  await mkdir(suiteDir, { recursive: true })
  const markdown = join(suiteDir, 'suite.md')
  await writeFile(markdown, '# fake batch suite\n')
  await writeFile(join(suiteDir, 'suite.json'), JSON.stringify(suite))
  const calls = join(dir, 'l2-calls.txt')
  const path = join(dir, 'fake-l2.mjs')
  await writeFile(
    path,
    [
      "import { appendFileSync } from 'node:fs'",
      `appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n')`,
      `console.log(${JSON.stringify(`Report: ${markdown}`)})`,
      'process.exit(0)',
    ].join('\n'),
  )
  return { path, calls }
}

const daemonDependenciesInstalled = existsSync(join(daemonDir, 'node_modules', 'vitest'))

test(
  'run.mjs 用一次批量 L2 跑完所有引擎，并把 suite 结论映射回每个引擎',
  { skip: daemonDependenciesInstalled ? false : 'daemon 依赖未安装，跳过（需要 vitest 跑单测层）' },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'engine-compat-batch-'))
    try {
      const fakeSupport = join(dir, 'fake-support.mjs')
      await writeFile(
        fakeSupport,
        [
          "const cmd = process.argv[2]",
          "const out = (value) => console.log(JSON.stringify(value))",
          "if (cmd === 'engines') out({ engines: [{ id: 'batchone', command: 'batchone', kind: 'npm' }, { id: 'batchtwo', command: 'batchtwo', kind: 'npm' }] })",
          "else if (cmd === 'versions') out({ versions: { batchone: { version: '1.0.0', command: 'batchone', kind: 'npm' }, batchtwo: { version: '1.0.0', command: 'batchtwo', kind: 'npm' } } })",
          "else { console.error(`unexpected ${cmd}`); process.exit(1) }",
        ].join('\n'),
      )
      const { path: fakeL2, calls } = await writeFakeL2(dir, {
        schemaVersion: 1,
        batchId: 'batch-test',
        verifierRevision: 'a'.repeat(40),
        profile: 'quick',
        status: 'unavailable',
        environmentFailed: false,
        startedAt: '2026-12-14T00:00:00.000Z',
        endedAt: '2026-12-14T00:00:10.000Z',
        durationMs: 10_000,
        runtimes: [
          {
            runtimeType: 'batchone',
            status: 'passed',
            setup: { status: 'passed' },
            durationMs: 4000,
            reportJsonPath: join(dir, 'batchone', 'report.json'),
            reportMarkdownPath: join(dir, 'batchone', 'report.md'),
            testedVersion: '1.0.0',
            aborted: false,
          },
          {
            runtimeType: 'batchtwo',
            status: 'unavailable',
            setup: { status: 'unavailable', error: 'Daemon is unreachable' },
            durationMs: 0,
            aborted: true,
          },
        ],
      })
      const reportDir = join(dir, 'report')
      // node 会校验 argv 里 --env-file 指向的文件存在（即使它在脚本参数位置）。
      const envFile = join(dir, 'provider.env')
      await writeFile(envFile, 'ACCEPTANCE_OPENAI_API_KEY=fake\n')
      const result = runCliWithEnv(
        ['--no-install', `--report-dir=${reportDir}`],
        fakeSupport,
        { ENGINE_COMPAT_L2_CLI: fakeL2 },
        envFile,
      )
      // 单测层没有 tests/runtime/batchone 目录，必然失败；这里只断言 L2 的批量映射。
      const report = JSON.parse(await readFile(join(reportDir, 'report.json'), 'utf8'))
      const one = report.engines.find((record) => record.engine === 'batchone')
      const two = report.engines.find((record) => record.engine === 'batchtwo')
      assert.equal(one.l2.status, 'passed', result.stderr)
      assert.equal(one.l2.reportPath, join(dir, 'batchone', 'report.md'))
      assert.equal(one.l2.testedVersion, '1.0.0')
      assert.equal(one.l2.durationMs, 4000)
      assert.equal(two.l2.status, 'unavailable')
      assert.equal(two.l2.failure, 'Daemon is unreachable')
      // 批量 CLI 只被调用一次，且带上了全部引擎。
      const l2Calls = (await readFile(calls, 'utf8')).trim().split('\n')
      assert.deepEqual(l2Calls, [
        `run --local --runtimes=batchone,batchtwo --profile=quick --env-file=${envFile} --acceptance-env-file=${envFile}`,
      ])
      // 环境不可用不能进 state 当通过。
      const state = JSON.parse(await readFile(join(reportDir, 'state.json'), 'utf8'))
      // 单测层（不存在的 runtime 目录）必然失败，结论取最坏层，但绝不能被记成通过。
      assert.notEqual(state.engines.batchone.status, 'passed')
      assert.notEqual(state.engines.batchtwo.status, 'passed')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  },
)

