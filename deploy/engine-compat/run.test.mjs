import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  engineStatus,
  installCliArgs,
  mergeVerification,
  parseArgs,
  renderMarkdown,
  runtimeTestDir,
  selectEngines,
  shanghaiDate,
  skipReason,
} from './lib.mjs'
import { isolationEnv, resolveInstalledBinary } from './proc.mjs'

// 用 Bun 跑：Node 会把自己的 --env-file 当成入口参数吃掉（Node 26 实测）。
const script = join(fileURLToPath(new URL('.', import.meta.url)), 'run.mjs')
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
    status: 'passed',
    reviewedTo: '1.2.3',
    pendingVerifications: [],
    fixTaskIds: [],
  }
  const options = { force: false }
  const state = { engines: { claude: { ...base } } }

  assert.equal(skipReason(state, 'claude', '1.2.3', options), 'ok')
  // 版本变了必须重测
  assert.equal(skipReason(state, 'claude', '1.2.4', options), undefined)
  // 上次没通过
  assert.equal(skipReason({ engines: { claude: { ...base, status: 'failed' } } }, 'claude', '1.2.3', options), '上次未通过')
  // 环境不可用也不算通过
  assert.equal(skipReason({ engines: { claude: { ...base, status: 'unavailable' } } }, 'claude', '1.2.3', options), '上次未通过')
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
})

test('mergeVerification 不会洗掉未核实项，只有显式给空数组才清空', () => {
  const previous = {
    pendingVerifications: ['Windows 未实测'],
    pendingRounds: 2,
    fixTaskIds: [45801],
  }
  // 本轮没给 notes：沿用上一实例，轮次加一
  assert.deepEqual(mergeVerification(previous, undefined), {
    risks: [],
    pendingVerifications: ['Windows 未实测'],
    pendingRounds: 3,
    fixTaskIds: [45801],
  })
  // 显式空数组：人工确认已覆盖，清空
  assert.deepEqual(mergeVerification(previous, { pendingVerifications: [], fixTaskIds: [] }), {
    risks: [],
    pendingVerifications: [],
    pendingRounds: 0,
    fixTaskIds: [],
  })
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
})

test('shanghaiDate 用任务时区：UTC 深夜仍是北京的当天', () => {
  assert.equal(shanghaiDate(new Date('2026-12-13T22:00:00Z')), '2026-12-14')
  assert.equal(shanghaiDate(new Date('2026-12-14T00:00:00Z')), '2026-12-14')
})

test('isolationEnv 把 HOME 和 PATH 指到隔离目录', () => {
  const env = isolationEnv('/tmp/engine-compat-x', { HOME: '/home/ubuntu', PATH: '/usr/bin:/bin' })
  assert.equal(env.HOME, '/tmp/engine-compat-x')
  assert.equal(env.PATH, '/tmp/engine-compat-x/.local/bin:/usr/bin:/bin')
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
})
