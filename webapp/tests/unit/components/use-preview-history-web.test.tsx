import { fireEvent, render, screen } from '@testing-library/react'
import { BrowserRouter, Route, Routes, useNavigate, useParams } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { usePreviewHistory } from '@/components/attachment-preview/use-preview-history'

// Web 端 isCapacitor=false：预览 history 全程被门控，导航不应被回收 history 撤销。
vi.mock('@/utils/platform', () => ({ isCapacitor: () => false }))

function DetailPage() {
  const { id } = useParams()
  usePreviewHistory(id === '31' ? 1 : 0, () => {})
  const navigate = useNavigate()
  return (
    <>
      <button type="button" onClick={() => navigate('/home/tasks/99')}>
        go-task
      </button>
      <button type="button" onClick={() => navigate('/agents/75')}>
        go-agent
      </button>
    </>
  )
}

function TargetPage() {
  return <div>target page</div>
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

describe('usePreviewHistory on Web', () => {
  it.each([
    ['go-task', '/home/tasks/99'],
    ['go-agent', '/agents/75'],
  ])('does not undo %s navigation while a preview is open', async (label, target) => {
    window.history.replaceState(null, '', '/home/tasks/31')
    render(
      <BrowserRouter>
        <Routes>
          <Route path="/home/tasks/:id" element={<DetailPage />} />
          <Route path="/agents/:id" element={<TargetPage />} />
        </Routes>
      </BrowserRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: label }))
    await settle()

    expect(window.location.pathname).toBe(target)
  })
})
