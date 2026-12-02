/**
 * 运行环境区块纯逻辑单测
 *
 * daemon 下发的 unavailableReason 是中文技术串，展示层只做人话化收敛。
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  dependencyAvailabilityText,
  installPhaseText,
  isRuntimeSelectable,
  runtimeAvailabilityText,
} from '@/lib/runtime-availability'
import type { RuntimeInfo, SystemDependencyInfo } from '@/lib/schemas/computer-capabilities'
import { RuntimeSection } from '@/pages/computers/runtime-section'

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

function makeDependency(over: Partial<SystemDependencyInfo> = {}): SystemDependencyInfo {
  return {
    id: 'git-for-windows',
    status: 'missing',
    installable: true,
    ...over,
  }
}

describe('RuntimeSection compat hint', () => {
  it('已装高于适配上限时显示琥珀色提示与带目标版本的安装按钮', () => {
    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            version: '2.1.300',
            latestVersion: '2.1.289',
            compatOutOfRange: true,
          }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
        onInstallDependency={() => {}}
      />,
    )
    const text = screen.getByText('当前 v2.1.300 · 超出适配范围')
    expect(text.className).toContain('text-amber-600')
    expect(screen.getByRole('button', { name: '安装 v2.1.289' })).toBeInTheDocument()
  })

  it('安装失败时行内显示错误原因，不被超范围提示盖掉', () => {
    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            version: '2.1.300',
            latestVersion: '2.1.289',
            compatOutOfRange: true,
            error: '安装失败：网络中断',
          }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
        onInstallDependency={() => {}}
      />,
    )
    const text = screen.getByText('安装失败：网络中断')
    expect(text.className).toContain('text-destructive')
    expect(screen.queryByText('当前 v2.1.300 · 超出适配范围')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })
})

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

  it('不能单独升级时不提示可升级版本（手机主机版引擎随 APK 更新）', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          version: '1.4.0',
          latestVersion: '1.5.2',
          updateAvailable: true,
          installable: false,
        }),
      ),
    ).toBe('v1.4.0')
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

  it('daemon 明确 supported=false → 「此平台暂不支持」', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          supported: false,
          availability: 'unavailable',
          unavailableReason: '引擎不可用',
        }),
      ),
    ).toBe('此平台暂不支持')
  })

  it('supported=true 时探测失败显示「暂不可用」，不再误报平台不支持（带 installable=false）', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          supported: true,
          installable: false,
          availability: 'unavailable',
          unavailableReason: 'pi version failed with exit code 127',
        }),
      ),
    ).toBe('暂不可用')
  })

  it('老 daemon 不带 supported：沿用「不可安装 + 不可用 = 平台不支持」的旧推断', () => {
    expect(
      runtimeAvailabilityText(makeRuntimeInfo({ installable: false, availability: 'unavailable' })),
    ).toBe('此平台暂不支持')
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

  it('缺 Git Bash 的引擎显示依赖原因，优先于 available', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({ blockedByDependency: 'git-for-windows', version: '1.4.0' }),
      ),
    ).toBe('需要 Git for Windows')
  })

  it('Git 依赖状态文案复用引擎句式和版本口径', () => {
    expect(dependencyAvailabilityText(makeDependency())).toBe('未安装 · 拉取代码、执行命令需要它')
    expect(
      dependencyAvailabilityText(makeDependency({ status: 'ready', version: '2.56.0.windows.4' })),
    ).toBe('v2.56.0.windows.4')
    expect(
      dependencyAvailabilityText(
        makeDependency({
          status: 'ready',
          version: '2.56.0.windows.3',
          latestVersion: '2.56.0.windows.4',
          updateAvailable: true,
        }),
      ),
    ).toBe('当前 v2.56.0.windows.3 ·\n可升级到 v2.56.0.windows.4')
  })

  it('被依赖阻塞的 Runtime 不可被选中', () => {
    expect(
      isRuntimeSelectable(
        makeRuntimeInfo({ availability: 'available', blockedByDependency: 'git-for-windows' }),
      ),
    ).toBe(false)
    expect(isRuntimeSelectable(makeRuntimeInfo({ availability: 'available' }))).toBe(true)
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
        error="电脑离线，暂时无法查看编程软件"
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByText('电脑离线，暂时无法查看编程软件')).toBeInTheDocument()
    expect(screen.queryByText('暂无可用的编程软件')).not.toBeInTheDocument()
  })

  it('请求成功且无数据时才显示「暂无可用的编程软件」', async () => {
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

    expect(screen.getByText('暂无可用的编程软件')).toBeInTheDocument()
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
    expect(screen.queryByText('暂无可用的编程软件')).not.toBeInTheDocument()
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
    expect(screen.getByText('随接入器提供')).toBeInTheDocument()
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
    // 与登录失败共用 components/error-detail-modal.tsx（同一 testid）
    expect(within(sheet).getByTestId('error-detail-modal')).toBeInTheDocument()
    expect(within(sheet).getByText(/npm ERR! code ENOTFOUND/)).toBeInTheDocument()

    fireEvent.click(within(sheet).getByRole('button', { name: '复制详情' }))
    await waitFor(() => expect(clipboardCopy).toHaveBeenCalledTimes(1))
    const copied = clipboardCopy.mock.calls[0]?.[0] as string
    expect(copied).toContain('软件: Claude Code (claude)')
    expect(copied).toContain('当前版本: 未安装')
    expect(copied).toContain('目标版本: 最新版本')
    expect(copied).toContain('原因: 网络不可达，请检查电脑网络后重试')
    expect(copied).toContain('npm ERR! code ENOTFOUND')
  })

  it('Git 行在引擎前，缺依赖时 PI 只显示原因、不显示引擎安装按钮', async () => {
    const { render, screen, fireEvent } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')
    const onInstallDependency = vi.fn()

    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            type: 'pi',
            availability: 'unavailable',
            version: '1.4.0',
            blockedByDependency: 'git-for-windows',
          }),
        ]}
        dependencies={[makeDependency()]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
        onInstallDependency={onInstallDependency}
      />,
    )

    expect(screen.getByText('Git for Windows')).toBeInTheDocument()
    expect(screen.getByText('未安装 · 拉取代码、执行命令需要它')).toBeInTheDocument()
    expect(screen.getByText('需要 Git for Windows')).toBeInTheDocument()
    const installButtons = screen.getAllByRole('button', { name: '安装' })
    expect(installButtons).toHaveLength(1)
    fireEvent.click(installButtons[0])
    expect(onInstallDependency).toHaveBeenCalledWith('git-for-windows')
  })

  it('Git 安装失败可打开同一个详情抽屉并复制依赖上下文', async () => {
    const { render, screen, fireEvent, within, waitFor } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')
    clipboardCopy.mockClear()

    render(
      <RuntimeSection
        runtimeInfos={[]}
        dependencies={[
          makeDependency({
            status: 'error',
            error: '安装包校验失败，请重试',
            errorCode: 'package_invalid',
            errorDetail: 'Authenticode 签名不是 Valid',
          }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
        onInstallDependency={() => {}}
      />,
    )

    expect(screen.getByText('安装包校验失败，请重试', { exact: false })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看详情' }))
    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).getByText('安装失败详情')).toBeInTheDocument()
    expect(within(sheet).getByText(/Authenticode 签名不是 Valid/)).toBeInTheDocument()

    fireEvent.click(within(sheet).getByRole('button', { name: '复制详情' }))
    await waitFor(() => expect(clipboardCopy).toHaveBeenCalledTimes(1))
    const copied = clipboardCopy.mock.calls[0]?.[0] as string
    expect(copied).toContain('软件: Git for Windows (git-for-windows)')
    expect(copied).toContain('原因: 安装包校验失败，请重试')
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
describe('macOS hybrid runtime UI', () => {
  it('shows the version but no install button when the desktop is current', async () => {
    const { render } = await import('@testing-library/react')
    const { screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            type: 'deepseekharness',
            version: '0.2.1-rc.5',
            installable: false,
          }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByText('v0.2.1-rc.5')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重装' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '安装' })).not.toBeInTheDocument()
  })

  it('offers an npm upgrade when the desktop is behind npm latest', async () => {
    const { render } = await import('@testing-library/react')
    const { screen } = await import('@testing-library/react')
    const { RuntimeSection } = await import('@/pages/computers/runtime-section')

    render(
      <RuntimeSection
        runtimeInfos={[
          makeRuntimeInfo({
            type: 'deepseekharness',
            version: '0.2.1-rc.3',
            latestVersion: '0.2.1-rc.5',
            updateAvailable: true,
          }),
        ]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onInstall={() => {}}
      />,
    )

    expect(screen.getByText('当前 v0.2.1-rc.3 · 可升级到 v0.2.1-rc.5')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '升级' })).toBeInTheDocument()
  })

  it('treats an available but non-installable runtime as a version, not unsupported', () => {
    expect(runtimeAvailabilityText(makeRuntimeInfo({ installable: false, version: '1.2.3' }))).toBe(
      'v1.2.3',
    )
  })
})
describe('runtimeAvailabilityText — non-installable', () => {
  it('keeps 此平台暂不支持 when the runtime is unavailable and not installable', () => {
    expect(
      runtimeAvailabilityText(
        makeRuntimeInfo({
          availability: 'unavailable',
          installable: false,
          unavailableReason: 'claude 未安装或无法启动',
        }),
      ),
    ).toBe('此平台暂不支持')
  })
})
