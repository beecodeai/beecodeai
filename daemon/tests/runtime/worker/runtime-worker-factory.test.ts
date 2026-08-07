import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanStaleLease,
  resolveWorkerStartupTimeoutMs,
} from '../../../src/runtime/worker/runtime-worker-factory'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      chmodSync(dir, 0o700)
    } catch {
      // 恢复可写以便清理
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('cleanStaleLease', () => {
  it('treats a missing lease as idempotent success (ENOENT ignored)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'))
    dirs.push(dir)
    const storePath = join(dir, 's.sqlite')

    expect(() => cleanStaleLease(storePath, 's1')).not.toThrow()
  })

  it('removes an existing stale lease file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'))
    dirs.push(dir)
    const storePath = join(dir, 's.sqlite')
    const leasePath = `${storePath}.writer-lease`
    writeFileSync(leasePath, '{"pid":99999}')

    cleanStaleLease(storePath, 's1')

    expect(existsSync(leasePath)).toBe(false)
  })

  it('throws on non-ENOENT unlink failure (does not silently swallow)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lease-'))
    dirs.push(dir)
    const storePath = join(dir, 's.sqlite')
    writeFileSync(`${storePath}.writer-lease`, '{"pid":99999}')
    // 目录去写权限 → unlink 抛 EACCES（非 ENOENT）
    chmodSync(dir, 0o500)

    try {
      expect(() => cleanStaleLease(storePath, 's1')).toThrow(/failed to clean stale writer-lease/)
    } finally {
      chmodSync(dir, 0o700)
    }
  })
})

describe('resolveWorkerStartupTimeoutMs', () => {
  it('allows the generic Runtime startup path to finish a 30s server readiness check', () => {
    expect(resolveWorkerStartupTimeoutMs(false)).toBe(45_000)
  })

  it('adds the full repository initialization budget before Runtime startup', () => {
    expect(resolveWorkerStartupTimeoutMs(true)).toBe(165_000)
  })
})
