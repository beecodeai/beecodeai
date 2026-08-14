import { Command } from 'commander'
import { beforeEach, expect, it, vi } from 'vitest'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    serverApiCall: vi.fn(),
    output: vi.fn(),
  }
})

import { registerRepoCommands } from '../../src/cli/commands/repo.js'
import { output, serverApiCall } from '../../src/cli/shared.js'

beforeEach(() => vi.clearAllMocks())

it('deletes a Repo through the canonical Server route', async () => {
  vi.mocked(serverApiCall).mockResolvedValue({ deleted: true })
  const program = new Command().exitOverride()
  registerRepoCommands(program)

  await program.parseAsync(['node', 'test', 'repo', 'delete', '--id', 'repo-1'])

  expect(serverApiCall).toHaveBeenCalledWith('repo/delete', { id: 'repo-1' })
  expect(output).toHaveBeenCalledWith({ deleted: true }, expect.any(Function))
})
