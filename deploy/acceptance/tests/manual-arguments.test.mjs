import assert from 'node:assert/strict'
import test from 'node:test'
import { parseManualAcceptanceArguments } from '../environment/manual-arguments.mjs'

test('accepts --env-file and --host in both value forms', () => {
  assert.deepEqual(parseManualAcceptanceArguments(['--env-file=/tmp/a.env']), {
    host: '127.0.0.1',
    envFile: '/tmp/a.env',
  })
  assert.deepEqual(parseManualAcceptanceArguments(['--env-file', '/tmp/a.env']), {
    host: '127.0.0.1',
    envFile: '/tmp/a.env',
  })
  assert.deepEqual(
    parseManualAcceptanceArguments(['--host', '192.0.2.15', '--env-file=/tmp/a.env']),
    { host: '192.0.2.15', envFile: '/tmp/a.env' },
  )
  assert.deepEqual(
    parseManualAcceptanceArguments(['--host=192.0.2.15', '--env-file=/tmp/a.env']),
    { host: '192.0.2.15', envFile: '/tmp/a.env' },
  )
  assert.deepEqual(parseManualAcceptanceArguments(['--host', '--env-file=/tmp/a.env']), {
    host: undefined,
    envFile: '/tmp/a.env',
  })
  assert.deepEqual(parseManualAcceptanceArguments(['--host=', '--env-file=/tmp/a.env']), {
    host: undefined,
    envFile: '/tmp/a.env',
  })
})

test('rejects missing, relative, duplicate and unknown arguments', () => {
  assert.throws(() => parseManualAcceptanceArguments([]), /--env-file must be an absolute path/)
  assert.throws(() => parseManualAcceptanceArguments(['--env-file']), /--env-file requires a value/)
  assert.throws(
    () => parseManualAcceptanceArguments(['--env-file', 'relative.env']),
    /--env-file must be an absolute path/,
  )
  assert.throws(
    () =>
      parseManualAcceptanceArguments(['--env-file=/tmp/a.env', '--env-file=/tmp/b.env']),
    /--env-file may be specified only once/,
  )
  assert.throws(() => parseManualAcceptanceArguments(['--nope']), /Unknown argument: --nope/)
})
