/**
 * custom-vars-card.test.tsx — 自定义变量卡片逻辑测试
 *
 * 覆盖核心行为：
 * - 渲染 value 中已有的自定义项（排除预设）
 * - 点「添加自定义变量」按钮才新增（不靠输入触发），且保留预设、空 key 不写入
 * - 编辑草稿 key 非空后写入 value
 * - 删除自定义项
 */
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { CustomVarsCard } from '@/components/custom-vars-card'

describe('CustomVarsCard', () => {
  it('渲染 value 中已有的自定义项（排除预设 key）', () => {
    render(
      <CustomVarsCard
        value={{ MY_VAR: 'hello', PRESET_KEY: 'p' }}
        onChange={() => {}}
        presets={new Set(['PRESET_KEY'])}
      />,
    )
    expect(screen.getByDisplayValue('MY_VAR')).toBeInTheDocument()
    expect(screen.getByDisplayValue('hello')).toBeInTheDocument()
    // 预设 key 不在自定义卡片渲染
    expect(screen.queryByDisplayValue('PRESET_KEY')).not.toBeInTheDocument()
  })

  it('点「添加自定义变量」按钮才新增（不靠输入触发）；空 key 草稿不写入 value，预设保留', () => {
    const onChange = vi.fn()
    render(
      <CustomVarsCard
        value={{ PRESET_KEY: 'p' }}
        onChange={onChange}
        presets={new Set(['PRESET_KEY'])}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /添加自定义变量/ }))
    expect(onChange).toHaveBeenCalledTimes(1)
    // 空草稿不写入 value，预设保留
    expect(onChange).toHaveBeenLastCalledWith({ PRESET_KEY: 'p' })
  })

  it('编辑草稿 key 非空后写入 value', () => {
    const onChange = vi.fn()
    render(<CustomVarsCard value={{}} onChange={onChange} presets={new Set()} />)
    fireEvent.click(screen.getByRole('button', { name: /添加自定义变量/ }))
    const keyInput = screen.getByPlaceholderText('VARIABLE_NAME')
    fireEvent.change(keyInput, { target: { value: 'NEW_KEY' } })
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ NEW_KEY: '' }))
  })

  it('删除自定义项', () => {
    const onChange = vi.fn()
    render(<CustomVarsCard value={{ TO_DEL: 'v' }} onChange={onChange} presets={new Set()} />)
    fireEvent.click(screen.getByRole('button', { name: '删除变量' }))
    expect(onChange).toHaveBeenLastCalledWith({})
  })

  it('空状态显示提示文案', () => {
    render(<CustomVarsCard value={{}} onChange={() => {}} presets={new Set()} />)
    expect(screen.getByText('暂无自定义变量')).toBeInTheDocument()
  })
})
