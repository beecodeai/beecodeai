import { delimiter } from 'node:path'
import { describe, expect, it } from 'vitest'
import { buildHeavyEnvironment } from '../../src/services/heavy-environment'
import { taskSessionWrappersDir } from '../../src/services/task-paths'
import { encodeSessionContext } from '../../src/session-context'

const sessionId = 330000
const taskId = 513
const context = encodeSessionContext({
  serverUrl: 'http://127.0.0.1:9627',
  daemonUrl: 'http://127.0.0.1:9628',
  sessionId,
  agentId: 508284,
  taskId,
  computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
})

describe('buildHeavyEnvironment', () => {
  it('removes Session identity and its wrapper directory while preserving caller values', () => {
    const wrappersDir = taskSessionWrappersDir(taskId, sessionId)
    const source = {
      HOME: '/home/user',
      LANG: 'zh_CN.UTF-8',
      PATH: ['/custom/bin', wrappersDir, '/usr/bin', wrappersDir, '/bin'].join(delimiter),
      BEECODEAI_SESSION_CONTEXT: context,
      CUSTOM_VALUE: 'literal value',
      KIMI_MODEL_API_KEY: 'caller-visible-secret',
    }

    expect(buildHeavyEnvironment(source)).toEqual({
      HOME: '/home/user',
      LANG: 'zh_CN.UTF-8',
      PATH: ['/custom/bin', '/usr/bin', '/bin'].join(delimiter),
      CUSTOM_VALUE: 'literal value',
      KIMI_MODEL_API_KEY: 'caller-visible-secret',
    })
    expect(source.BEECODEAI_SESSION_CONTEXT).toBe(context)
  })

  it('preserves a missing PATH for explicit executable calls', () => {
    expect(
      buildHeavyEnvironment({
        HOME: '/home/user',
        BEECODEAI_SESSION_CONTEXT: context,
      }),
    ).toEqual({ HOME: '/home/user' })
  })

  it.each([
    [{ PATH: '/usr/bin' }, '缺少'],
    [{ PATH: '/usr/bin', BEECODEAI_SESSION_CONTEXT: 'not-base64!' }, 'base64url'],
  ])('rejects a missing or invalid Session context', (source, message) => {
    expect(() => buildHeavyEnvironment(source)).toThrow(message)
  })
})
