/**
 * 运行环境区块纯逻辑单测
 *
 * daemon 下发的 unavailableReason 是中文技术串，展示层只做人话化收敛。
 */

import { cleanup, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installPhaseText, runtimeAvailabilityText } from '@/lib/runtime-availability'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'

const clipboardCopy = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: clipboardCopy, copied: false }),
}))

function makeRuntimeInfo(over: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return {
    type: 'claude',
    supportsBuiltinModels: true,
    included: true,
    execution: 'externalProduct',
    registered: true,
    availability: 'available',
    installable: true,
    installing: false,
    version: null,
    unavailableReason: null,
    ...over,
  }
}

describe('runtimeAvailabilityText', () => {
  it('可用 → 版本号，无版本则「可用」', () => {
    expect(runtimeAvailabilityText(makeRuntimeInfo({ version: '1.2.3' }))).toBe('v1.2.3')
    expect(runtimeAvailabilityText(makeRuntimeInfo())).toBe('可用')
  })

  it('有新版本时同时显示当前与目标版本', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({ version: '1.0.0', latestVersion: '2.0.0', updateAvailable: true }),
      ),
    ).toBe('当前 v1.0.0 · 可升级到 v2.0.0')
  })

  it('daemon 报告未安装 → 「未安装」', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          availability: 'unavailable',
          registered: false,
          unavailableReason: 'claude 未安装或无法启动',
        }),
      ),
    ).toBe('未安装')
  })

  it('构建未包含该适配器 → 「此版本未包含」', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          availability: 'unavailable',
          included: false,
          unavailableReason: '此版本未包含该 Runtime 适配器',
        }),
      ),
    ).toBe('此版本未包含')
  })

  it('其余原因统一为「暂不可用」，不泄漏英文串', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          availability: 'unavailable',
          registered: false,
          unavailableReason: 'Runtime 适配器注册失败',
        }),
      ),
    ).toBe('暂不可用')
  })

  it('安装阶段文案不含时长（时长只在会轮询的详情页拼接）', () => {
    expect(installPhaseText('queued')).toBe('排队中')
    expect(installPhaseText('preparing')).toBe('正在准备运行环境')
    expect(installPhaseText('installing')).toBe('正在安装')
    expect(installPhaseText('verifying')).toBe('正在确认安装结果')
    expect(installPhaseText(undefined)).toBe('正在安装')
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({ installing: true, installPhase: 'queued', installElapsedMs: 42_000 }),
      ),
    ).toBe('排队中…')
  })
})

describe('RuntimeSection 渲染状态机', () => {
  afterEach(() => cleanup())

  it('有错误时只显示一条人话错误，不再叠加空数据文案', async () => {
    const { render } = await import('@testing-library/react')
    const { screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(
      <RuntimeSection
        runtimeInfos={[]}
        loading={false}
        error="电脑离线，暂时无法查看编程工具"
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByText('电脑离线，暂时无法查看编程工具')).toBeInTheDocument()
    expect(screen.queryByText('暂无可用的编程工具')).not.toBeInTheDocument()
  })

  it('请求成功且无数据时才显示「暂无可用的编程工具」', async () => {
    const { render } = await import('@testing-library/react')
    const { screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(
      <RuntimeSection
        runtimeInfos={[]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByText('暂无可用的编程工具')).toBeInTheDocument()
  })

  it('有数据时逐项显示名称与状态，不显示错误或空态', async () => {
    const { render } = await import('@testing-library/react')
    const { screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(
      <RuntimeSection
        runtimeInfos={[makeRuntimeInfo({ type: 'claude', version: '1.0.0' })]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByText('Claude Code')).toBeInTheDocument()
    expect(screen.getByText('v1.0.0')).toBeInTheDocument()
    expect(screen.queryByText('暂无可用的编程工具')).not.toBeInTheDocument()
    expect(screen.queryByText('首次安装或升级需 2~5 分钟')).not.toBeInTheDocument()
  })

  it('安装中的行只禁用本行，其他行仍可触发；排队行显示静态文案', async () => {
    const { render, screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')
    const onInstall = vi.fn()

    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            type: 'claude',
            installing: true,
            installPhase: 'installing',
            installElapsedMs: 42_000,
          }),
          makeRuntimeInfo({ type: 'codex', installing: true, installPhase: 'queued' }),
          makeRuntimeInfo({ type: 'goose', availability: 'unavailable' }),
          makeRuntimeInfo({ type: 'pi', execution: 'embedded', installable: false }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={onInstall}
      />,
    )

    expect(screen.getByText('正在安装…（已 42 秒）')).toBeInTheDocument()
    expect(screen.getByText('排队中…')).toBeInTheDocument()
    expect(screen.getByText('随守护进程提供')).toBeInTheDocument()
    // 有安装进行时，区块级灰色小字提示首次安装/升级时长
    expect(screen.getByText('首次安装或升级需 2~5 分钟')).toBeInTheDocument()

    // 安装中与排队的行只禁用本行按钮
    expect(screen.getByRole('button', { name: '安装中' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '排队中' })).toBeDisabled()
    // 其他可安装的行仍可触发
    fireEvent.click(screen.getByRole('button', { name: '安装' }))
    expect(onInstall).toHaveBeenCalledWith('goose')
  })

  it('失败行可打开详情抽屉并复制带完整上下文的文本', async () => {
    const { render, screen, fireEvent, within, waitFor } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')
    clipboardCopy.mockClear()

    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            type: 'claude',
            availability: 'unavailable',
            error: '网络不可达，请检查电脑网络后重试',
            errorDetail:
              '失败阶段: 正在安装\n错误类型: 命令退出码 1\n最近输出:\nnpm ERR! code ENOTFOUND',
          }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByText(/网络不可达/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }))

    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).getByText('安装失败详情')).toBeInTheDocument()
    expect(within(sheet).getByText(/npm ERR! code ENOTFOUND/)).toBeInTheDocument()

    fireEvent.click(within(sheet).getByRole('button', { name: '复制详情' }))
    await waitFor(() => expect(clipboardCopy).toHaveBeenCalledTimes(1))
    const copied = clipboardCopy.mock.calls[0]?.[0] as string
    expect(copied).toContain('Runtime: Claude Code (claude)')
    expect(copied).toContain('当前版本: 未安装')
    expect(copied).toContain('目标版本: 最新版本')
    expect(copied).toContain('原因: 网络不可达，请检查电脑网络后重试')
    expect(copied).toContain('npm ERR! code ENOTFOUND')
  })

  it('按钮：可更新显示升级、已装无更新显示重装、未装显示安装', async () => {
    const { render, screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            type: 'claude',
            version: '1.0.0',
            latestVersion: '2.0.0',
            updateAvailable: true,
          }),
          makeRuntimeInfo({ type: 'codex', version: '0.1.0' }),
          makeRuntimeInfo({ type: 'opencode', availability: 'unavailable', registered: false }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByRole('button', { name: '升级' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重装' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '安装' })).toBeInTheDocument()
    expect(screen.getByText('当前 v1.0.0 · 可升级到 v2.0.0')).toBeInTheDocument()
  })
})
