import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  collectDescendantPids,
  createRuntimeVerificationProbe,
} from '../../../src/runtime/verification/process-probe'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('runtime verification process probe', () => {
  it('creates an executable POSIX nonce probe without naming a Runtime tool', () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-probe-'))
    roots.push(root)
    mkdirSync(root, { recursive: true })

    const probe = createRuntimeVerificationProbe({
      workdir: root,
      nonce: 'nonce-123',
      durationSeconds: 30,
      platform: 'linux',
    })

    const script = readFileSync(probe.scriptPath, 'utf8')
    expect(script).toContain('nonce-123')
    expect(script).toContain('sleep 30')
    expect(statSync(probe.scriptPath).mode & 0o111).not.toBe(0)
    expect(probe.command).toContain(probe.scriptPath)
    expect(probe.command).not.toMatch(/bash|tool/i)
  })

  it('collects only the probe root and its descendant closure', () => {
    expect(
      collectDescendantPids(20, [
        { pid: 10, parentPid: 1 },
        { pid: 20, parentPid: 10 },
        { pid: 21, parentPid: 20 },
        { pid: 22, parentPid: 21 },
        { pid: 30, parentPid: 10 },
      ]),
    ).toEqual([20, 21, 22])
  })

  it('waits for the POSIX probe descendant before declaring it started', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-probe-'))
    roots.push(root)
    const readProcesses = vi
      .fn<() => Array<{ pid: number; parentPid: number }>>()
      .mockReturnValueOnce([{ pid: 20, parentPid: 10 }])
      .mockReturnValue([
        { pid: 20, parentPid: 10 },
        { pid: 21, parentPid: 20 },
      ])
    const probe = createRuntimeVerificationProbe({
      workdir: root,
      nonce: 'stable-tree',
      durationSeconds: 30,
      platform: 'linux',
      readProcesses,
    })
    writeFileSync(join(root, '.beecodeai-runtime-probe-stable-tree.pid'), '20')
    writeFileSync(join(root, '.beecodeai-runtime-probe-stable-tree.started'), 'stable-tree')

    await expect(probe.waitStarted(500)).resolves.toBe(20)
    expect(readProcesses).toHaveBeenCalledTimes(2)
  })
})
