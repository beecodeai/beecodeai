import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  BASH_LOGIN_EXEC_SCRIPT,
  buildForeignCommandInvocation,
  buildLoginSeed,
  buildLoginShellInvocation,
  coreutilPath,
  LoginShellCommandError,
  mergeProductPath,
  resolveCorePrefix,
  runLoginShellCommand,
  runLoginShellProcess,
  SYSTEM_LOGIN_PATH,
  withUserCommandPrefix,
} from '../../src/services/login-shell'

function isolatedLoginEnv(home: string): Record<string, string> {
  return buildLoginSeed({
    sourceEnv: {
      HOME: home,
      USER: 'tester',
      LOGNAME: 'tester',
      SHELL: '/bin/bash',
      PATH: '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
    },
  })
}

interface ProcessGroupMarker {
  directory: string
  leader: string
  child: string
}

function createProcessGroupMarker(): ProcessGroupMarker {
  const root = join(process.cwd(), 'tmp', 'login-shell-process-groups')
  mkdirSync(root, { recursive: true })
  const directory = mkdtempSync(join(root, 'case-'))
  return { directory, leader: join(directory, 'leader.pid'), child: join(directory, 'child.pid') }
}

function markerCommand(marker: ProcessGroupMarker, tail: string): string {
  return `echo $$ > ${JSON.stringify(marker.leader)}; sleep 30 & echo $! > ${JSON.stringify(marker.child)}; ${tail}`
}

function expectMarkedProcessGroupGone(marker: ProcessGroupMarker): void {
  const leaderPid = Number(readFileSync(marker.leader, 'utf8'))
  const childPid = Number(readFileSync(marker.child, 'utf8'))
  expect(() => process.kill(childPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  expect(() => process.kill(-leaderPid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
}

function cleanupMarkedProcessGroup(marker: ProcessGroupMarker): void {
  for (const path of [marker.leader, marker.child]) {
    if (!existsSync(path)) continue
    const pid = Number(readFileSync(path, 'utf8'))
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    try {
      process.kill(-pid, 'SIGKILL')
    } catch {}
    try {
      process.kill(pid, 'SIGKILL')
    } catch {}
  }
  rmSync(marker.directory, { recursive: true, force: true })
}

describe('buildLoginSeed', () => {
  it('constructs an exact allowlisted environment instead of inheriting daemon state', () => {
    const seed = buildLoginSeed({
      platform: 'linux',
      sourceEnv: {
        HOME: '/home/test user',
        USER: 'tester',
        LOGNAME: 'tester',
        SHELL: '/bin/zsh',
        LANG: 'en_US.UTF-8',
        LANGUAGE: 'en_US:en',
        LC_ALL: 'C.UTF-8',
        BEECODEAI_ENV: 'v5',
        BUN_FEATURE_FLAG_NO_ORPHANS: '1',
        BEECODEAI_DIR: '/data/beecodeai',
        BEECODEAI_DB_PATH: '/data/beecodeai.db',
        BEECODEAI_PORT: '9689',
        PORT: '9689',
        HOST: '0.0.0.0',
        PATH: '/project/node/bin:/usr/bin',
        NODE_OPTIONS: '--require malicious.js',
        BASH_ENV: '/tmp/bash-env',
        BEECODEAI_AGENT_ID: 'old-agent',
        BEECODEAI_SESSION_CONTEXT: 'must-not-cross-daemon-seed',
        HTTPS_PROXY: 'http://daemon-proxy',
      },
    })

    expect(seed).toEqual({
      HOME: '/home/test user',
      USER: 'tester',
      LOGNAME: 'tester',
      SHELL: '/bin/zsh',
      PATH: SYSTEM_LOGIN_PATH,
      LANG: 'en_US.UTF-8',
      LANGUAGE: 'en_US:en',
      LC_ALL: 'C.UTF-8',
      BUN_FEATURE_FLAG_NO_ORPHANS: '1',
    })
  })

  it('carries the App runtime vars child shells need, without widening the allowlist', () => {
    const runtime = '/data/user/0/app/files/runtime/usr'
    const seed = buildLoginSeed({
      platform: 'android',
      sourceEnv: {
        HOME: '/data/user/0/app/files/data/home',
        USER: 'beecodeai',
        LOGNAME: 'beecodeai',
        SHELL: runtime + '/bin/bash',
        PATH: '/system/bin',
        LD_PRELOAD: runtime + '/lib/libtermux-exec-direct-ld-preload.so',
        TERMUX__PREFIX: runtime,
        TMPDIR: '/data/user/0/app/files/data/tmp',
        ANDROID_ADB_SERVER_PORT: '23107',
        TZDIR: runtime + '/share/zoneinfo',
        SSL_CERT_FILE: runtime + '/etc/tls/cert.pem',
        npm_config_registry: 'https://registry.npmmirror.com',
        PIP_INDEX_URL: 'https://mirrors.aliyun.com/pypi/simple/',
        TERMUX_PKG_NO_MIRROR_SELECT: '1',
        BEE_AGENT_SHELL: '1',
        HTTPS_PROXY: 'http://daemon-proxy',
      },
    })

    // 少了这些，Agent shell 里 `#!/usr/bin/env` 的 git / gh 包装脚本直接 bad interpreter。
    expect(seed).toMatchObject({
      LD_PRELOAD: runtime + '/lib/libtermux-exec-direct-ld-preload.so',
      TERMUX__PREFIX: runtime,
      TMPDIR: '/data/user/0/app/files/data/tmp',
      ANDROID_ADB_SERVER_PORT: '23107',
      TZDIR: runtime + '/share/zoneinfo',
      SSL_CERT_FILE: runtime + '/etc/tls/cert.pem',
      npm_config_registry: 'https://registry.npmmirror.com',
      PIP_INDEX_URL: 'https://mirrors.aliyun.com/pypi/simple/',
      TERMUX_PKG_NO_MIRROR_SELECT: '1',
    })
    // 名单外的 daemon 变量仍然不进会话环境；BEE_AGENT_SHELL 是引擎进程的标记，
    // 进了登录 seed 会让内部 rc 的 shell 也拿用户前缀。
    expect(seed.HTTPS_PROXY).toBeUndefined()
    expect(seed.BEE_AGENT_SHELL).toBeUndefined()
  })

  it('OPENSSL_CONF 只对 Android 透传，其它平台保持原白名单', () => {
    const runtime = '/data/user/0/app/files/runtime/usr'
    const sourceEnv = {
      HOME: '/data/user/0/app/files/data/home',
      USER: 'beecodeai',
      LOGNAME: 'beecodeai',
      SHELL: runtime + '/bin/bash',
      PATH: '/system/bin',
      OPENSSL_CONF: runtime + '/etc/tls/openssl.cnf',
    }
    const android = buildLoginSeed({ platform: 'android', sourceEnv })
    expect(android.OPENSSL_CONF).toBe(runtime + '/etc/tls/openssl.cnf')
    const darwin = buildLoginSeed({ platform: 'darwin', sourceEnv })
    expect(darwin.OPENSSL_CONF).toBeUndefined()
  })

  it('constructs an exact case-insensitive Windows seed with the native host requirements', () => {
    const seed = buildLoginSeed({
      platform: 'win32',
      sourceEnv: {
        home: 'C:\\Users\\tester',
        User: 'tester',
        LOGNAME: 'tester',
        UserProfile: 'C:\\Users\\tester',
        HOMEDRIVE: 'C:',
        HomePath: '\\Users\\tester',
        localappdata: 'C:\\Users\\tester\\AppData\\Local',
        AppData: 'C:\\Users\\tester\\AppData\\Roaming',
        SYSTEMROOT: 'C:\\Windows',
        comspec: 'C:\\Windows\\System32\\cmd.exe',
        ProgramData: 'C:\\ProgramData',
        PathExt: '.COM;.EXE;.BAT;.CMD',
        temp: 'C:\\Users\\tester\\AppData\\Local\\Temp',
        TMP: 'C:\\Temp',
        Path: 'C:\\Users\\tester\\AppData\\Roaming\\npm;C:\\Windows\\System32',
        lang: 'en_US.UTF-8',
        LC_ALL: 'C.UTF-8',
        BUN_FEATURE_FLAG_NO_ORPHANS: '1',
        BEECODEAI_DIR: 'C:\\daemon-state',
        NODE_OPTIONS: '--require malicious.js',
        HTTPS_PROXY: 'http://daemon-proxy',
      },
    })

    expect(seed).toEqual({
      HOME: 'C:\\Users\\tester',
      USER: 'tester',
      LOGNAME: 'tester',
      USERPROFILE: 'C:\\Users\\tester',
      HOMEDRIVE: 'C:',
      HOMEPATH: '\\Users\\tester',
      LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
      APPDATA: 'C:\\Users\\tester\\AppData\\Roaming',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PROGRAMDATA: 'C:\\ProgramData',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      TEMP: 'C:\\Users\\tester\\AppData\\Local\\Temp',
      TMP: 'C:\\Temp',
      PATH: 'C:\\Users\\tester\\AppData\\Roaming\\npm;C:\\Windows\\System32',
      LANG: 'en_US.UTF-8',
      LC_ALL: 'C.UTF-8',
      BUN_FEATURE_FLAG_NO_ORPHANS: '1',
    })
  })

  it.each(['LOCALAPPDATA', 'SystemRoot', 'ComSpec', 'PATH'])(
    'rejects a Windows seed without required %s',
    (missing) => {
      const sourceEnv: NodeJS.ProcessEnv = {
        LOCALAPPDATA: 'C:\\Users\\tester\\AppData\\Local',
        SystemRoot: 'C:\\Windows',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
        PATH: 'C:\\Windows\\System32',
      }
      delete sourceEnv[missing]

      expect(() => buildLoginSeed({ platform: 'win32', sourceEnv })).toThrow(
        `login environment requires ${missing}`,
      )
    },
  )

  it('uses zsh as the macOS login shell when SHELL is absent', () => {
    expect(
      buildLoginSeed({
        platform: 'darwin',
        sourceEnv: { HOME: '/Users/tester', USER: 'tester', LOGNAME: 'tester' },
      }),
    ).toMatchObject({ SHELL: '/bin/zsh' })
  })
})

describe('buildLoginShellInvocation', () => {
  it('uses one fixed bash login exec protocol and preserves argv boundaries', () => {
    const invocation = buildLoginShellInvocation({
      cwd: '/tmp/project with spaces/$literal',
      executable: '/opt/Node Versions/node',
      args: ['worker entry.js', '--value', '$HOME', 'quote\'and"double'],
      env: { HOME: '/home/tester' },
    })

    expect(invocation).toEqual({
      executable: '/bin/bash',
      args: [
        '-lic',
        BASH_LOGIN_EXEC_SCRIPT,
        'beecodeai-login',
        '--',
        '/opt/Node Versions/node',
        'worker entry.js',
        '--value',
        '$HOME',
        'quote\'and"double',
      ],
      cwd: '/tmp/project with spaces/$literal',
      env: { HOME: '/home/tester' },
    })
  })

  it('uses the same fixed login protocol when command stdout is captured on fd 3', () => {
    const invocation = buildLoginShellInvocation({
      cwd: '/tmp/project',
      executable: '/bin/bash',
      args: ['-c', 'printf result'],
      env: { HOME: '/home/tester' },
      stdoutFd3: true,
    })

    expect(invocation.args).toEqual([
      '-lic',
      BASH_LOGIN_EXEC_SCRIPT,
      'beecodeai-login',
      '--stdout-fd3',
      '/bin/bash',
      '-c',
      'printf result',
    ])
  })

  it('uses the account zsh login protocol on macOS without changing argv boundaries', () => {
    const invocation = buildLoginShellInvocation({
      platform: 'darwin',
      cwd: '/Users/tester/project',
      executable: '/usr/local/bin/goose',
      args: ['acp', '--value', '$HOME'],
      env: { HOME: '/Users/tester' },
    })

    expect(invocation.executable).toBe('/bin/zsh')
    expect(invocation.args.slice(0, 4)).toEqual([
      '-lic',
      BASH_LOGIN_EXEC_SCRIPT,
      'beecodeai-login',
      '--',
    ])
    expect(invocation.args.slice(4)).toEqual(['/usr/local/bin/goose', 'acp', '--value', '$HOME'])
  })
})

describe('runLoginShellCommand', () => {
  it('preserves success when a detached background child outlives the leader', async () => {
    const marker = createProcessGroupMarker()
    try {
      await expect(
        runLoginShellCommand({
          cwd: process.cwd(),
          command: markerCommand(marker, 'exit 0'),
          timeoutMs: 2_000,
          captureStdout: true,
          label: 'background-success-test',
        }),
      ).resolves.toEqual(Buffer.alloc(0))
      expectMarkedProcessGroupGone(marker)
    } finally {
      cleanupMarkedProcessGroup(marker)
    }
  })

  it('preserves nonzero exit when a detached background child outlives the leader', async () => {
    const marker = createProcessGroupMarker()
    try {
      await expect(
        runLoginShellCommand({
          cwd: process.cwd(),
          command: markerCommand(marker, 'exit 7'),
          timeoutMs: 2_000,
          captureStdout: true,
          label: 'background-failure-test',
        }),
      ).rejects.toMatchObject({ kind: 'nonzero_exit', exitCode: 7 })
      expectMarkedProcessGroupGone(marker)
    } finally {
      cleanupMarkedProcessGroup(marker)
    }
  })

  it.skipIf(process.platform === 'win32')(
    'preserves timeout when a detached background child holds the process group',
    async () => {
      const marker = createProcessGroupMarker()
      try {
        await expect(
          runLoginShellCommand({
            cwd: process.cwd(),
            command: markerCommand(marker, 'wait'),
            timeoutMs: 25,
            captureStdout: true,
            label: 'background-timeout-test',
          }),
        ).rejects.toMatchObject({ kind: 'timeout' })
        expectMarkedProcessGroupGone(marker)
      } finally {
        cleanupMarkedProcessGroup(marker)
      }
    },
  )

  it.skipIf(process.platform === 'win32')(
    'preserves overflow when a detached background child holds the process group',
    async () => {
      const marker = createProcessGroupMarker()
      try {
        await expect(
          runLoginShellCommand({
            cwd: process.cwd(),
            command: markerCommand(marker, 'printf 12345; wait'),
            timeoutMs: 2_000,
            maxOutputBytes: 4,
            captureStdout: true,
            label: 'background-overflow-test',
          }),
        ).rejects.toMatchObject({
          kind: 'output_overflow',
          stream: 'stdout',
          maxBytes: 4,
        })
        expectMarkedProcessGroupGone(marker)
      } finally {
        cleanupMarkedProcessGroup(marker)
      }
    },
  )

  it('uses an already resolved environment without collecting the profile again', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), 'export SHOULD_NOT_BE_SET=profile\n')
    try {
      const stdout = await runLoginShellCommand({
        cwd: home,
        command: `printf "%s" "\${SHOULD_NOT_BE_SET-unset}"`,
        timeoutMs: 1_000,
        captureStdout: true,
        env: isolatedLoginEnv(home),
        resolvedEnv: { PATH: SYSTEM_LOGIN_PATH },
        label: 'resolved-env-test',
      })

      expect(stdout.toString('utf8')).toBe('unset')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('captures only command stdout and excludes login profile stdout', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), 'printf "PROFILE-NOISE\\n"\n')
    try {
      const stdout = await runLoginShellCommand({
        cwd: home,
        command: 'printf "COMMAND-OUTPUT\\n"',
        timeoutMs: 1_000,
        maxOutputBytes: 1024,
        captureStdout: true,
        env: isolatedLoginEnv(home),
        label: 'capture-test',
      })

      expect(stdout.toString('utf8')).toBe('COMMAND-OUTPUT\n')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('discards command stdout when the caller does not request capture', () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), '')
    const script = [
      `import { runLoginShellCommand } from ${JSON.stringify(join(process.cwd(), 'src/services/login-shell.ts'))}`,
      `void (async () => { await runLoginShellCommand({ cwd: ${JSON.stringify(home)}, command: 'printf BUILD-NOISE', timeoutMs: 1000, env: JSON.parse(process.env.TEST_LOGIN_ENV), label: 'discard-test' }) })()`,
    ].join(';')
    try {
      const stdout = execFileSync(process.execPath, ['-e', script], {
        encoding: 'utf8',
        env: { ...process.env, TEST_LOGIN_ENV: JSON.stringify(isolatedLoginEnv(home)) },
      })

      expect(stdout).toBe('')
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('fails when the command exceeds its timeout', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), '')
    try {
      await expect(
        runLoginShellCommand({
          cwd: home,
          command: 'sleep 1',
          timeoutMs: 10,
          env: isolatedLoginEnv(home),
          label: 'timeout-test',
        }),
      ).rejects.toThrow('timed out')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('fails when captured stdout exceeds the configured limit', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), '')
    try {
      await expect(
        runLoginShellCommand({
          cwd: home,
          command: 'printf 12345',
          timeoutMs: 1_000,
          maxOutputBytes: 4,
          captureStdout: true,
          env: isolatedLoginEnv(home),
          label: 'max-output-test',
        }),
      ).rejects.toThrow('stdout exceeded 4 bytes')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('streams stdout via onStdout without applying the capture overflow limit', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), '')
    const chunks: string[] = []
    try {
      await expect(
        runLoginShellCommand({
          cwd: home,
          command: 'printf 1234567890',
          timeoutMs: 1_000,
          // maxOutputBytes 只在 captureStdout 时生效；流式回调不因输出超过它而失败。
          maxOutputBytes: 4,
          onStdout: (chunk) => chunks.push(chunk.toString('utf8')),
          env: isolatedLoginEnv(home),
          label: 'stream-test',
        }),
      ).resolves.toEqual(Buffer.alloc(0))
      expect(chunks.join('')).toBe('1234567890')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('runLoginShellProcess', () => {
  it('resolves an argv command from login PATH without profile stdout contaminating the result', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    const binDir = join(home, 'bin')
    mkdirSync(binDir)
    writeFileSync(
      join(home, '.bash_profile'),
      'printf "PROFILE-NOISE\\n"\nexport PATH="$HOME/bin:$PATH"\n',
    )
    const executable = join(binDir, 'login-only-tool')
    writeFileSync(executable, '#!/bin/bash\nprintf "%s\\n" "$@"\n')
    chmodSync(executable, 0o755)

    try {
      const stdout = await runLoginShellProcess({
        cwd: home,
        executable: 'login-only-tool',
        args: ['first argument', '$literal'],
        timeoutMs: 1_000,
        maxOutputBytes: 1024,
        captureStdout: true,
        env: isolatedLoginEnv(home),
        label: 'argv-test',
      })

      expect(stdout.toString('utf8')).toBe('first argument\n$literal\n')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('runLoginShellProcess structured diagnostic capture', () => {
  it('does not report the fixed Bash no-TTY job-control diagnostics', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), '')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await runLoginShellProcess({
        cwd: home,
        executable: '/bin/true',
        timeoutMs: 1_000,
        env: isolatedLoginEnv(home),
        label: 'job-control-filter-test',
      })

      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('reports non-job-control profile diagnostics with their collection owner', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), 'printf "PROFILE-WARNING\\n" >&2\n')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      await runLoginShellProcess({
        cwd: home,
        executable: '/bin/true',
        timeoutMs: 1_000,
        env: isolatedLoginEnv(home),
        label: 'profile-diagnostic-test',
      })

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('PROFILE-WARNING'))
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(home))
    } finally {
      warn.mockRestore()
      await rm(home, { recursive: true, force: true })
    }
  })

  it('separates command stderr from login-profile noise', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(
      join(home, '.bash_profile'),
      'printf "PROFILE-OUT\n"\nprintf "PROFILE-ERR\n" >&2\n',
    )
    const executable = join(home, 'tool')
    writeFileSync(executable, '#!/bin/bash\nprintf "COMMAND-OUT\n"\nprintf "COMMAND-ERR\n" >&2\n')
    chmodSync(executable, 0o755)

    try {
      const result = await runLoginShellProcess({
        cwd: home,
        executable,
        timeoutMs: 1_000,
        maxOutputBytes: 1024,
        maxStderrBytes: 1024,
        captureStdout: true,
        captureStderr: true,
        env: isolatedLoginEnv(home),
        label: 'stderr-capture-test',
      })

      expect(result.stdout.toString('utf8')).toBe('COMMAND-OUT\n')
      expect(result.stderr.toString('utf8')).toBe('COMMAND-ERR\n')
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('reports a structured stderr output overflow without returning partial output', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), '')
    const executable = join(home, 'tool')
    writeFileSync(executable, '#!/bin/bash\nprintf 12345 >&2\n')
    chmodSync(executable, 0o755)

    try {
      await expect(
        runLoginShellProcess({
          cwd: home,
          executable,
          timeoutMs: 1_000,
          maxOutputBytes: 1024,
          maxStderrBytes: 4,
          captureStdout: true,
          captureStderr: true,
          env: isolatedLoginEnv(home),
          label: 'stderr-overflow-test',
        }),
      ).rejects.toMatchObject({
        name: LoginShellCommandError.name,
        kind: 'output_overflow',
        stream: 'stderr',
        maxBytes: 4,
      })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it('preserves exit 127 and command stderr as a structured nonzero failure', async () => {
    const home = mkdtempSync(join(tmpdir(), 'login-shell-home-'))
    writeFileSync(join(home, '.bash_profile'), '')
    const executable = join(home, 'tool')
    writeFileSync(executable, '#!/bin/bash\nprintf "COMMAND-NOT-FOUND\n" >&2\nexit 127\n')
    chmodSync(executable, 0o755)

    try {
      await expect(
        runLoginShellProcess({
          cwd: home,
          executable,
          timeoutMs: 1_000,
          maxOutputBytes: 1024,
          maxStderrBytes: 1024,
          captureStdout: true,
          captureStderr: true,
          env: isolatedLoginEnv(home),
          label: 'exit-127-test',
        }),
      ).rejects.toMatchObject({
        name: LoginShellCommandError.name,
        kind: 'nonzero_exit',
        exitCode: 127,
        stderr: Buffer.from('COMMAND-NOT-FOUND\n'),
      })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform === 'win32')(
    'classifies a binary that cannot be executed as a structured spawn failure',
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'login-shell-spawn-'))
      const executable = join(home, 'broken-binary')
      writeFileSync(executable, 'not an executable image\n')
      chmodSync(executable, 0o755)

      try {
        await expect(
          runLoginShellProcess({
            cwd: home,
            executable,
            timeoutMs: 1_000,
            captureStdout: true,
            discardStderr: true,
            resolvedEnv: { PATH: '/usr/bin:/bin' },
            label: 'unexecutable-binary-test',
          }),
        ).rejects.toMatchObject({
          name: LoginShellCommandError.name,
          kind: 'spawn',
        })
      } finally {
        await rm(home, { recursive: true, force: true })
      }
    },
  )
})

describe('mergeProductPath', () => {
  it('puts the product bin first without reordering user toolchain entries', () => {
    const dirs = mergeProductPath(
      { PATH: '/Users/user/.local/share/mise/shims:/opt/homebrew/bin:/usr/bin:/bin' },
      'darwin',
    ).PATH.split(':')

    expect(dirs[0]).toBe(join(homedir(), '.local', 'bin'))
    expect(dirs.indexOf('/Users/user/.local/share/mise/shims')).toBeLessThan(
      dirs.indexOf('/usr/bin'),
    )
    expect(dirs.indexOf('/opt/homebrew/bin')).toBeLessThan(dirs.indexOf('/usr/bin'))
    expect(new Set(dirs).size).toBe(dirs.length)
  })

  it('appends system directories only when the captured PATH lost them', () => {
    const dirs = mergeProductPath({ PATH: '/custom/bin' }, 'linux').PATH.split(':')

    expect(dirs).toEqual([
      join(homedir(), '.local', 'bin'),
      '/custom/bin',
      ...SYSTEM_LOGIN_PATH.split(':'),
    ])
  })

  it('Android 的 ~/.local/linux/bin 紧跟产品 bin，排在用户前缀与核心 bin 之前', () => {
    const savedPrefix = process.env.PREFIX
    const savedUserPrefix = process.env.BEE_TERMUX_USER_PREFIX
    const corePrefix = '/data/user/0/app/files/runtime/usr'
    const userPrefix = '/data/user/0/app/files/data/termux/rootfs/data/data/com.termux/files/usr'
    process.env.PREFIX = corePrefix
    process.env.BEE_TERMUX_USER_PREFIX = userPrefix
    try {
      const dirs = mergeProductPath({}, 'android').PATH.split(':')

      expect(dirs).toEqual([
        join(homedir(), '.local', 'bin'),
        join(homedir(), '.local', 'linux', 'bin'),
        `${userPrefix}/bin`,
        `${corePrefix}/bin`,
        '/system/bin',
      ])
    } finally {
      if (savedPrefix === undefined) delete process.env.PREFIX
      else process.env.PREFIX = savedPrefix
      if (savedUserPrefix === undefined) delete process.env.BEE_TERMUX_USER_PREFIX
      else process.env.BEE_TERMUX_USER_PREFIX = savedUserPrefix
    }
  })

  it('返回给 worker/命令的环境用用户前缀的 PREFIX，采集 seed 不变', () => {
    const userPrefix = '/data/user/0/app/files/data/termux/rootfs/data/data/com.termux/files/usr'
    const collected = { PREFIX: '/data/user/0/app/files/runtime/usr', PATH: '/system/bin' }
    expect(withUserCommandPrefix(collected, 'android', userPrefix).PREFIX).toBe(userPrefix)
    expect(withUserCommandPrefix(collected, 'android', undefined)).toEqual(collected)
    expect(withUserCommandPrefix(collected, 'linux', userPrefix)).toEqual(collected)
  })

  it('登录协议在执行命令前把 PREFIX 切到用户前缀，rc 阶段不受影响', () => {
    // 协议脚本必须把 export 放在每个分支的 exec 之前：bash 先以登录 shell source 核心 rc，
    // 之后才切 PREFIX；启动环境（seed）不变。
    const pattern =
      /; if \[ -n "\$\{BEE_TERMUX_USER_PREFIX:-\}" \]; then PREFIX=\$BEE_TERMUX_USER_PREFIX; export PREFIX; fi; exec /g
    expect(BASH_LOGIN_EXEC_SCRIPT.match(pattern)?.length).toBe(4)
    expect(BASH_LOGIN_EXEC_SCRIPT).not.toContain('exec "$@" &&')
    // 环境 seed 不能预先改 PREFIX：登录 shell 的 rc 依赖核心 PREFIX。
    const seed = buildLoginSeed({
      platform: 'android',
      sourceEnv: {
        HOME: '/data/user/0/app/files/data/home',
        USER: 'beecodeai',
        LOGNAME: 'beecodeai',
        SHELL: '/data/user/0/app/files/runtime/usr/bin/bash',
        PATH: '/system/bin',
        PREFIX: '/data/user/0/app/files/runtime/usr',
        BEE_TERMUX_USER_PREFIX:
          '/data/user/0/app/files/data/termux/rootfs/data/data/com.termux/files/usr',
      },
    })
    expect(seed.PREFIX).toBe('/data/user/0/app/files/runtime/usr')
    expect(seed.BEE_TERMUX_USER_PREFIX).toBe(
      '/data/user/0/app/files/data/termux/rootfs/data/data/com.termux/files/usr',
    )
  })

  it('prepends the Windows product root, Git for Windows dirs and known engine dirs, keeping the semicolon separator', () => {
    const local = join(homedir(), '.local')
    const localAppData = process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
    expect(mergeProductPath({ PATH: 'C:\\Windows;C:\\Tools' }, 'win32').PATH).toBe(
      [
        local,
        join(local, 'git', 'cmd'),
        join(local, 'git', 'bin'),
        join(homedir(), '.kimi-code', 'bin'),
        join(homedir(), '.mimocode', 'bin'),
        join(localAppData, 'qwen-code', 'bin'),
        'C:\\Windows',
        'C:\\Tools',
      ].join(';'),
    )
  })
})

describe('resolveCorePrefix', () => {
  it('优先 env.PREFIX，其次 daemon 进程环境', () => {
    expect(resolveCorePrefix({ PREFIX: '/data/app/files/runtime/usr' })).toBe(
      '/data/app/files/runtime/usr',
    )
  })
})

describe('buildForeignCommandInvocation', () => {
  it('Android 交给兼容层的显式入口 linux-run，参数用 -- 分隔', () => {
    expect(
      buildForeignCommandInvocation(
        'android',
        '/data/app/files/home/.local/bin/tea',
        ['login', 'add'],
        { PREFIX: '/data/app/files/runtime/usr' },
      ),
    ).toEqual({
      executable: '/data/app/files/runtime/usr/bin/linux-run',
      args: ['--', '/data/app/files/home/.local/bin/tea', 'login', 'add'],
    })
  })

  it('目标以 - 开头也不会被入口当成选项', () => {
    expect(
      buildForeignCommandInvocation('android', '-weird', [], {
        PREFIX: '/data/app/files/runtime/usr',
      }).args,
    ).toEqual(['--', '-weird'])
  })

  it('桌面端直接 exec，不额外包一层', () => {
    expect(buildForeignCommandInvocation('linux', '/usr/bin/git', ['--version'], {})).toEqual({
      executable: '/usr/bin/git',
      args: ['--version'],
    })
  })

  it('不修改调用方传入的 args 数组', () => {
    const args = ['--version']
    buildForeignCommandInvocation('android', '/x/tea', args, { PREFIX: '/p' })
    expect(args).toEqual(['--version'])
  })
})

describe('coreutilPath', () => {
  it('Android 用随包 coreutils 绝对路径，其它平台保持裸名', () => {
    if (process.platform === 'android') return
    expect(coreutilPath('cp', { PREFIX: '/data/app/files/runtime/usr' })).toBe('cp')
  })
})

