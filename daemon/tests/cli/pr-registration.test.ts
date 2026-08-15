import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { Command } from 'commander'
import { describe, expect, it } from 'vitest'
import { registerPullRequestCommands } from '../../src/cli/commands/pr.js'

describe('pr CLI registration', () => {
  it('exposes the pr command group in top-level help', () => {
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', resolve('src/cli/index.ts'), '--help'],
      { encoding: 'utf8' },
    )

    expect(output).toMatch(/^\s*pr\s+Pull Request 管理$/m)
  })

  it('explains privileged cross-task merge permission', () => {
    const program = new Command()
    registerPullRequestCommands(program)
    const merge = program.commands
      .find((command) => command.name() === 'pr')
      ?.commands.find((command) => command.name() === 'merge')
    let help = ''
    merge?.configureOutput({ writeOut: (text) => (help += text) })
    merge?.outputHelp()
    expect(help).toContain('特权任务的当前在岗 executor 可跨任务合并')
  })
})
