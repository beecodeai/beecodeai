import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { describe, expect, it } from 'vitest'
import { terminateGooseProcess } from '../../../src/runtime/goose/process-cleanup'

describe('terminateGooseProcess', () => {
  it('escalates to SIGKILL and reaps a child that ignores SIGTERM', async () => {
    const child = spawn(process.execPath, [
      '--eval',
      "process.on('SIGTERM', () => {}); process.stdout.write('ready\\n'); setInterval(() => {}, 1_000)",
    ])
    await once(child.stdout!, 'data')

    await expect(terminateGooseProcess(child, 50)).resolves.toBeUndefined()
    expect(child.exitCode).toBeNull()
    expect(child.signalCode).toBe('SIGKILL')
  })
})
