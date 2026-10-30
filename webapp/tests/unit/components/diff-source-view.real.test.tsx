import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { render, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DiffSourceView } from '@/components/diff/diff-source-view'

const raw20124 = readFileSync(resolve(process.cwd(), 'tests/unit/fixtures/diff/20124.diff'), 'utf8')

describe('DiffSourceView 真实 Shiki 颜色', () => {
  it('20124 的 +/-/# 行颜色齐全（不 mock）', async () => {
    const { container } = render(<DiffSourceView raw={raw20124} />)
    await waitFor(() => expect(container.querySelector('pre.shiki')).not.toBeNull(), {
      timeout: 5000,
    })
    const html = container.innerHTML
    expect(html).toContain('#22863A')
    expect(html).toContain('#B31D28')
    expect(html).toContain('#6A737D')
    expect(container.textContent).toContain('+子任务自己的提案')
  })
})
