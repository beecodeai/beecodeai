import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { SettingsEmpty, TaskDetailEmpty } from '@/components/detail-empty'

describe('detail-empty', () => {
  it('我的空态给出用途说明与起步引导', () => {
    render(<SettingsEmpty />)

    expect(screen.getByText('从左侧选择一项设置')).toBeInTheDocument()
    expect(screen.getByText('在这里管理你的电脑、智能体、模型、代码库和凭证')).toBeInTheDocument()
    expect(screen.getByText('第一次使用？先添加电脑，再创建智能体')).toBeInTheDocument()
  })

  it('任务空态保持原有引导', () => {
    render(<TaskDetailEmpty />)

    expect(screen.getByText('选择一个任务查看详情')).toBeInTheDocument()
  })
})
