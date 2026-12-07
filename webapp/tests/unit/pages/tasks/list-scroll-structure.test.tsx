import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { TaskList } from '@/pages/tasks/list'

vi.mock('@/services/agent-client', () => ({
  getClient: () => null,
  onStatus: () => () => {},
}))
vi.mock('@/hooks/use-my-computers', () => ({
  useMyComputers: () => ({ computers: [], loaded: true, loading: false, error: null }),
}))
vi.mock('@/app/app-controller', () => ({
  AppController: ({ children }: { children: React.ReactNode }) => children,
  useAppRuntime: () => ({ user: { id: 1 } }),
  useOptionalAppRuntime: () => ({ user: { id: 1 } }),
}))
vi.mock('@/hooks/use-media-query', () => ({
  useIsDesktop: () => true,
  useMediaQuery: () => true,
}))

/**
 * 列表滚动结构：滑块只覆盖卡片区。
 *
 * 回归点：标题栏曾是滚动容器内部的 sticky 元素，滚动条从页面顶端开始、压过标题栏。
 */
describe('任务列表滚动结构', () => {
  it('标题栏在滚动容器之外，滚动容器从标题栏下沿开始', () => {
    render(
      <MemoryRouter>
        <TaskList />
      </MemoryRouter>,
    )

    const header = screen.getByTestId('task-list-header')
    const scroller = screen.getByTestId('task-list-scroller')

    // 标题栏不属于滚动容器：否则滑块会从页面顶端一路压过它。
    expect(scroller.contains(header)).toBe(false)
    expect(scroller.querySelector('.sticky')).toBeNull()

    // 文档顺序：标题栏在前、滚动区在后。
    expect(header.compareDocumentPosition(scroller) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

    // 外层只负责布局，不自己滚：滚动只发生在卡片区。
    const root = header.parentElement as HTMLElement
    expect(root.className).toContain('overflow-hidden')
    expect(root.className).toContain('flex-col')
  })
})
