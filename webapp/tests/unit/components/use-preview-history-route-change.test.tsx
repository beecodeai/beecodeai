import { act, fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter, Route, Routes, useNavigate, useParams } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { usePreviewHistory } from '@/components/attachment-preview/use-preview-history'

vi.mock('@/utils/platform', () => ({ isCapacitor: () => true }))

const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50))
  })

/** 任务 31 上预览打开；切到任务 99 时 TaskDetail 复用、预览被外部清空。 */
function TaskSwitchPage() {
  const { id } = useParams()
  const navigate = useNavigate()
  usePreviewHistory(id === '31' ? 1 : 0, () => {})
  return (
    <button type="button" onClick={() => navigate('/home/tasks/99')}>
      go-task-99
    </button>
  )
}

/** 预览打开的任务详情页；点 agent/credential/repo mention 会跳到不同 Route 并卸载本页。 */
function DetailPage() {
  usePreviewHistory(1, () => {})
  const navigate = useNavigate()
  return (
    <>
      <button type="button" onClick={() => navigate('/agents/75')}>
        go-agent
      </button>
      <button type="button" onClick={() => navigate('/credentials/9/edit')}>
        go-credentials
      </button>
      <button type="button" onClick={() => navigate('/repos/3')}>
        go-repo
      </button>
    </>
  )
}

function TargetPage() {
  return <div>target page</div>
}

describe('usePreviewHistory across route changes', () => {
  it('keeps the target task when a same-route switch clears the preview stack', async () => {
    window.history.replaceState(null, '', '/home/tasks/31')
    render(
      <BrowserRouter>
        <Routes>
          <Route path="/home/tasks/:id" element={<TaskSwitchPage />} />
        </Routes>
      </BrowserRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: 'go-task-99' }))
    await settle()

    expect(window.location.pathname).toBe('/home/tasks/99')
  })

  it.each([
    ['go-agent', '/agents/75'],
    ['go-credentials', '/credentials/9/edit'],
    ['go-repo', '/repos/3'],
  ])('keeps %s destination when the detail page unmounts', async (label, target) => {
    window.history.replaceState(null, '', '/home/tasks/31')
    render(
      <BrowserRouter>
        <Routes>
          <Route path="/home/tasks/:id" element={<DetailPage />} />
          <Route path="/agents/:id" element={<TargetPage />} />
          <Route path="/credentials/:id/edit" element={<TargetPage />} />
          <Route path="/repos/:id" element={<TargetPage />} />
        </Routes>
      </BrowserRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: label }))
    await settle()

    expect(window.location.pathname).toBe(target)
  })
})
