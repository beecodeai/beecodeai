import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { CACHE_DIR, execFileAsync } from './exec-utils'

let cowSupported: boolean | null = null

export async function detectCoWSupport(): Promise<boolean> {
  if (cowSupported !== null) return cowSupported

  await mkdir(CACHE_DIR, { recursive: true })
  const testFile = join(CACHE_DIR, '.cow-test')
  const copyFile = `${testFile}.copy`
  try {
    await writeFile(testFile, 'beecodeai-cow-probe\n')
    await execFileAsync('cp', ['--reflink=always', testFile, copyFile])
    cowSupported = true
  } catch {
    cowSupported = false
  } finally {
    await rm(testFile, { force: true }).catch(() => undefined)
    await rm(copyFile, { force: true }).catch(() => undefined)
  }

  return cowSupported
}
