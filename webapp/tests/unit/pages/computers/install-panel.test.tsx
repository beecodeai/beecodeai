/**
 * 安装面板单测：命令获取状态机与平台指引文案
 *
 * 重点回归：POSIX 命令按 Server 下发的原样展示；Windows 指引不再引用
 * 不存在的 install.ps1；失败可重试且保留完整错误。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { installAppDiagnostics } from '@/utils/app-diagnostics'

const { copy, installCommand } = vi.hoisted(() => ({
  copy: vi.fn(),
  installCommand: vi.fn(),
}))

vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy, copied: false }),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ computer: { installCommand } }),
}))

import { InstallPanel } from '@/pages/computers/install-panel'

const result = {
  computerId: 7,
  serverUrl: 'http://server.tailnet.test:9630',
  posixCommand: "./install.sh --server-url 'http://server.tailnet.test:9630' --computer-id '7'",
}

describe('InstallPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows POSIX command and Windows guidance without referencing install.ps1', async () => {
    installCommand.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(result.posixCommand)).toBeInTheDocument()
    expect(screen.getByText('http://server.tailnet.test:9630')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.queryByText(/install\.ps1/)).not.toBeInTheDocument()
    expect(screen.getAllByText(/BeeCodeAI-Setup\.exe/).length).toBeGreaterThan(0)
  })

  it('copies the POSIX command verbatim', async () => {
    installCommand.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(result.posixCommand)

    fireEvent.click(screen.getByRole('button', { name: '复制安装命令' }))
    expect(copy).toHaveBeenCalledWith(result.posixCommand)
  })

  it('copies the Server address and Computer ID from the value rows', async () => {
    installCommand.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(result.posixCommand)

    const copyButtons = screen.getAllByRole('button', { name: '复制' })
    expect(copyButtons).toHaveLength(2)
    fireEvent.click(copyButtons[0])
    expect(copy).toHaveBeenCalledWith('http://server.tailnet.test:9630')
    fireEvent.click(copyButtons[1])
    expect(copy).toHaveBeenCalledWith('7')
  })

  it('shows a Chinese fallback instead of the raw error and recovers after retry', async () => {
    installCommand.mockRejectedValueOnce(new Error('ENOENT: command not found'))
    render(<InstallPanel computerId={7} />)

    // 原始英文错误不上界面，只有上下文中文兜底
    expect(await screen.findByText('获取安装命令失败，请稍后重试')).toBeInTheDocument()
    expect(screen.queryByText(/ENOENT/)).not.toBeInTheDocument()

    installCommand.mockResolvedValue(result)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(result.posixCommand)).toBeInTheDocument()
  })

  it('maps the offline error to a plain-language message', async () => {
    installCommand.mockRejectedValue(new SdkError('Computer is offline', 503, 'ComputerOffline'))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText('电脑离线，无法获取安装命令')).toBeInTheDocument()
    expect(screen.queryByText(/Computer is offline/)).not.toBeInTheDocument()
  })

  it('keeps the raw error in app diagnostics while the UI shows only the Chinese fallback', async () => {
    installAppDiagnostics()
    window.__APP_DIAGNOSTICS__?.clear()
    installCommand.mockRejectedValueOnce(new Error('ENOENT: no such file or directory'))
    render(<InstallPanel computerId={7} />)

    // UI 只有人话兜底，原始英文错误不上界面
    expect(await screen.findByText('获取安装命令失败，请稍后重试')).toBeInTheDocument()
    expect(screen.queryByText(/ENOENT/)).not.toBeInTheDocument()

    // 但诊断日志必须保留完整 Error 实体：原始 message 与调用栈都可用于排查
    const reported = window.__APP_DIAGNOSTICS__?.getErrors() ?? []
    const entry = reported.find((item) => item.message.includes('ENOENT'))
    expect(entry).toBeDefined()
    expect(entry?.stack).toBeTruthy()
  })

  it('does not report the expected offline state as an error to diagnostics', async () => {
    installAppDiagnostics()
    window.__APP_DIAGNOSTICS__?.clear()
    installCommand.mockRejectedValue(new SdkError('Computer is offline', 503, 'ComputerOffline'))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText('电脑离线，无法获取安装命令')).toBeInTheDocument()
    // 离线是预期业务状态，不得作为异常噪音进入诊断错误缓冲
    const reported = window.__APP_DIAGNOSTICS__?.getErrors() ?? []
    expect(reported.some((item) => /offline/i.test(item.message))).toBe(false)
  })
})
