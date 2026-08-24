import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const secretKey = /(?:api.?key|base.?url|model)$/i

function normalizedSensitiveValues(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value.length > 0))].sort(
    (left, right) => right.length - left.length,
  )
}

export function redactSensitiveText(value, sensitiveValues = []) {
  return normalizedSensitiveValues(sensitiveValues).reduce(
    (text, sensitive) => text.replaceAll(sensitive, '[REDACTED]'),
    value,
  )
}

function redact(value, sensitiveValues, key = '') {
  if (secretKey.test(key)) return '[REDACTED]'
  if (typeof value === 'string') return redactSensitiveText(value, sensitiveValues)
  if (Array.isArray(value)) return value.map((item) => redact(item, sensitiveValues))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value).map(([name, item]) => [name, redact(item, sensitiveValues, name)]),
  )
}

export async function writeJsonAtomic(path, value, { sensitiveValues = [] } = {}) {
  return await writeTextAtomic(path, `${JSON.stringify(redact(value, sensitiveValues), null, 2)}\n`)
}

export async function writeTextAtomic(path, contents, { sensitiveValues = [] } = {}) {
  await mkdir(resolve(path, '..'), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporaryPath, redactSensitiveText(contents, sensitiveValues), {
      mode: 0o600,
      flag: 'wx',
    })
    await rename(temporaryPath, path)
  } finally {
    await rm(temporaryPath, { force: true })
  }
  return path
}

export async function writeCaseEvidence(reportRoot, caseName, evidence, options) {
  if (!/^[a-z][a-z0-9-]+$/.test(caseName)) throw new Error('Invalid case name')
  return await writeJsonAtomic(
    resolve(reportRoot, 'evidence', `${caseName}.json`),
    evidence,
    options,
  )
}
