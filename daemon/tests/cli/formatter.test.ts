/**
 * formatTable 输入防护测试。
 *
 * 背景：#43419 `runtime info` 把列表信封 `{ items: [...] }` 直接传给 formatTable，
 * `rows.length` 为 undefined 让空列表守卫失效，最终在 `rows.reduce` 以
 * minify 后的 `n.reduce is not a function` 崩溃。守卫必须对非数组/非对象行 fail-loud。
 */

import { describe, expect, it } from 'vitest'
import { formatTable, type TableColumn } from '../../src/cli/formatter'

const ONE_COLUMN: TableColumn[] = [{ header: 'A', key: 'a' }]

function render(rows: unknown, columns: TableColumn[] = ONE_COLUMN): string[] {
  const lines: string[] = []
  formatTable(rows as never, columns, (line) => lines.push(line))
  return lines
}

describe('formatTable 输入防护', () => {
  it('空数组输出 (无数据)', () => {
    expect(render([])).toEqual(['(无数据)'])
  })

  it('非数组输入抛明确错误，而不是 reduce 崩溃', () => {
    for (const bad of [{ items: [] }, undefined, null, 'rows', 3, true]) {
      expect(() => render(bad)).toThrowError(/期望数据行数组/)
    }
  })

  it('空列表信封不会被空守卫静默放行', () => {
    // 这正是 #43419 的触发输入：对象不是数组，length 为 undefined。
    expect(() => render({ items: [] })).toThrowError(/期望数据行数组/)
  })

  it('数组含非对象行时抛明确错误', () => {
    expect(() => render([{ a: 1 }, null])).toThrowError(/期望数据行数组/)
    expect(() => render([undefined])).toThrowError(/期望数据行数组/)
  })

  it('字段缺失降级为 -，不抛', () => {
    expect(render([{ a: undefined }, { a: null }])).toEqual(['A', '-', '-'])
  })

  it('正常渲染表头与数据行', () => {
    const lines = render([{ a: 'x' }, { a: 'long' }])
    expect(lines[0].trim()).toBe('A')
    expect(lines[1].trim()).toBe('x')
    expect(lines[2]).toBe('long')
  })
})
