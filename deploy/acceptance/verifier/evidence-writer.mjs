import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const secretKey = /(?:api.?key|base.?url|model)$/i

function redact(value, key = '') {
  if (secretKey.test(key)) return '[REDACTED]'
  if (Array.isArray(value)) return value.map((item) => redact(item))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, redact(item, name)]))
}

export async function writeJsonAtomic(path, value) {
  return await writeTextAtomic(path, `${JSON.stringify(redact(value), null, 2)}\n`)
}

export async function writeTextAtomic(path, contents) {
  await mkdir(resolve(path, '..'), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporaryPath, contents, {
      mode: 0o600,
      flag: 'wx',
    })
    await rename(temporaryPath, path)
  } finally {
    await rm(temporaryPath, { force: true })
  }
  return path
}

export async function writeCaseEvidence(reportRoot, caseName, evidence) {
  if (!/^[a-z][a-z0-9-]+$/.test(caseName)) throw new Error('Invalid case name')
  return await writeJsonAtomic(resolve(reportRoot, 'evidence', `${caseName}.json`), evidence)
}
