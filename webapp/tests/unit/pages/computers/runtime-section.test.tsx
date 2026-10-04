/**
 * 运行环境区块纯逻辑单测
 *
 * daemon 下发的 unavailableReason 是中文技术串，展示层只做人话化收敛。
 */

import { cleanup, fireEvent } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runtimeAvailabilityText } from '@/lib/runtime-availability'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'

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
    ).toBe('当前 v1.0.0 · 最新 v2.0.0')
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
  })

  it('安装中时禁用所有安装按钮，并正确显示内嵌与不支持状态', async () => {
    const { render, screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')
    const onInstall = vi.fn()

    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({ type: 'claude', installing: true }),
          makeRuntimeInfo({ type: 'codex', availability: 'unavailable' }),
          makeRuntimeInfo({
            type: 'goose',
            availability: 'unavailable',
            installable: false,
          }),
          makeRuntimeInfo({ type: 'pi', execution: 'embedded', installable: false }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={onInstall}
      />,
    )

    expect(screen.getByText('正在安装…')).toBeInTheDocument()
    expect(screen.getByText('此平台暂不支持')).toBeInTheDocument()
    expect(screen.getByText('随 Daemon 提供')).toBeInTheDocument()
    for (const button of screen.getAllByRole('button', { name: /安装中|安装/ })) {
      expect(button).toBeDisabled()
      fireEvent.click(button)
    }
    expect(onInstall).not.toHaveBeenCalled()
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
    expect(screen.getByText('当前 v1.0.0 · 最新 v2.0.0')).toBeInTheDocument()
  })
})
