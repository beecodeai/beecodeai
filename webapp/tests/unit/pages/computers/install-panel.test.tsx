/**
 * 安装面板单测：配置获取状态机与平台指引文案
 *
 * 重点回归：Webapp 只用 Server 配置码渲染固定命令；Windows GUI 与静默安装
 * 使用同一个值；失败可重试且保留完整错误。
 */

import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SdkError } from '@/lib/sdk/errors'
import { installAppDiagnostics } from '@/utils/app-diagnostics'

const { copy, installConfig } = vi.hoisted(() => ({
  copy: vi.fn(),
  installConfig: vi.fn(),
}))

vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy, copied: false }),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ computer: { installConfig } }),
}))

import { InstallPanel } from '@/pages/computers/install-panel'

const result = {
  computerId: 7,
  serverUrl: 'http://server.tailnet.test:9630',
  daemonInstallConfig: 'beecodeai_eyJzZXJ2ZXJVcmwiOiJodHRwOi8vc2VydmVyIiwibmNvbXB1dGVySWQiOjd9',
}
const posixCommand = `./install.sh --config ${result.daemonInstallConfig}`
const windowsCommand = `BeeCodeAI-Setup.exe /S --config ${result.daemonInstallConfig}`

describe('InstallPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('shows POSIX command and Windows guidance without referencing install.ps1', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText(posixCommand)).toBeInTheDocument()
    expect(screen.getByText(windowsCommand)).toBeInTheDocument()
    expect(screen.getByText(result.daemonInstallConfig)).toBeInTheDocument()
    expect(screen.getByText('http://server.tailnet.test:9630')).toBeInTheDocument()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.queryByText(/install\.ps1/)).not.toBeInTheDocument()
    expect(screen.getAllByText(/BeeCodeAI-Setup\.exe/).length).toBeGreaterThan(0)
  })

  it('copies the POSIX command verbatim', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    fireEvent.click(screen.getByRole('button', { name: '复制安装命令' }))
    expect(copy).toHaveBeenCalledWith(posixCommand)
  })

  it('copies the install config, Server address, and Computer ID from the value rows', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(posixCommand)

    const copyButtons = screen.getAllByRole('button', { name: '复制' })
    expect(copyButtons).toHaveLength(3)
    fireEvent.click(copyButtons[0])
    expect(copy).toHaveBeenCalledWith(result.daemonInstallConfig)
    fireEvent.click(copyButtons[1])
    expect(copy).toHaveBeenCalledWith('http://server.tailnet.test:9630')
    fireEvent.click(copyButtons[2])
    expect(copy).toHaveBeenCalledWith('7')
  })

  it('copies the Windows unattended command rendered from the install config', async () => {
    installConfig.mockResolvedValue(result)
    render(<InstallPanel computerId={7} />)
    await screen.findByText(windowsCommand)
    fireEvent.click(screen.getByRole('button', { name: '复制 Windows 安装命令' }))
    expect(copy).toHaveBeenCalledWith(windowsCommand)
  })

  it('shows a Chinese fallback instead of the raw error and recovers after retry', async () => {
    installConfig.mockRejectedValueOnce(new Error('ENOENT: command not found'))
    render(<InstallPanel computerId={7} />)

    // 原始英文错误不上界面，只有上下文中文兜底
    expect(await screen.findByText('获取安装配置失败，请稍后重试')).toBeInTheDocument()
    expect(screen.queryByText(/ENOENT/)).not.toBeInTheDocument()

    installConfig.mockResolvedValue(result)
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText(posixCommand)).toBeInTheDocument()
  })

  it('maps the offline error to a plain-language message', async () => {
    installConfig.mockRejectedValue(new SdkError('Computer is offline', 503, 'ComputerOffline'))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText('电脑离线，无法获取安装配置')).toBeInTheDocument()
    expect(screen.queryByText(/Computer is offline/)).not.toBeInTheDocument()
  })

  it('keeps the raw error in app diagnostics while the UI shows only the Chinese fallback', async () => {
    installAppDiagnostics()
    window.__APP_DIAGNOSTICS__?.clear()
    installConfig.mockRejectedValueOnce(new Error('ENOENT: no such file or directory'))
    render(<InstallPanel computerId={7} />)

    // UI 只有人话兜底，原始英文错误不上界面
    expect(await screen.findByText('获取安装配置失败，请稍后重试')).toBeInTheDocument()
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
    installConfig.mockRejectedValue(new SdkError('Computer is offline', 503, 'ComputerOffline'))
    render(<InstallPanel computerId={7} />)

    expect(await screen.findByText('电脑离线，无法获取安装配置')).toBeInTheDocument()
    // 离线是预期业务状态，不得作为异常噪音进入诊断错误缓冲
    const reported = window.__APP_DIAGNOSTICS__?.getErrors() ?? []
    expect(reported.some((item) => /offline/i.test(item.message))).toBe(false)
  })
})
