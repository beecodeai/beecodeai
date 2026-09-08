import assert from 'node:assert/strict'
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
  assert.deepEqual(configuration.config, {
    computerId: 42,
    serverUrl: 'http://127.0.0.1:41001',
    computerToken: `42.${'x'.repeat(43)}`,
  })
})
