import { delimiter } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildSessionEnvironment,
  installSessionEnvironment,
  sessionLeadingBinDir,
  withAgentShellPrefix,
} from '../../src/services/session-environment'
import { taskSessionWrappersDir } from '../../src/services/task-paths'

const sessionContext = 'encoded-session-context'

describe('buildSessionEnvironment', () => {
  it('preserves the trusted login environment, installs context, and prepends POSIX wrappers', () => {
    const wrappersDir = taskSessionWrappersDir(1001, 191146)
    const loginEnv = {
      HOME: '/home/user',
      PATH: ['/custom/bin', wrappersDir, '/usr/bin', '/custom/bin'].join(delimiter),
      CUSTOM_VALUE: 'literal value',
      BEECODEAI_SESSION_CONTEXT: 'stale-context',
      BEECODEAI_AGENT_ID: 'old-agent',
      BEECODEAI_TASK_ID: 'old-task',
      BEECODEAI_TASK_DIR: '/old/task',
      BEECODEAI_PORT: 'old-port',
      BEECODEAI_ENV: 'v5',
      BEECODEAI_DIR: '/production/data',
      BEECODEAI_DB_PATH: '/production/db.sqlite',
      BEECODEAI_DAEMON_URL: 'http://127.0.0.1:9689',
      HOST: '0.0.0.0',
      PORT: '9689',
    }

    const result = buildSessionEnvironment(loginEnv, {
      wrappersDir,
      cliBinDir: '/version',
      platform: 'linux',
      sessionContext,
    })

    expect(result).toEqual({
      ...loginEnv,
      BEECODEAI_SESSION_CONTEXT: sessionContext,
      PATH: [wrappersDir, '/custom/bin', '/usr/bin'].join(delimiter),
    })
  })

  it('prepends the Windows CLI directory without adding the unsupported wrapper directory', () => {
    const result = buildSessionEnvironment(
      { HOME: 'C:\\Users\\tester', PATH: 'C:\\Tools;C:\\Windows\\System32;C:\\Tools' },
      {
        wrappersDir: 'C:\\sessions\\wrappers',
        cliBinDir: 'C:\\BeeCodeAI\\versions\\v1',
        platform: 'win32',
        sessionContext,
      },
    )

    expect(result.PATH).toBe('C:\\BeeCodeAI\\versions\\v1;C:\\Tools;C:\\Windows\\System32')
    expect(result.PATH).not.toContain('sessions\\wrappers')
    expect(result.BEECODEAI_SESSION_CONTEXT).toBe(sessionContext)
  })
})

describe('sessionLeadingBinDir', () => {
  it('returns the session wrapper directory on POSIX', () => {
    expect(
      sessionLeadingBinDir({
        wrappersDir: '/sessions/wrappers',
        cliBinDir: '/managed/bin',
        platform: 'linux',
      }),
    ).toBe('/sessions/wrappers')
    expect(
      sessionLeadingBinDir({
        wrappersDir: '/sessions/wrappers',
        cliBinDir: '/managed/bin',
        platform: 'darwin',
      }),
    ).toBe('/sessions/wrappers')
  })

  it('returns the product CLI directory on Windows', () => {
    expect(
      sessionLeadingBinDir({
        wrappersDir: 'C:\\sessions\\wrappers',
        cliBinDir: 'C:\\BeeCodeAI\\versions\\v1',
        platform: 'win32',
      }),
    ).toBe('C:\\BeeCodeAI\\versions\\v1')
  })
})

describe('installSessionEnvironment', () => {
  it('removes login-only keys absent from the finalized session environment', () => {
    const target: NodeJS.ProcessEnv = {
      OLD_LOGIN_VALUE: 'remove-me',
      KEEP: 'old',
    }

    installSessionEnvironment(target, { KEEP: 'new', ADDED: 'yes' })

    expect(target).toEqual({ KEEP: 'new', ADDED: 'yes' })
  })
})

describe('withAgentShellPrefix', () => {
  const env = {
    HOME: '/data/home',
    PREFIX: '/data/files/runtime/usr',
    BEE_TERMUX_USER_PREFIX: '/data/files/data/termux/rootfs/data/data/com.termux/files/usr',
    npm_config_globalconfig: '/data/files/runtime/usr/etc/npmrc',
  }

  it('points the engine PREFIX at the user prefix and marks the Agent shell on Android', () => {
    // 标记给兼容层看：node 脚本引擎（Pi/DSH 等）自身是核心目标，exec 时 PREFIX 会被改回核心，
    // 只有带标记的 Agent shell 才保留用户前缀。
    expect(withAgentShellPrefix(env, 'android')).toEqual({
      ...env,
      PREFIX: env.BEE_TERMUX_USER_PREFIX,
      BEE_AGENT_SHELL: '1',
    })
  })

  it('leaves other platforms untouched', () => {
    expect(withAgentShellPrefix(env, 'linux')).toBe(env)
  })

  it('leaves Android without a user prefix untouched', () => {
    const coreOnly = { HOME: '/data/home', PREFIX: '/data/files/runtime/usr' }
    expect(withAgentShellPrefix(coreOnly, 'android')).toBe(coreOnly)
  })
})
