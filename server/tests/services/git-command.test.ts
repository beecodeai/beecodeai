import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readGitCommand, runGitCommand } from '../../src/services/git-command'
import { buildLoginSeed } from '../../src/services/login-shell'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'git-login-home-'))
  const binDir = join(home, 'bin')
  mkdirSync(binDir)
  writeFileSync(
    join(home, '.bash_profile'),
    'printf "PROFILE-NOISE\\n"\nexport PATH="$HOME/bin:$PATH"\n',
  )
  const git = join(binDir, 'git')
  writeFileSync(git, '#!/bin/bash\nprintf "git:%s\\n" "$*"\n')
  chmodSync(git, 0o755)
})

afterEach(() => {
  rmSync(home, { recursive: true, force: true })
})

describe('runGitCommand', () => {
  it('uses the login-shell git and returns only git stdout', async () => {
    const stdout = await readGitCommand(['remote', 'get-url', 'origin'], {
      cwd: home,
      timeoutMs: 1_000,
      env: buildLoginSeed({
        sourceEnv: { HOME: home, USER: 'tester', LOGNAME: 'tester', LANG: 'C.UTF-8' },
      }),
    })

    expect(stdout).toBe('git:remote get-url origin\n')
  })

  it('reports clearly when git is missing from the user login PATH', async () => {
    writeFileSync(join(home, '.bash_profile'), 'export PATH="$HOME/empty-bin"\n')
    mkdirSync(join(home, 'empty-bin'))

    await expect(
      runGitCommand(['clone', '/source', '/target'], {
        cwd: home,
        timeoutMs: 1_000,
        env: buildLoginSeed({
          sourceEnv: { HOME: home, USER: 'tester', LOGNAME: 'tester', LANG: 'C.UTF-8' },
        }),
      }),
    ).rejects.toThrow('git was not found in the user login PATH')
  })
})
