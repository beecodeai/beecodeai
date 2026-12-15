import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appDatabaseUrl,
  bootstrapCode,
  buildContainerRunArgs,
  hostServerArch,
  parseArgs,
  runId,
  waitForServerReady,
  writeEnvFile,
} from './run-server-image-e2e.mjs'

test('parseArgs：默认部署代号、显式参数与非法输入', () => {
  assert.deepEqual(parseArgs([]), { deployment: 'qa' })
  assert.deepEqual(
    parseArgs(['--image', 'beecodeai-server:abc', '--deployment', 'dev', '--port', '19630']),
    { image: 'beecodeai-server:abc', deployment: 'dev', port: 19630 },
  )
  assert.throws(() => parseArgs(['--image']), /needs a value/)
  assert.throws(() => parseArgs(['--port', '0']), /TCP port/)
  assert.throws(() => parseArgs(['--deployment', 'QA!']), /\[a-z0-9-\]/)
  assert.throws(() => parseArgs(['--unknown', 'x']), /unexpected argument/)
})

test('hostServerArch：只接受 docker 架构名', () => {
  assert.equal(hostServerArch('x64'), 'amd64')
  assert.equal(hostServerArch('arm64'), 'arm64')
  assert.throws(() => hostServerArch('ia32'), /unsupported/)
})

test('appDatabaseUrl：替换库名并保留凭据，库名白名单', () => {
  const url = appDatabaseUrl('postgres://role:TEST_ONLY_FAKE_pw@127.0.0.1:5417/postgres', 'beecodeai_test_rci1')
  assert.equal(new URL(url).pathname, '/beecodeai_test_rci1')
  assert.equal(new URL(url).username, 'role')
  assert.throws(() => appDatabaseUrl('postgres://role:TEST_ONLY_FAKE_pw@host/postgres', 'bad-name'), /invalid managed database name/)
})

test('runId 与 bootstrapCode：满足服务端约束', () => {
  const id = runId()
  assert.match(id, /^ci[0-9a-f]+$/)
  const code = bootstrapCode()
  assert.equal(code.length, 8)
  assert.match(code, /^[a-z0-9]{8}$/)
})

test('buildContainerRunArgs：host 网络、挂载、环境变量排序且不丢字段', () => {
  const args = buildContainerRunArgs({
    image: 'beecodeai-server:build1',
    name: 'beecodeai-server-e2e-ci1',
    env: { B_ENV: '2', A_ENV: '1' },
    attachmentsDir: '/tmp/attach',
  })
  assert.deepEqual(args.slice(0, 8), [
    'run',
    '--detach',
    '--name',
    'beecodeai-server-e2e-ci1',
    '--network',
    'host',
    '--volume',
    '/tmp/attach:/var/lib/beecodeai-server/attachments',
  ])
  assert.deepEqual(args.slice(8, 12), ['--env', 'A_ENV=1', '--env', 'B_ENV=2'])
  assert.equal(args.at(-1), 'beecodeai-server:build1')
})

test('writeEnvFile：0600 且行尾有换行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'server-image-e2e-test-'))
  try {
    const path = join(dir, 'human.env')
    writeEnvFile(path, ['A=1', 'B=2'])
    assert.equal(readFileSync(path, 'utf8'), 'A=1\nB=2\n')
    assert.equal(statSync(path).mode & 0o777, 0o600)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waitForServerReady：ready 前重试，超时报最后状态', async () => {
  const responses = [{ ready: false, state: 'database_failed', error: 'migration_failed' }, { ready: true, state: 'ready' }]
  const health = await waitForServerReady('http://127.0.0.1:1', {
    fetchImpl: async () => ({ json: async () => responses.shift() }),
    sleep: async () => {},
    timeoutMs: 5000,
  })
  assert.equal(health.ready, true)
  await assert.rejects(
    () =>
      waitForServerReady('http://127.0.0.1:1', {
        fetchImpl: async () => ({ json: async () => ({ ready: false, state: 'database_failed', error: 'migration_failed' }) }),
        sleep: async () => {},
        timeoutMs: 20,
      }),
    /did not become ready .*state=database_failed/,
  )
})
