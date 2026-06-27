/**
 * daemon.ts 端口解析测试
 *
 * 覆盖 parsePortFromExecStart 的各种 ExecStart 字符串格式
 */

import { describe, expect, it } from 'vitest'
import { parsePortFromExecStart } from '../../src/cli/shared.js'

describe('parsePortFromExecStart', () => {
  it('解析 systemd 标准输出（--port 空格分隔）', () => {
    const execStart =
      '{ path=/usr/bin/node ; argv[]=/usr/bin/node --import tsx /cli/index.ts daemon run --port 9688 ; ignore_errors=no }'
    expect(parsePortFromExecStart(execStart)).toBe(9688)
  })

  it('解析 --port=9628 等号格式', () => {
    const execStart = 'argv[]=/usr/bin/node daemon run --port=9628'
    expect(parsePortFromExecStart(execStart)).toBe(9628)
  })

  it('解析开发端口 9628', () => {
    const execStart = '... daemon run --port 9628 ; ...'
    expect(parsePortFromExecStart(execStart)).toBe(9628)
  })

  it('无 --port 参数返回 null', () => {
    const execStart = 'argv[]=/usr/bin/node daemon run'
    expect(parsePortFromExecStart(execStart)).toBe(null)
  })

  it('空字符串返回 null', () => {
    expect(parsePortFromExecStart('')).toBe(null)
  })

  it('ExecStart 查询失败返回空（实际场景）', () => {
    expect(parsePortFromExecStart('')).toBe(null)
  })
})
