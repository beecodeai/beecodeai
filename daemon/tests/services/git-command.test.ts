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

    // 只校验「stdout 就是 git 自己输出的那一行」：登录 profile 的 PROFILE-NOISE 不能混进来。
    // 前面的 -c 是 runGitCommand 固定加的非交互开关，具体取值由 git-command-scope.test.ts 断言，
    // 这里不重复，免得开关增减时这条用例跟着红。
    expect(stdout).toMatch(/^git:(?:-c \S+ )*remote get-url origin\n$/)
  })

  it('falls back to system git when the login PATH loses system directories', async () => {
    writeFileSync(join(home, '.bash_profile'), 'export PATH="$HOME/empty-bin"\n')
    mkdirSync(join(home, 'empty-bin'))

    const stdout = await readGitCommand(['--version'], {
      cwd: home,
      timeoutMs: 1_000,
      env: buildLoginSeed({
        sourceEnv: { HOME: home, USER: 'tester', LOGNAME: 'tester', LANG: 'C.UTF-8' },
      }),
    })

    expect(stdout).toMatch(/^git version /)
  })

  it('reports clearly when the login shell cannot run git', async () => {
    writeFileSync(join(home, 'bin', 'git'), '#!/bin/bash\nexit 127\n')
    chmodSync(join(home, 'bin', 'git'), 0o755)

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
