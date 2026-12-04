import { isAbsolute } from 'node:path'

function takeValue(argv, index, name) {
  const argument = argv[index]
  const separator = argument.indexOf('=')
  if (separator >= 0) {
    const value = argument.slice(separator + 1)
    if (!value) throw new Error(`${name} requires a value`)
    return { value, next: index }
  }
  const value = argv[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${name} requires a value`)
  return { value, next: index + 1 }
}

/** 解析 manual-acceptance 参数，同时接受 `--name value` 与 `--name=value` 两种写法。 */
export function parseManualAcceptanceArguments(argv) {
  const result = { host: '127.0.0.1', envFile: undefined }
  const seen = new Set()
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--host' || argument.startsWith('--host=')) {
      if (seen.has('host')) throw new Error('--host may be specified only once')
      seen.add('host')
      // 不带值（`--host` / `--host=`）表示自动探测可达地址；带值仍按显式地址处理。
      if (argument === '--host') {
        const value = argv[index + 1]
        const hasValue = value !== undefined && !value.startsWith('--')
        result.host = hasValue ? value : undefined
        if (hasValue) index += 1
      } else {
        result.host = argument.slice('--host='.length) || undefined
      }
      continue
    }
    if (argument === '--env-file' || argument.startsWith('--env-file=')) {
      if (seen.has('envFile')) throw new Error('--env-file may be specified only once')
      seen.add('envFile')
      const { value, next } = takeValue(argv, index, '--env-file')
      if (!isAbsolute(value)) throw new Error('--env-file must be an absolute path')
      result.envFile = value
      index = next
      continue
    }
    throw new Error(`Unknown argument: ${argument}`)
  }
  if (!result.envFile) throw new Error('--env-file must be an absolute path')
  return result
}
