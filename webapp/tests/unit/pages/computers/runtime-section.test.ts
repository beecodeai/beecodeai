/**
 * 运行环境区块纯逻辑单测
 *
 * daemon 下发的 unavailableReason 是英文技术串，展示层必须人话化。
 */

import { describe, expect, it } from 'vitest'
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
