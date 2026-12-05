import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ErrorBoundary } from '@/components/error-boundary'

const reportError = vi.hoisted(() => vi.fn())
vi.mock('@/utils/app-diagnostics.js', () => ({ reportError }))

let shouldThrow = true

function Flaky() {
  if (shouldThrow) throw new Error('渲染炸了')
  return <p>内容恢复了</p>
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    shouldThrow = true
    reportError.mockClear()
  })

  it('捕获渲染错误后显示错误页，而不是留下空树', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <ErrorBoundary>
        <Flaky />
      </ErrorBoundary>,
    )
    expect(screen.getByText('出错了')).toBeTruthy()
    expect(screen.getByText('渲染炸了')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重新加载' })).toBeTruthy()
    spy.mockRestore()
  })

  it('上报 componentStack，便于定位到组件', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <ErrorBoundary>
        <Flaky />
      </ErrorBoundary>,
    )
    expect(reportError).toHaveBeenCalledTimes(1)
    const [type, error, componentStack] = reportError.mock.calls[0]
    expect(type).toBe('error-boundary')
    expect((error as Error).message).toBe('渲染炸了')
    expect(typeof componentStack).toBe('string')
    expect(componentStack as string).toContain('Flaky')
    spy.mockRestore()
  })

  it('点「重新加载」后恢复渲染', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(
      <ErrorBoundary>
        <Flaky />
      </ErrorBoundary>,
    )
    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    expect(screen.getByText('内容恢复了')).toBeTruthy()
    spy.mockRestore()
  })
})
