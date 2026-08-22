/**
 * 运行环境区块纯逻辑单测
 *
 * daemon 下发的 unavailableReason 是英文技术串，展示层必须人话化。
 */

import { cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import { runtimeAvailabilityText } from '@/pages/computers/runtime-section'

function makeRuntimeInfo(over: Partial<RuntimeInfo> = {}): RuntimeInfo {
  return {
    type: 'claude',
    name: 'Claude',
    supportsBuiltinModels: true,
    included: true,
    execution: 'externalProduct',
    registered: true,
    availability: 'available',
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

  it('daemon 报告未安装 → 「未安装」', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          availability: 'unavailable',
          registered: false,
          unavailableReason: 'claude is not installed or could not be started',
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
          unavailableReason: 'Runtime adapter is not included in this build',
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
          unavailableReason: 'Runtime adapter failed to register',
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
      />,
    )

    expect(screen.getByText('电脑离线，暂时无法查看编程工具')).toBeInTheDocument()
    expect(screen.queryByText('暂无可用的编程工具')).not.toBeInTheDocument()
  })

  it('请求成功且无数据时才显示「暂无可用的编程工具」', async () => {
    const { render } = await import('@testing-library/react')
    const { screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(<RuntimeSection runtimeInfos={[]} loading={false} error={null} onRetry={() => {}} />)

    expect(screen.getByText('暂无可用的编程工具')).toBeInTheDocument()
  })

  it('有数据时逐项显示名称与状态，不显示错误或空态', async () => {
    const { render } = await import('@testing-library/react')
    const { screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(
      <RuntimeSection
        runtimeInfos={[makeRuntimeInfo({ type: 'claude', name: 'Claude Code', version: '1.0.0' })]}
        loading={false}
        error={null}
        onRetry={() => {}}
      />,
    )

    expect(screen.getByText('Claude Code')).toBeInTheDocument()
    expect(screen.getByText('v1.0.0')).toBeInTheDocument()
    expect(screen.queryByText('暂无可用的编程工具')).not.toBeInTheDocument()
  })
})
