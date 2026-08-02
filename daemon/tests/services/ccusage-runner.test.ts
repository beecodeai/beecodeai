import { describe, expect, it, vi } from 'vitest'
import { createCcusageRunner } from '../../src/services/ccusage-runner'

describe('createCcusageRunner', () => {
  it('runs the packaged CLI through Node with fixed offline JSON arguments', async () => {
    const execute = vi.fn(async () => '{"daily":[],"totals":null}')
    const runner = createCcusageRunner({
      cliPath: '/app/node_modules/ccusage/src/cli.js',
      execute,
      timeoutMs: 15_000,
    })

    await expect(
      runner('claude', 'daily', {
        since: '2026-07-27',
        until: '2026-08-02',
        timezone: 'Asia/Shanghai',
      }),
    ).resolves.toEqual({ daily: [], totals: null })

    expect(execute).toHaveBeenCalledWith(
      process.execPath,
      [
        '/app/node_modules/ccusage/src/cli.js',
        'claude',
        'daily',
        '--since',
        '2026-07-27',
        '--until',
        '2026-08-02',
        '--timezone',
        'Asia/Shanghai',
        '--offline',
        '--no-cost',
        '--json',
      ],
      15_000,
    )
  })

  it('reports invalid JSON from ccusage instead of hiding it', async () => {
    const runner = createCcusageRunner({
      cliPath: '/ccusage/cli.js',
      execute: async () => 'not json',
    })

    await expect(
      runner('codex', 'session', {
        since: '2026-07-27',
        until: '2026-08-02',
        timezone: 'Asia/Shanghai',
      }),
    ).rejects.toThrow('ccusage codex session returned invalid JSON')
  })
})
