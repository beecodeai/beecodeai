import { describe, expect, it } from 'vitest'
import {
  createPublicCommandProgram,
  createRootProgram,
  shouldShowRootHelpByDefault,
} from '../../src/cli/entry-programs'
import { PUBLIC_COMMAND_NAMES, publicCommandCatalog } from '../../src/cli/public-command-catalog'

describe('CLI entry programs', () => {
  it('builds root help from lightweight catalog stubs', () => {
    const program = createRootProgram()
    expect(program.commands.map((command) => command.name())).toEqual(PUBLIC_COMMAND_NAMES)
    expect(program.commands.map((command) => command.description())).toEqual(
      publicCommandCatalog.map((entry) => entry.description),
    )
  })

  it('uses the same root program shape for no arguments and terminal root options', () => {
    expect(shouldShowRootHelpByDefault([])).toBe(true)
    expect(shouldShowRootHelpByDefault(['--json'])).toBe(true)
    expect(shouldShowRootHelpByDefault(['--help'])).toBe(true)
    expect(shouldShowRootHelpByDefault(['--help', 'task'])).toBe(true)
    expect(shouldShowRootHelpByDefault(['unknown-command'])).toBe(false)
  })

  it('renders byte-identical root help for no arguments and --help', async () => {
    const render = async (argv: string[]) => {
      let stdout = ''
      const program = createRootProgram()
        .exitOverride()
        .configureOutput({ writeOut: (value) => (stdout += value) })
      try {
        await program.parseAsync(['node', 'beecodeai', ...argv])
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes('outputHelp')) throw error
      }
      return stdout
    }

    expect(await render([])).toBe(await render(['--help']))
  })

  it('keeps no arguments equivalent to --help when session context is malformed', async () => {
    const previous = process.env.BEECODEAI_SESSION_CONTEXT
    process.env.BEECODEAI_SESSION_CONTEXT = 'invalid!'
    try {
      const program = createRootProgram()
        .exitOverride()
        .configureOutput({ writeOut: () => undefined })
      await expect(program.parseAsync(['node', 'beecodeai'])).resolves.toBe(program)
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_SESSION_CONTEXT
      else process.env.BEECODEAI_SESSION_CONTEXT = previous
    }
  })

  it('reports an unknown public command through Commander unknown-command semantics', async () => {
    const program = createRootProgram(false)
      .exitOverride()
      .configureOutput({ writeErr: () => undefined })
    await expect(
      program.parseAsync(['node', 'beecodeai', 'unknown-command']),
    ).rejects.toMatchObject({
      code: 'commander.unknownCommand',
    })
  })

  it('loads only the selected public command group into its Commander program', async () => {
    const program = await createPublicCommandProgram('task')
    expect(program.commands.map((command) => command.name())).toEqual(['task'])
    expect(program.commands[0].commands.map((command) => command.name())).toContain('get')
  })

  it('keeps attachment as the public name and source module boundary', async () => {
    const program = await createPublicCommandProgram('attachment')
    expect(program.commands.map((command) => command.name())).toEqual(['attachment'])
    expect(program.commands[0].commands.map((command) => command.name())).toContain('upload')
  })
})
