import { describe, expect, it } from 'vitest'
import { PUBLIC_COMMAND_NAMES, publicCommandCatalog } from '../../src/cli/public-command-catalog'
import { runCli } from '../../src/cli/run-cli'

describe('CLI entry program', () => {
  it('renders the catalog through the sole invocation entry without context or fetch', async () => {
    const result = await runCli({
      argv: ['--help'],
      env: { BEECODEAI_SESSION_CONTEXT: 'malformed' },
      fetch: async () => {
        throw new Error('help must not fetch')
      },
    })

    expect(result.exitCode).toBe(0)
    for (const entry of publicCommandCatalog) expect(result.stdout).toContain(entry.name)
    expect(PUBLIC_COMMAND_NAMES).toHaveLength(publicCommandCatalog.length)
    expect(result.requests).toEqual([])
  })

  it('reports unknown commands at the same invocation boundary', async () => {
    const result = await runCli({
      argv: ['unknown-command'],
      env: {},
      fetch: async () => Response.json({}),
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('unknown-command')
  })
})
