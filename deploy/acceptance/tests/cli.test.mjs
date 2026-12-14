import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCliArguments } from '../cli/arguments.mjs'

test('parses the four canonical command forms', () => {
  assert.deepEqual(parseCliArguments(['environment', 'start', '--keep-data']), {
    command: 'environment-start',
    options: { environmentArgs: ['--keep-data'] },
  })
  assert.deepEqual(
    parseCliArguments([
      'verify',
      '--manifest=/workspace/environment.json',
      '--runtime=claude',
      '--profile=quick',
      '--env-file=/workspace/provider.env',
      '--human-env-file=/workspace/human.env',
    ]),
    {
      command: 'verify',
      options: {
        manifestPath: '/workspace/environment.json',
        runtimeType: 'claude',
        profile: 'quick',
        envFile: '/workspace/provider.env',
        humanEnvFile: '/workspace/human.env',
      },
    },
  )
  assert.deepEqual(
    parseCliArguments([
      'run',
      '--local',
      '--runtime=codex',
      '--profile=full',
      '--env-file=/workspace/provider.env',
    ]),
    {
      command: 'run-local',
      options: {
        runtimeTypes: ['codex'],
        profile: 'full',
        envFile: '/workspace/provider.env',
        environmentArgs: [],
      },
    },
  )
  assert.deepEqual(
    parseCliArguments([
      'run',
      '--local',
      '--runtimes=claude,codex,codebuddy',
      '--profile=quick',
      '--env-file=/workspace/provider.env',
      '--seed',
    ]),
    {
      command: 'run-local',
      options: {
        runtimeTypes: ['claude', 'codex', 'codebuddy'],
        profile: 'quick',
        envFile: '/workspace/provider.env',
        environmentArgs: ['--seed'],
      },
    },
  )
  assert.deepEqual(
    parseCliArguments([
      'doctor',
      '--runtime=deepseekharness',
      '--env-file=/workspace/provider.env',
    ]),
    {
      command: 'doctor',
      options: {
        runtimeType: 'deepseekharness',
        envFile: '/workspace/provider.env',
        manifestPath: undefined,
      },
    },
  )
})

test('rejects obsolete and incomplete command forms', () => {
  assert.throws(() => parseCliArguments(['l3']), /Unknown command/)
  assert.throws(() => parseCliArguments(['environment']), /Usage:/)
  assert.throws(() => parseCliArguments(['run']), /requires --local/)
  assert.throws(() => parseCliArguments(['verify', '--local']), /Unknown option/)
  assert.throws(
    () =>
      parseCliArguments([
        'verify',
        '--manifest=/workspace/environment.json',
        '--runtime=claude',
        '--profile=quick',
        '--env-file=/workspace/provider.env',
      ]),
    /--human-env-file is required/,
  )
  assert.throws(
    () =>
      parseCliArguments([
        'verify',
        '--manifest=relative.json',
        '--runtime=claude',
        '--profile=quick',
        '--env-file=/workspace/provider.env',
        '--human-env-file=/workspace/human.env',
      ]),
    /absolute path/,
  )
  assert.throws(
    () =>
      parseCliArguments([
        'run',
        '--local',
        '--runtime=unknown',
        '--profile=quick',
        '--env-file=/workspace/provider.env',
      ]),
    /Unsupported runtime/,
  )
  assert.throws(
    () =>
      parseCliArguments([
        'run',
        '--local',
        '--runtime=claude',
        '--runtimes=claude,codex',
        '--profile=quick',
        '--env-file=/workspace/provider.env',
      ]),
    /mutually exclusive/,
  )
  assert.throws(
    () =>
      parseCliArguments([
        'run',
        '--local',
        '--runtimes=claude,,codex',
        '--profile=quick',
        '--env-file=/workspace/provider.env',
      ]),
    /empty entries/,
  )
  assert.throws(
    () =>
      parseCliArguments([
        'run',
        '--local',
        '--runtimes=claude,codex,claude',
        '--profile=quick',
        '--env-file=/workspace/provider.env',
      ]),
    /duplicates/,
  )
  assert.throws(
    () =>
      parseCliArguments([
        'run',
        '--local',
        '--profile=quick',
        '--env-file=/workspace/provider.env',
      ]),
    /--runtime is required/,
  )
})
