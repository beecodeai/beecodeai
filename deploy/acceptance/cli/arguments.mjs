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

/**
 * `run --local` 的引擎范围：`--runtime`（单个）或 `--runtimes`（批量，一次环境跑完）。
 *
 * 批量是日常兼容性检测的主路径：一次构建 + 一次环境 + 顺序跑完整批；
 * 列表顺序就是执行顺序，重复项/空项直接报用法错误，避免静默去重改变语义。
 */
function parseRuntimeTypes(values) {
  const single = values.runtime
  const many = values.runtimes
  if (single !== undefined && many !== undefined) {
    throw new Error('--runtime and --runtimes are mutually exclusive')
  }
  if (many !== undefined) {
    const runtimeTypes = many.split(',').map((value) => value.trim())
    if (runtimeTypes.some((value) => value.length === 0)) {
      throw new Error('--runtimes must not contain empty entries')
    }
    if (new Set(runtimeTypes).size !== runtimeTypes.length) {
      throw new Error('--runtimes must not contain duplicates')
    }
    return runtimeTypes.map(assertRuntimeType)
  }
  return [assertRuntimeType(required(values, 'runtime'))]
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
      'runtimes',
      'profile',
      'env-file',
    ])
    const runtimeTypes = parseRuntimeTypes(values)
    const profile = required(values, 'profile')
    if (!['quick', 'full'].includes(profile)) throw new Error('--profile must be quick or full')
    const envFile = required(values, 'env-file')
    if (!isAbsolute(envFile)) throw new Error('--env-file must be an absolute path')
    return { command: 'run-local', options: { runtimeTypes, profile, envFile, environmentArgs } }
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
