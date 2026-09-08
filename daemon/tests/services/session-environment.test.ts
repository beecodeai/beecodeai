import { delimiter } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildSessionEnvironment,
  installSessionEnvironment,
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
      BASH_ENV: `${wrappersDir}/.beecodeai-bash-env`,
      PATH: [wrappersDir, '/custom/bin', '/usr/bin'].join(delimiter),
    })
  })

  it('prepends the Windows CLI directory without adding the unsupported wrapper directory', () => {
    const result = buildSessionEnvironment(
      {
        HOME: 'C:\\Users\\tester',
        PATH: 'C:\\Tools;C:\\Windows\\System32;C:\\Tools',
      },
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
