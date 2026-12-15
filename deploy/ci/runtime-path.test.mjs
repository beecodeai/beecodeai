import assert from 'node:assert/strict'
import test from 'node:test'
import { parseRuntimePath, resolveRuntimePath } from './runtime-path.mjs'

test('parseRuntimePath 跳过登录 shell 噪音，取最后一条 {path} JSON', () => {
  const output = [
    '[login-environment] global:/repo/daemon: bash: 无法设定终端进程组 (-1)',
    'bash: 此 shell 中无任务控制',
    '{"path":"/home/u/.local/bin:/usr/bin"}',
    '',
  ].join('\n')
  assert.equal(parseRuntimePath(output), '/home/u/.local/bin:/usr/bin')
})

test('parseRuntimePath 多条 JSON 时取最后一条', () => {
  const output = ['{"path":"/old"}', 'noise', '{"path":"/new"}'].join('\n')
  assert.equal(parseRuntimePath(output), '/new')
})

test('parseRuntimePath 无可解析 JSON 或 path 为空时返回 undefined', () => {
  assert.equal(parseRuntimePath('bash: oops'), undefined)
  assert.equal(parseRuntimePath('{"path":""}'), undefined)
  assert.equal(parseRuntimePath('{"other":1}'), undefined)
})

test('resolveRuntimePath 成功时返回登录环境 PATH', async () => {
  const calls = []
  const run = async (command, args, timeoutMs, env) => {
    calls.push({ command, args, timeoutMs, env })
    return { exitCode: 0, output: 'noise\n{"path":"/p1:/p2"}\n' }
  }
  const path = await resolveRuntimePath({ bunPath: '/bin/bun', env: { PATH: '/x' }, daemonDir: '/repo/daemon', run })
  assert.equal(path, '/p1:/p2')
  assert.equal(calls[0].command, '/bin/bun')
  assert.equal(calls[0].args[0], '/repo/daemon/scripts/print-runtime-path.ts')
})

test('resolveRuntimePath 失败时抛错，不静默退回调用方 PATH', async () => {
  const run = async () => ({ exitCode: 1, output: 'bash: boom' })
  await assert.rejects(
    resolveRuntimePath({ bunPath: '/bin/bun', env: { PATH: '/x' }, daemonDir: '/repo/daemon', run }),
    /解析登录环境 PATH 失败/,
  )
})
