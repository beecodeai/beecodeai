import { describe, expect, it } from 'vitest'
import { expandWindowsVariables, readValue } from '../../src/services/windows-registry-path'

describe('readValue — reg export 解析', () => {
  it('解 REG_EXPAND_SZ（hex(2)，UTF-16LE）并展开变量', () => {
    // "%SystemRoot%\system32" 的 UTF-16LE 字节
    const text = Buffer.from('%SystemRoot%\\system32', 'utf16le')
      .toString('hex')
      .match(/../g)!
      .join(',')
    const exportText = `Windows Registry Editor Version 5.00\r\n\r\n[HKEY_LOCAL_MACHINE\\...]\r\n"Path"=hex(2):${text}\r\n`

    expect(readValue(exportText, 'Path', { SystemRoot: 'C:\\Windows' })).toBe(
      'C:\\Windows\\system32',
    )
  })

  it('解 REG_SZ 的带引号字符串', () => {
    const exportText = '"Path"="C:\\Program Files\\Git\\bin;D:\\tools"\r\n'
    expect(readValue(exportText, 'Path', {})).toBe('C:\\Program Files\\Git\\bin;D:\\tools')
  })

  it('未定义的变量原样保留', () => {
    expect(expandWindowsVariables('%NOPE%\\bin', {})).toBe('%NOPE%\\bin')
  })

  it('没有该值时返回 undefined', () => {
    expect(readValue('"Path2"="x"', 'Path', {})).toBeUndefined()
  })
})
