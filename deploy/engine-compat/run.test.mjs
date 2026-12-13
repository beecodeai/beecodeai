import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

// 用 Bun 跑：Node 会把自己的 --env-file 当成入口参数吃掉（Node 26 实测）。
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseArgs, renderMarkdown, runtimeTestDir, selectEngines, skipReason } from './run.mjs'

const script = join(fileURLToPath(new URL('.', import.meta.url)), 'run.mjs')
const ENGINES = [
  { id: 'claude', command: 'claude' },
  { id: 'mimocode', command: 'mimo' },
]

test('parseArgs 读取必填与可选项', () => {
  const options = parseArgs([
    '--env-file=/tmp/acceptance.env',
    '--state=./tmp/state.json',
    '--reviewed=claude=2.1.346,pi=1.10.0',
    '--concurrency=2',
    '--force',
  ])
  assert.equal(options.envFile, '/tmp/acceptance.env')
  assert.equal(options.statePath, './tmp/state.json')
  assert.equal(options.concurrency, 2)
  assert.equal(options.force, true)
  assert.equal(options.install, true)
  assert.deepEqual([...options.reviewed.entries()], [
    ['claude', '2.1.346'],
    ['pi', '1.10.0'],
  ])
})

test('parseArgs 缺 env-file 或相对路径按用法错误退出 2', () => {
  for (const args of [[], ['--env-file=relative.env']]) {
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
})

test('runtimeTestDir 把 mimocode 映射到 mimo 目录', () => {
  assert.equal(runtimeTestDir('mimocode'), 'mimo')
  assert.equal(runtimeTestDir('claude'), 'claude')
})

test('skipReason 只在版本相同、上次通过、日志已审阅且无待核实项时跳过', () => {
  const base = { version: '1.2.3', status: 'passed', reviewedTo: '1.2.3', pendingVerifications: [] }
  const options = { force: false }
  const state = { engines: { claude: { ...base } } }

  assert.equal(skipReason(state, 'claude', '1.2.3', options), 'ok')
  // 版本变了必须重测
  assert.equal(skipReason(state, 'claude', '1.2.4', options), undefined)
  // 上次没通过
  assert.equal(skipReason({ engines: { claude: { ...base, status: 'failed' } } }, 'claude', '1.2.3', options), '上次未通过')
  // 日志没审阅到这个版本
  assert.equal(skipReason({ engines: { claude: { ...base, reviewedTo: '1.2.2' } } }, 'claude', '1.2.3', options), '更新日志未审阅到该版本')
  // 有未完成核实
  assert.equal(
    skipReason({ engines: { claude: { ...base, pendingVerifications: ['windows'] } } }, 'claude', '1.2.3', options),
    '有未完成的核实项',
  )
  // 本次审阅过（--reviewed）也算审阅水位，不用等下一轮
  assert.equal(skipReason({ engines: { claude: { ...base, reviewedTo: null } } }, 'claude', '1.2.3', { force: false, reviewed: new Map([['claude', '1.2.3']]) }), 'ok')
  // 强制重测
  assert.equal(skipReason(state, 'claude', '1.2.3', { force: true }), undefined)
  // 没有上一实例状态
  assert.equal(skipReason({ engines: {} }, 'claude', '1.2.3', options), undefined)
})

test('renderMarkdown 标出跳过原因和需要修复的引擎', () => {
  const markdown = renderMarkdown({
    date: '2026-12-14',
    platform: 'linux',
    daemonSha: 'abc123',
    engines: [
      { engine: 'claude', latestVersion: '2.1.346', action: 'skipped', status: 'passed', skipReason: '版本与上次相同且已审阅通过' },
      {
        engine: 'mimocode',
        latestVersion: '0.1.18',
        action: 'tested',
        status: 'failed',
        unitTests: { passed: true },
        l2: { passed: false },
        versionMismatch: 'L2 实际测试版本 0.1.15，探测最新版 0.1.18',
      },
    ],
  })
  assert.match(markdown, /跳过（版本与上次相同且已审阅通过）/)
  assert.match(markdown, /1 个引擎需要修复.*mimocode/)
})
