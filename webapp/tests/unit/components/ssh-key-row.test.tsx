/**
 * SshKeyRow 组件测试
 *
 * 覆盖三种状态：已生成（展示指纹与复制）／未生成（给生成按钮）／有私钥但读不到公钥
 * （说清原因，不给会破坏文件的动作）。
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SshKeyRow } from '../../../src/pages/computers/ssh-key-row'

const status = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ computer: { gitKeyStatus: status, gitKeyGenerate: vi.fn() } }),
}))

vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }))

describe('SshKeyRow', () => {
  it('有公钥时显示已生成', async () => {
    status.mockResolvedValue({
      exists: true,
      publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl',
      fingerprint: 'SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU',
    })
    render(<SshKeyRow computerId={1} online />)

    await waitFor(() => expect(screen.getByText('已生成')).toBeTruthy())
  })

  it('没有密钥时显示未生成', async () => {
    status.mockResolvedValue({ exists: false })
    render(<SshKeyRow computerId={1} online />)

    await waitFor(() => expect(screen.getByText('未生成')).toBeTruthy())
  })

  it('有私钥但读不到公钥时显示无法读取，而不是未生成', async () => {
    status.mockResolvedValue({ exists: true })
    render(<SshKeyRow computerId={1} online />)

    await waitFor(() => expect(screen.getByText('无法读取')).toBeTruthy())
    expect(screen.queryByText('未生成')).toBeNull()
  })

  it('无法读取态给出重新生成入口（否则损坏密钥的重生成在界面上不可达）', async () => {
    status.mockResolvedValue({ exists: true })
    render(<SshKeyRow computerId={1} online />)

    fireEvent.click(await screen.findByLabelText('SSH 公钥'))

    await waitFor(() => expect(screen.getByText('重新生成密钥')).toBeTruthy())
  })
})
