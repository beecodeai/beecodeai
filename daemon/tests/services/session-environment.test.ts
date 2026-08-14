import { delimiter } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BIN_DIR } from '../../src/services/exec-utils'
import {
  buildSessionEnvironment,
  installSessionEnvironment,
} from '../../src/services/session-environment'
import { taskSessionWrappersDir } from '../../src/services/task-paths'

describe('buildSessionEnvironment', () => {
  it('preserves the trusted login environment while only reordering PATH', () => {
    const wrappersDir = taskSessionWrappersDir('task-1', 'session-1')
    const loginEnv = {
      HOME: '/home/user',
      PATH: ['/custom/bin', wrappersDir, '/usr/bin', BIN_DIR, '/custom/bin'].join(delimiter),
      CUSTOM_VALUE: 'literal value',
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
      nodeExecutable: '/managed/node',
      daemonPath: '/daemon/bin:/custom/bin',
    })

    expect(result).toEqual({
      ...loginEnv,
      PATH: [wrappersDir, BIN_DIR, '/custom/bin', '/usr/bin', '/daemon/bin'].join(delimiter),
      NODE: '/managed/node',
    })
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
