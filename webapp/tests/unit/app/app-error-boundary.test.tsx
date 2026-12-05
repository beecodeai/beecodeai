import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

// 让 AppController 在渲染期抛错：边界如果在它外面，用户会看到「出错了」；
// 如果边界只包路由 children（修复前的写法），错误就是 uncaught，整棵树被卸载 → 白屏。
vi.mock('@/app/app-controller', () => ({
  AppController: () => {
    throw new Error('AppController 炸了')
  },
  useAppRuntime: () => ({ status: 'setup' }),
}))

import App from '@/App'

describe('App 的错误边界位置', () => {
  it('AppController 渲染期抛错时显示错误页，而不是白屏', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    render(<App />)
    expect(screen.getByText('出错了')).toBeTruthy()
    expect(screen.getByText('AppController 炸了')).toBeTruthy()
    spy.mockRestore()
  })
})
