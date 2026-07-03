/**
 * env-kv-editor.test.ts — filterEmpty 纯函数测试
 *
 * filterEmpty 是 save 时的关键逻辑（过滤空 key / 空 value），
 * 确保不保存无效条目。
 */
import { describe, expect, it } from 'vitest'
import { filterEmpty } from '@/components/env-kv-editor'

describe('filterEmpty', () => {
  it('过滤空 value（不保存空值条目）', () => {
    expect(filterEmpty({ A: '1', B: '' })).toEqual({ A: '1' })
  })

  it('过滤空 key（不保存空名条目）', () => {
    expect(filterEmpty({ '': 'x', A: '1' })).toEqual({ A: '1' })
  })

  it('空对象返回空对象', () => {
    expect(filterEmpty({})).toEqual({})
  })

  it('保留全部已填写的有效项', () => {
    expect(filterEmpty({ A: '1', B: '2' })).toEqual({ A: '1', B: '2' })
  })

  it('同时过滤空 key 和空 value', () => {
    expect(filterEmpty({ A: '1', '': 'x', B: '', C: '3' })).toEqual({ A: '1', C: '3' })
  })
})
