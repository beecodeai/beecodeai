import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, waitFor } from '@testing-library/react'
import { beforeAll, describe, expect, it } from 'vitest'
import { DiffSourceView } from '@/components/diff/diff-source-view'
import { getHighlighter } from '@/lib/shiki'

const raw20124 = readFileSync(resolve(process.cwd(), 'tests/unit/fixtures/diff/20124.diff'), 'utf8')

describe('DiffSourceView 真实 Shiki 颜色', () => {
  // 引擎初始化（动态 import + WASM）是本用例最重的一步，CPU 争抢时能到 1s 量级。
  // 放到预热钩子里，让下面的 waitFor 只覆盖"组件渲染出高亮结果"这件事，
  // 否则断言窗口会被一次性初始化吃满，负载下必然偶发超时。
  beforeAll(async () => {
    await getHighlighter()
  })

  it('20124 的 +/-/# 行颜色齐全（不 mock）', async () => {
    const { container } = render(<DiffSourceView raw={raw20124} />)
    await waitFor(() => expect(container.querySelector('pre.shiki')).not.toBeNull())
    const html = container.innerHTML
    expect(html).toContain('#22863A')
    expect(html).toContain('#B31D28')
    expect(html).toContain('#6A737D')
    expect(container.textContent).toContain('+子任务自己的提案')
  })
})
