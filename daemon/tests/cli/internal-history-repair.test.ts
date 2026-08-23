import { describe, expect, it } from 'vitest'
import { createInternalProgram } from '../../src/cli/entry-programs'

describe('internal Goose history repair command', () => {
  it('requires explicit task and session ids and defaults to dry-run', async () => {
    const program = await createInternalProgram()
    const internal = program.commands.find((command) => command.name() === '__internal')
    const repair = internal?.commands.find((command) => command.name() === 'repair-goose-history')

    expect(repair).toBeDefined()
    expect(repair?.options.map((option) => option.flags)).toEqual([
      '--task-id <id>',
      '--session-id <id>',
      '--apply',
    ])
    expect(
      repair?.options.filter((option) => option.required).map((option) => option.long),
    ).toEqual(['--task-id', '--session-id'])
    expect(repair?.getOptionValue('apply')).toBeUndefined()
  })
})
