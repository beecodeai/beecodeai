import { describe, expect, it } from 'vitest'
import { formatJsonForPreview } from '@/lib/json-format'

describe('formatJsonForPreview', () => {
  it('保留大整数与数字字面量', () => {
    const out = formatJsonForPreview('{"id":12345678901234567890,"exp":1.50e3,"n":-0.0001}')
    expect(out).toContain('12345678901234567890')
    expect(out).toContain('1.50e3')
    expect(out).toContain('-0.0001')
    expect(out).toContain('\n  "id"')
  })

  it('不触碰字符串内的括号与逗号', () => {
    const out = formatJsonForPreview('{"s":"a{b,c}:d"}')
    expect(out).toContain('"s": "a{b,c}:d"')
  })

  it('非法 JSON 原样返回', () => {
    expect(formatJsonForPreview('not json at all')).toBe('not json at all')
    expect(formatJsonForPreview('{"a":')).toBe('{"a":')
  })

  it('已格式化的 JSON 幂等', () => {
    const pretty = '{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}'
    expect(formatJsonForPreview(pretty)).toBe(pretty)
  })

  it('深嵌套 JSON 不抛错、原样返回', () => {
    const deep = '['.repeat(6000) + '1' + ']'.repeat(6000)
    expect(() => formatJsonForPreview(deep)).not.toThrow()
    expect(formatJsonForPreview(deep)).toBe(deep)
  })
})
