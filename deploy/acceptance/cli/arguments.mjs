import { isAbsolute } from 'node:path'
import { assertRuntimeType } from '../verifier/runtime-catalog.mjs'

const usage =
  'Usage: beecodeai-runtime-test environment start | verify | run --local | doctor'

function takeOptions(args, names) {
  const values = Object.create(null)
  const rest = []
  for (const argument of args) {
    const match = /^--([a-z-]+)=(.*)$/.exec(argument)
    if (!match || !names.includes(match[1])) {
      rest.push(argument)
      continue
    }
    if (Object.hasOwn(values, match[1])) {
      throw new Error(`--${match[1]} may be specified only once`)
    }
    if (!match[2]) throw new Error(`--${match[1]} requires a value`)
    values[match[1]] = match[2]
  }
  return { values, rest }
}

function required(values, name) {
  const value = values[name]
  if (!value) throw new Error(`--${name} is required`)
  return value
}

function verifierOptions(args, { requireManifest }) {
  const { values, rest } = takeOptions(args, [
    'manifest',
    'runtime',
    'profile',
    'env-file',
    'human-env-file',
  ])
  if (rest.length > 0) throw new Error(`Unknown option: ${rest[0]}`)
  const runtimeType = assertRuntimeType(required(values, 'runtime'))
  const profile = required(values, 'profile')
  if (!['quick', 'full'].includes(profile)) throw new Error('--profile must be quick or full')
  const envFile = required(values, 'env-file')
  if (!isAbsolute(envFile)) throw new Error('--env-file must be an absolute path')
  const manifestPath = requireManifest ? required(values, 'manifest') : undefined
  if (manifestPath !== undefined && !isAbsolute(manifestPath)) {
    throw new Error('--manifest must be an absolute path')
  }
  const humanEnvFile = requireManifest ? required(values, 'human-env-file') : undefined
  if (humanEnvFile !== undefined && !isAbsolute(humanEnvFile)) {
    throw new Error('--human-env-file must be an absolute path')
  }
  return {
    manifestPath,
    runtimeType,
    profile,
    envFile,
    ...(humanEnvFile ? { humanEnvFile } : {}),
  }
}

export function parseCliArguments(argv) {
  const [command, subcommand, ...rest] = argv
  if (command === 'environment') {
    if (subcommand !== 'start') throw new Error(usage)
    return { command: 'environment-start', options: { environmentArgs: rest } }
  }
  if (command === 'run') {
    if (subcommand !== '--local') throw new Error(`run requires --local. ${usage}`)
    const { values, rest: environmentArgs } = takeOptions(rest, [
      'runtime',
      'profile',
      'env-file',
    ])
    const { manifestPath: _manifestPath, ...options } = verifierOptions(
      Object.entries(values).map(([name, value]) => `--${name}=${value}`),
      { requireManifest: false },
    )
    return { command: 'run-local', options: { ...options, environmentArgs } }
  }
  if (command === 'verify') {
    return { command, options: verifierOptions(argv.slice(1), { requireManifest: true }) }
  }
  if (command === 'doctor') {
    const { values, rest: unknown } = takeOptions(argv.slice(1), [
      'manifest',
      'runtime',
      'env-file',
      'human-env-file',
    ])
    if (unknown.length > 0) throw new Error(`Unknown option: ${unknown[0]}`)
    const runtimeType = assertRuntimeType(required(values, 'runtime'))
    const envFile = required(values, 'env-file')
    if (!isAbsolute(envFile)) throw new Error('--env-file must be an absolute path')
    const manifestPath = values.manifest
    if (manifestPath !== undefined && !isAbsolute(manifestPath)) {
      throw new Error('--manifest must be an absolute path')
    }
    const humanEnvFile = manifestPath ? required(values, 'human-env-file') : undefined
    if (humanEnvFile !== undefined && !isAbsolute(humanEnvFile)) {
      throw new Error('--human-env-file must be an absolute path')
    }
    return {
      command,
      options: {
        runtimeType,
        envFile,
        ...(humanEnvFile ? { humanEnvFile } : {}),
        manifestPath,
      },
    }
  }
  if (command === undefined) throw new Error(usage)
  throw new Error(`Unknown command: ${command}. ${usage}`)
}
