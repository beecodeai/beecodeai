import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { expandWindowsVariables, readValue } from '../../src/services/windows-registry-path'

const fixturePath = fileURLToPath(new URL('../fixtures/win-registry-env.reg', import.meta.url))

/** 把字符串编成 reg export 的 hex(2) 行（含折行），用于复现真实格式。 */
function toFoldedHex(value: string, perLine = 12): string {
  const buffer = Buffer.from(value, 'utf16le')
  const bytes: string[] = []
  for (const byte of buffer) bytes.push(byte.toString(16).padStart(2, '0'))
  const chunks: string[] = []
  for (let index = 0; index < bytes.length; index += perLine) {
    chunks.push(bytes.slice(index, index + perLine).join(','))
  }
  return chunks.join(',\\\r\n  ')
}

describe('readValue — reg export 解析', () => {
  it('解折行的 REG_EXPAND_SZ（hex(2)）并展开变量', () => {
    const folded = toFoldedHex('%SystemRoot%\\system32;%SystemRoot%\\System32\\Wbem')
    const text = `Windows Registry Editor Version 5.00\r\n\r\n[HKEY_LOCAL_MACHINE\\...]\r\n"Path"=hex(2):${folded}\r\n`

    expect(readValue(text, 'Path', { SystemRoot: 'C:\\Windows' })).toBe(
      'C:\\Windows\\system32;C:\\Windows\\System32\\Wbem',
    )
  })

  it('多段续行不会截断（拼接后的条目数与原文一致）', () => {
    const original = Array.from({ length: 40 }, (_, i) => `%SystemRoot%\\dir${i}`).join(';')
    const text = `"Path"=hex(2):${toFoldedHex(original, 8)}\r\n`

    const parsed = readValue(text, 'Path', { SystemRoot: 'C:\\Windows' })
    expect(parsed?.split(';')).toHaveLength(40)
    expect(parsed).toBe(original.replaceAll('%SystemRoot%', 'C:\\Windows'))
  })

  it('解 REG_SZ 的带引号字符串', () => {
    const text = '"Path"="C:\\Program Files\\Git\\bin;D:\\tools"\r\n'
    expect(readValue(text, 'Path', {})).toBe('C:\\Program Files\\Git\\bin;D:\\tools')
  })

  it('真实 reg export 片段：机器 PATH 完整解析且包含已知条目', () => {
    const text = readFileSync(fixturePath, 'utf8')
    const parsed = readValue(text, 'Path', { SystemRoot: 'C:\\Windows' })

    expect(parsed).toBeDefined()
    expect(parsed!.split(';').length).toBeGreaterThan(3)
    expect(parsed).toContain('C:\\Windows\\system32')
    // 原始导出里的 %SystemRoot% 已全部展开，不应残留
    expect(parsed).not.toContain('%')
  })

  it('未定义的变量原样保留', () => {
    expect(expandWindowsVariables('%NOPE%\\bin', {})).toBe('%NOPE%\\bin')
  })

  it('没有该值时返回 undefined', () => {
    expect(readValue('"Path2"="x"', 'Path', {})).toBeUndefined()
  })
})
