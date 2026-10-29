import assert from 'node:assert/strict'
import process from 'node:process'
import test from 'node:test'
import { buildDaemonRuntimeConfiguration } from '../environment/product-config.mjs'

test('leaves HOME and PATH to the acceptance host environment', () => {
  const configuration = buildDaemonRuntimeConfiguration(
    {
      daemonServerUrl: 'http://127.0.0.1:41001',
      daemonBindHost: '127.0.0.1',
      daemonPort: 41002,
    },
    { daemonDataRoot: '/tmp/runtime-test/daemon' },
    {
      computerId: 42,
      serverUrl: 'http://127.0.0.1:41001',
      computerToken: `42.${'x'.repeat(43)}`,
    },
  )

  assert.equal(Object.hasOwn(configuration.env, 'HOME'), false)
  assert.equal(Object.hasOwn(configuration.env, 'PATH'), false)
  assert.equal(configuration.env.BEECODEAI_DIR, '/tmp/runtime-test/daemon')
  // 兜底：验收环境默认 5 分钟 idle；宿主显式设置（如自动场景 120000）时透传。
  assert.equal(
    configuration.env.BEECODEAI_IDLE_TIMEOUT_MS,
    process.env.BEECODEAI_IDLE_TIMEOUT_MS ?? '300000',
  )
  assert.deepEqual(configuration.config, {
    computerId: 42,
    serverUrl: 'http://127.0.0.1:41001',
    computerToken: `42.${'x'.repeat(43)}`,
  })
})
