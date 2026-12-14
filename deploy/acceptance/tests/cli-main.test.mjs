import assert from 'node:assert/strict'
import test from 'node:test'
import { executeCli } from '../cli/main.mjs'

test('dispatches a canonical command and maps a failed report to exit code 1', async () => {
  const calls = []
  const code = await executeCli(
    [
      'verify',
      '--manifest=/workspace/environment.json',
      '--runtime=claude',
      '--profile=quick',
      '--env-file=/workspace/provider.env',
      '--human-env-file=/workspace/human.env',
    ],
    {
      handlers: {
        verify: async (options) => {
          calls.push(options)
          return { report: { status: 'failed' } }
        },
      },
      writeError: () => assert.fail('unexpected error output'),
    },
  )
  assert.equal(code, 1)
  assert.equal(calls[0].runtimeType, 'claude')
})

test('maps invalid arguments to exit code 2 and infrastructure failures to 3', async () => {
  const errors = []
  assert.equal(
    await executeCli([], {
      handlers: {},
      writeError: (message) => errors.push(message),
    }),
    2,
  )
  assert.equal(
    await executeCli(['doctor', '--runtime=claude', '--env-file=/provider.env'], {
      handlers: { doctor: async () => Promise.reject(new Error('offline')) },
      writeError: (message) => errors.push(message),
    }),
    3,
  )
  assert.deepEqual(errors, [
    'Usage: beecodeai-runtime-test environment start | verify | run --local | doctor',
    'offline',
  ])
})

test('maps unavailable and invalid reports to infrastructure exit code 3', async () => {
  for (const status of ['unavailable', 'invalid']) {
    assert.equal(
      await executeCli(
        [
          'verify',
          '--manifest=/workspace/environment.json',
          '--runtime=claude',
          '--profile=quick',
          '--env-file=/workspace/provider.env',
          '--human-env-file=/workspace/human.env',
        ],
        {
          handlers: { verify: async () => ({ report: { status } }) },
          writeError: () => assert.fail('unexpected error output'),
        },
      ),
      3,
    )
  }
})

test('maps a batch suite status to the same exit codes as a single report', async () => {
  const outputs = []
  for (const [status, expected] of [
    ['passed', 0],
    ['failed', 1],
    ['unavailable', 3],
    ['invalid', 3],
  ]) {
    assert.equal(
      await executeCli(
        ['run', '--local', '--runtime=claude', '--profile=quick', '--env-file=/workspace/provider.env'],
        {
          handlers: {
            'run-local': async () => ({
              suite: { status },
              paths: { json: '/reports/suite.json', markdown: '/reports/suite.md' },
            }),
          },
          writeOutput: (line) => outputs.push(line),
          writeError: () => assert.fail('unexpected error output'),
        },
      ),
      expected,
    )
  }
  assert.deepEqual(outputs, Array(4).fill('Report: /reports/suite.md'))
})
