/**
 * mermaid.test.ts — Mermaid 单例模块单元测试 (TDD)
 *
 * 测试意图：验证 renderMermaid 的错误处理
 * 1) 无效语法抛出错误（parse 阶段不需要 DOM）
 *
 * 注意：mermaid.render() 在 jsdom 中无法工作（缺少 SVG DOM API），
 * 串行队列逻辑在代码审查中验证。
 */

import { describe, expect, it } from 'vitest'

describe('renderMermaid', () => {
  it('无效语法抛出错误', async () => {
    const { renderMermaid } = await import('@/lib/mermaid')
    await expect(renderMermaid('test-err-1', 'not a valid mermaid diagram')).rejects.toThrow()
    expect(document.getElementById('dtest-err-1')).not.toBeInTheDocument()
  })
})
