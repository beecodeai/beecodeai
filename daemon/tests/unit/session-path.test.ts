/**
 * session-path 单测 — 各 runtime 会话 PATH 前置 WRAPPERS_DIR/BIN_DIR 的单一真相源
 *
 * 被测：src/services/session-path.ts 的 prependBinDir、buildBeecodeaiContextEnv
 *
 * 覆盖点：claude/codebuddy 通过本助手前置 WRAPPERS_DIR 和 BIN_DIR；
 * WRAPPERS_DIR 排在 BIN_DIR 前面，确保渲染后的 guard wrapper 优先命中；
 * OpenCode/Mimo 继承 daemon 全局 process.env.PATH（daemon 启动时已含 BIN_DIR）。
 */
import { describe, expect, it } from 'vitest'
import { BIN_DIR } from '../../src/services/exec-utils'
import { buildOpencodeSpawnEnv } from '../../src/services/opencode-server'
import { WRAPPERS_DIR } from '../../src/services/real-bin'
import { buildBeecodeaiContextEnv, prependBinDir } from '../../src/services/session-path'
import { taskRoot } from '../../src/services/task-paths'

describe('prependBinDir', () => {
  it('把 WRAPPERS_DIR 和 BIN_DIR 前置到给定 PATH', () => {
    expect(prependBinDir('/usr/bin:/bin')).toBe(`${WRAPPERS_DIR}:${BIN_DIR}:/usr/bin:/bin`)
  })

  it('WRAPPERS_DIR 排在 BIN_DIR 前面（渲染后 wrapper 优先命中）', () => {
    const result = prependBinDir('/usr/bin')
    const wrappersIdx = result.indexOf(`${WRAPPERS_DIR}:`)
    const binIdx = result.indexOf(`${BIN_DIR}:`)
    expect(wrappersIdx).toBeLessThan(binIdx)
  })

  it('空 base → 仅 WRAPPERS_DIR:BIN_DIR，无尾随冒号', () => {
    expect(prependBinDir('')).toBe(`${WRAPPERS_DIR}:${BIN_DIR}`)
  })

  it('未传 base → 回退 process.env.PATH', () => {
    const saved = process.env.PATH
    process.env.PATH = '/opt/x'
    try {
      expect(prependBinDir()).toBe(`${WRAPPERS_DIR}:${BIN_DIR}:/opt/x`)
    } finally {
      process.env.PATH = saved
    }
  })
})

describe('OpenCode/Mimo server env 继承（buildOpencodeSpawnEnv）', () => {
  it('完整继承 baseEnv 的 PATH（daemon PATH 含 BIN_DIR）', () => {
    const base = { PATH: `${BIN_DIR}:/usr/bin`, HOME: '/home/x' } as NodeJS.ProcessEnv
    const env = buildOpencodeSpawnEnv(base, 'MIMO_CFG', { a: 1 })
    expect(env.PATH).toBe(`${BIN_DIR}:/usr/bin`)
    expect(env.HOME).toBe('/home/x')
  })

  it('注入 config 到指定 env 变量，不污染 PATH', () => {
    const base = { PATH: '/usr/bin' } as NodeJS.ProcessEnv
    const env = buildOpencodeSpawnEnv(base, 'MIMO_CFG', { a: 1 })
    expect(env.MIMO_CFG).toBe('{"a":1}')
    expect(env.PATH).toBe('/usr/bin')
  })

  it('contextEnv 注入 task 级环境变量', () => {
    const base = { PATH: '/usr/bin' } as NodeJS.ProcessEnv
    const contextEnv = { BEECODEAI_TASK_DIR: '/data/tasks/t1', BEECODEAI_TASK_ID: 't1' }
    const env = buildOpencodeSpawnEnv(base, 'MIMO_CFG', { a: 1 }, contextEnv)
    expect(env.BEECODEAI_TASK_DIR).toBe('/data/tasks/t1')
    expect(env.BEECODEAI_TASK_ID).toBe('t1')
    expect(env.MIMO_CFG).toBe('{"a":1}')
  })
})

describe('buildBeecodeaiContextEnv', () => {
  it('注入 agentId、taskId 和 taskDir', () => {
    const env = buildBeecodeaiContextEnv({ agentId: 'agent-x', taskId: 'task-1' })
    expect(env.BEECODEAI_AGENT_ID).toBe('agent-x')
    expect(env.BEECODEAI_TASK_ID).toBe('task-1')
    expect(env.BEECODEAI_TASK_DIR).toBe(taskRoot('task-1'))
  })

  it('无 taskId 时不注入 BEECODEAI_TASK_ID 和 BEECODEAI_TASK_DIR', () => {
    const env = buildBeecodeaiContextEnv({ agentId: 'agent-x' })
    expect(env.BEECODEAI_AGENT_ID).toBe('agent-x')
    expect(env.BEECODEAI_TASK_ID).toBeUndefined()
    expect(env.BEECODEAI_TASK_DIR).toBeUndefined()
  })

  it('注入 BEECODEAI_PORT from process.env.PORT', () => {
    const saved = process.env.PORT
    process.env.PORT = '9629'
    delete process.env.BEECODEAI_PORT
    try {
      const env = buildBeecodeaiContextEnv({})
      expect(env.BEECODEAI_PORT).toBe('9629')
      expect(env.BEECODEAI_AGENT_ID).toBeUndefined()
    } finally {
      process.env.PORT = saved
    }
  })

  it('BEECODEAI_PORT 优先于 PORT', () => {
    const savedPort = process.env.PORT
    process.env.PORT = '9629'
    process.env.BEECODEAI_PORT = '9999'
    try {
      const env = buildBeecodeaiContextEnv({})
      expect(env.BEECODEAI_PORT).toBe('9999')
    } finally {
      process.env.PORT = savedPort
      delete process.env.BEECODEAI_PORT
    }
  })

  it('无端口时不注入 BEECODEAI_PORT', () => {
    const saved = process.env.PORT
    delete process.env.PORT
    delete process.env.BEECODEAI_PORT
    try {
      const env = buildBeecodeaiContextEnv({})
      expect(env.BEECODEAI_PORT).toBeUndefined()
    } finally {
      process.env.PORT = saved
    }
  })
})
