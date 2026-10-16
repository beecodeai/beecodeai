import { describe, expect, it } from 'vitest'
import { clampJsonForRender, formatJsonForPreview, MAX_JSON_RENDER_LENGTH } from '@/lib/json-format'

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

describe('clampJsonForRender', () => {
  it('未超上限时原样返回', () => {
    expect(clampJsonForRender('{\n  "a": 1\n}')).toEqual({
      text: '{\n  "a": 1\n}',
      truncated: false,
    })
  })

  it('超长文本按行边界截断到上限以内', () => {
    const long = ('x'.repeat(99) + '\n').repeat(10000)
    const { text, truncated } = clampJsonForRender(long)
    expect(truncated).toBe(true)
    expect(text.length).toBeLessThanOrEqual(MAX_JSON_RENDER_LENGTH)
    // 截断点落在行边界：原文本下一个字符是换行
    expect(long[text.length]).toBe('\n')
  })
})
