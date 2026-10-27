import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { DiffView } from '@/components/diff-view'
import type { UnifiedDiffLine } from '@/utils/unified-diff'

const lines: UnifiedDiffLine[] = [
  { type: 'hunk', text: '@@ -1,2 +1,2 @@' },
  { type: 'meta', text: '--- a/file.ts' },
  { type: 'text', text: '# 说明' },
  { type: 'context', text: ' unchanged' },
  {
    type: 'removed',
    text: 'old value',
    segments: [
      { text: 'old ', changed: false },
      { text: 'value', changed: true },
    ],
  },
  {
    type: 'added',
    text: 'new value',
    segments: [
      { text: 'new ', changed: false },
      { text: 'value', changed: true },
    ],
  },
]

describe('DiffView', () => {
  it('分别渲染 hunk/meta/text/context/增删行', () => {
    const { container } = render(<DiffView lines={lines} />)
    expect(container.querySelectorAll('.diff-hunk')).toHaveLength(1)
    expect(container.querySelectorAll('.diff-meta')).toHaveLength(1)
    expect(container.querySelectorAll('.diff-text')).toHaveLength(1)
    expect(container.querySelectorAll('.diff-comment')).toHaveLength(1)
    expect(container.querySelectorAll('.diff-row')).toHaveLength(3)
    expect(container.textContent).toContain('@@ -1,2 +1,2 @@')
    expect(container.textContent).toContain('# 说明')
  })

  it('删除/新增行有标记、底色和行内变化片段', () => {
    const { container } = render(<DiffView lines={lines} />)
    const rows = [...container.querySelectorAll('.diff-row')]
    const removed = rows.find((row) => row.classList.contains('bg-[#ffebe9]'))
    const added = rows.find((row) => row.classList.contains('bg-[#dafbe1]'))
    expect(removed).not.toBeNull()
    expect(added).not.toBeNull()
    expect(removed?.querySelector('.diff-marker')?.textContent).toBe('-')
    expect(added?.querySelector('.diff-marker')?.textContent).toBe('+')
    expect(
      [...removed!.querySelectorAll('span')].find((span) => span.classList.contains('bg-[#ffcecb]'))
        ?.textContent,
    ).toBe('value')
    expect(
      [...added!.querySelectorAll('span')].find((span) => span.classList.contains('bg-[#aceebb]'))
        ?.textContent,
    ).toBe('value')
  })

  it('空内容行保留行高', () => {
    const { container } = render(
      <DiffView
        lines={[
          { type: 'added', text: '' },
          { type: 'text', text: '' },
        ]}
      />,
    )
    expect(container.querySelectorAll('.diff-row')).toHaveLength(1)
    expect(container.querySelector('.diff-code')?.textContent).toBe('')
    expect(container.querySelector('.diff-text')?.textContent).toBe(' ')
  })
})

it('只把 hunk 外的 # 文本灰化，hunk 内 # 内容仍是上下文', () => {
  const { container } = render(
    <DiffView
      lines={[
        { type: 'text', text: '# 注释' },
        { type: 'context', text: '# 上下文' },
      ]}
    />,
  )
  const comment = container.querySelector('.diff-comment')
  expect(comment?.textContent).toBe('# 注释')
  expect(comment?.classList.contains('bg-[#f6f8fa]')).toBe(true)
  expect(container.querySelectorAll('.diff-comment')).toHaveLength(1)
  expect(container.querySelector('.diff-code')?.textContent).toBe('# 上下文')
})

it('前导空格的 # 和空 # 灰化，普通 text 不灰', () => {
  const { container } = render(
    <DiffView
      lines={[
        { type: 'text', text: '  # 缩进注释' },
        { type: 'text', text: '#' },
        { type: 'text', text: '普通说明' },
        { type: 'text', text: '   ' },
      ]}
    />,
  )
  const comments = [...container.querySelectorAll('.diff-comment')]
  expect(comments.map((node) => node.textContent)).toEqual(['  # 缩进注释', '#'])
  expect(container.querySelectorAll('.diff-text')).toHaveLength(4)
})

it('diff 内容按文本渲染，不执行 HTML', () => {
  const { container } = render(
    <DiffView
      lines={[
        { type: 'text', text: '<script>alert(1)</script>' },
        { type: 'removed', text: '<img src=x onerror=alert(1)>' },
      ]}
    />,
  )
  expect(container.querySelector('script')).toBeNull()
  expect(container.querySelector('img')).toBeNull()
  expect(container.textContent).toContain('<script>alert(1)</script>')
})
