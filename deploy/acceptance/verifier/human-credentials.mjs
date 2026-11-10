import { readFile, stat } from 'node:fs/promises'

const fields = new Set([
  'BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT',
  'BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD',
])

export async function loadHumanCredentials(path) {
  const file = await stat(path)
  if ((file.mode & 0o077) !== 0) {
    throw new Error('Human acceptance env file permissions must be 0600 or stricter')
  }
  const values = Object.create(null)
  for (const line of (await readFile(path, 'utf8')).split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid Human acceptance env line')
    const name = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (!fields.has(name)) throw new Error(`Unknown Human acceptance env key: ${name}`)
    if (Object.hasOwn(values, name)) throw new Error(`Duplicate Human acceptance env key: ${name}`)
    if (!value) throw new Error(`Human acceptance env key is empty: ${name}`)
    values[name] = value
  }
  for (const name of fields) {
    if (!Object.hasOwn(values, name)) throw new Error(`Missing Human acceptance env key: ${name}`)
  }
  return {
    account: values.BEECODEAI_ACCEPTANCE_HUMAN_ACCOUNT,
    password: values.BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD,
  }
}
