import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import {
  parseArguments,
  prepareComputerIdentity,
  readDeferredComputerId,
} from '../environment/public.mjs'

test('parseArguments defaults every service port to random loopback', () => {
  assert.deepEqual(parseArguments([]), {
    keepData: false,
    host: '127.0.0.1',
    serverPort: undefined,
    daemonPort: undefined,
    webappPort: undefined,
    deferComputer: false,
    seed: true,
    acceptanceEnvFile: undefined,
  })
})

test('parseArguments treats a bare --host as automatic host detection', () => {
  assert.equal(parseArguments(['--host']).host, undefined)
  assert.equal(parseArguments(['--host=']).host, undefined)
  assert.equal(parseArguments(['--host', '--keep-data']).host, undefined)
  assert.equal(parseArguments(['--host', '192.0.2.15']).host, '192.0.2.15')
})

test('parseArguments accepts explicit host and independent service ports', () => {
  assert.deepEqual(
    parseArguments([
      '--keep-data',
      '--host',
      '192.0.2.10',
      '--server-port',
      '16301',
      '--daemon-port',
      '16901',
      '--webapp-port',
      '13801',
    ]),
    {
      keepData: true,
      host: '192.0.2.10',
      serverPort: 16301,
      daemonPort: 16901,
      webappPort: 13801,
      deferComputer: false,
      seed: true,
      acceptanceEnvFile: undefined,
    },
  )
})

test('parseArguments accepts deferred Computer handoff without changing other defaults', () => {
  assert.deepEqual(parseArguments(['--defer-computer']), {
    keepData: false,
    host: '127.0.0.1',
    serverPort: undefined,
    daemonPort: undefined,
    webappPort: undefined,
    deferComputer: true,
    seed: true,
    acceptanceEnvFile: undefined,
  })
})

test('parseArguments defaults to seeding and accepts --no-seed plus an absolute acceptance env file', () => {
  assert.equal(parseArguments([]).seed, true)
  assert.equal(parseArguments(['--no-seed']).seed, false)
  assert.equal(
    parseArguments(['--acceptance-env-file', '/tmp/acceptance.env']).acceptanceEnvFile,
    '/tmp/acceptance.env',
  )
  assert.throws(
    () => parseArguments(['--acceptance-env-file']),
    /--acceptance-env-file requires a value/,
  )
  assert.throws(
    () => parseArguments(['--acceptance-env-file', 'relative.env']),
    /--acceptance-env-file must be an absolute path/,
  )
})

test('parseArguments accepts --name=value for every option', () => {
  assert.deepEqual(
    parseArguments([
      '--host=192.0.2.15',
      '--server-port=12345',
      '--webapp-port=12346',
      '--acceptance-env-file=/tmp/acceptance.env',
    ]),
    {
      keepData: false,
      host: '192.0.2.15',
      serverPort: 12345,
      daemonPort: undefined,
      webappPort: 12346,
      deferComputer: false,
      seed: true,
      acceptanceEnvFile: '/tmp/acceptance.env',
    },
  )
  assert.throws(() => parseArguments(['--keep-data=1']), /--keep-data does not take a value/)
})

test('readDeferredComputerId accepts one ID and rejects deadline, EOF, duplicate and oversized input', async () => {
  assert.equal(await readDeferredComputerId(Readable.from(['17\n'])), 17)
  const pending = new PassThrough()
  await assert.rejects(readDeferredComputerId(pending, { timeoutMs: 5 }), /deadline exceeded/)
  pending.destroy()
  await assert.rejects(readDeferredComputerId(Readable.from([])), /ended before a Computer ID/)
  await assert.rejects(readDeferredComputerId(Readable.from(['17\n18\n'])), /exactly one/)
  await assert.rejects(readDeferredComputerId(Readable.from(['invalid\n'])), /invalid/)
})

test('prepareComputerIdentity preserves default create and validates deferred Server identity', async () => {
  assert.equal(
    await prepareComputerIdentity({
      deferComputer: false,
      input: Readable.from([]),
      createComputer: async () => ({ computerId: 11 }),
      getComputer: async () => assert.fail('default path must not read deferred identity'),
    }),
    11,
  )
  assert.equal(
    await prepareComputerIdentity({
      deferComputer: true,
      input: Readable.from(['12\n']),
      createComputer: async () => assert.fail('deferred path must not create a Computer'),
      getComputer: async (id) => ({ id }),
    }),
    12,
  )
  await assert.rejects(
    prepareComputerIdentity({
      deferComputer: true,
      input: Readable.from(['13\n']),
      createComputer: async () => assert.fail('deferred path must not create a Computer'),
      getComputer: async () => ({ id: 14 }),
    }),
    /does not match Server state/,
  )
})

test('parseArguments rejects unknown, repeated, missing, invalid and duplicate ports', () => {
  assert.throws(() => parseArguments(['--port', '1234']), /Unknown argument: --port/)
  assert.equal(parseArguments(['--host']).host, undefined)
  assert.throws(
    () => parseArguments(['--host', 'a', '--host', 'b']),
    /Host may be specified only once/,
  )
  assert.throws(
    () => parseArguments(['--server-port', '0']),
    /server port must be an integer from 1 to 65535/,
  )
  assert.throws(
    () => parseArguments(['--daemon-port', '1.5']),
    /daemon port must be an integer from 1 to 65535/,
  )
  assert.throws(
    () => parseArguments(['--webapp-port', '65536']),
    /webapp port must be an integer from 1 to 65535/,
  )
  assert.throws(
    () => parseArguments(['--server-port', '12000', '--daemon-port', '12000']),
    /Service ports must be distinct/,
  )
})
