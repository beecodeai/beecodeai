import { delimiter } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BIN_DIR } from '../../src/services/exec-utils'
import {
  buildSessionEnvironment,
  installSessionEnvironment,
} from '../../src/services/session-environment'
import { taskRoot, taskSessionWrappersDir } from '../../src/services/task-paths'

describe('buildSessionEnvironment', () => {
  it('preserves login env and only replaces BeeCodeAI identity plus owned PATH prefixes', () => {
    const wrappersDir = taskSessionWrappersDir('task-1', 'session-1')
    const loginEnv = {
      HOME: '/home/user',
      PATH: ['/custom/bin', wrappersDir, '/usr/bin', BIN_DIR, '/custom/bin'].join(delimiter),
      CUSTOM_VALUE: 'literal value',
      BEECODEAI_AGENT_ID: 'old-agent',
      BEECODEAI_TASK_ID: 'old-task',
      BEECODEAI_TASK_DIR: '/old/task',
      BEECODEAI_PORT: 'old-port',
    }

    const result = buildSessionEnvironment(loginEnv, {
      agentId: 'agent-1',
      taskId: 'task-1',
      sessionId: 'session-1',
      port: '9689',
    })

    expect(result).toEqual({
      HOME: '/home/user',
      PATH: [wrappersDir, BIN_DIR, '/custom/bin', '/usr/bin', '/custom/bin'].join(delimiter),
      CUSTOM_VALUE: 'literal value',
      BEECODEAI_AGENT_ID: 'agent-1',
      BEECODEAI_TASK_ID: 'task-1',
      BEECODEAI_TASK_DIR: taskRoot('task-1'),
      BEECODEAI_PORT: '9689',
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
