import { describe, expect, it } from 'vitest'
import { PUBLIC_COMMAND_NAMES } from '../../src/cli/public-command-catalog'
import { runCli } from '../../src/cli/run-cli'

describe('public command entry', () => {
  it.each(PUBLIC_COMMAND_NAMES)(
    '%s help is assembled through runCli without context',
    async (command) => {
      const result = await runCli({
        argv: [command, '--help'],
        env: {},
        fetch: async () => {
          throw new Error('command help must not fetch')
        },
      })

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain(`Usage: beecodeai ${command}`)
      expect(result.requests).toEqual([])
    },
  )

  it('documents the upload limit and the workfile alternative in attachment help', async () => {
    const result = await runCli({
      argv: ['attachment', 'upload', '--help'],
      env: {},
      fetch: async () => {
        throw new Error('command help must not fetch')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('最大 10 MiB')
    expect(result.stdout).toContain('beecodeai workfile create')
    expect(result.requests).toEqual([])
  })

  it('lists the task-card workflow actions in comment help', async () => {
    const result = await runCli({
      argv: ['comment', 'create', '--help'],
      env: {},
      fetch: async () => {
        throw new Error('command help must not fetch')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('proposal')
    expect(result.stdout).toContain('acceptance')
    expect(result.stdout).toContain('confirm')
    expect(result.stdout).toContain('rediscuss')
    expect(result.requests).toEqual([])
  })
})
