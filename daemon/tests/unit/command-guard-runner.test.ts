/**
 * runGuard 编排单测 — allow/deny/error 决策 + stage 惰性查询
 *
 * 被测：src/services/command-guard-runner.ts 的 runGuard(tool, argv, io)
 * io 全部注入，验证：
 * - 所有危险命令 → 实时读取特权上下文，只有 privileged executor 放行
 * - 放行 → resolveBin 得真实路径 exit 0；找不到 → error 127
 */
import { describe, expect, it, vi } from 'vitest'
import { runGuard } from '../../src/services/command-guard-runner'

function io(overrides: Record<string, unknown> = {}) {
  return {
    resolvePushTargets: () => ['feature/x'],
    getPrivilegeAuthorization: vi.fn(async () => ({
      taskStatus: 'open',
      privilegedExecutor: true,
      privilegedMode: true,
      agentId: 432914,
      activeAgentIds: [432914, 579047],
      executorAgentId: 432914,
    })),
    resolveBin: vi.fn((tool: string) => `/usr/bin/${tool}`),
    ...overrides,
  }
}

describe('runGuard — 危险命令实时检查特权', () => {
  it('git push origin main → privileged executor 放行', async () => {
    const deps = io()
    const r = await runGuard('git', ['push', 'origin', 'main'], deps)
    expect(r.code).toBe(0)
    expect(deps.getPrivilegeAuthorization).toHaveBeenCalledOnce()
  })

  it('未开启特权时拒绝危险命令', async () => {
    const deps = io({
      resolvePushTargets: () => ['main'],
      getPrivilegeAuthorization: vi.fn(async () => ({
        taskStatus: 'open',
        privilegedExecutor: false,
        privilegedMode: false,
        agentId: 432914,
        activeAgentIds: [432914],
        executorAgentId: 432914,
      })),
    })
    const r = await runGuard('git', ['push'], deps)
    expect(r.code).toBe(126)
    expect(r.stderr).toContain('不是特权执行者')
  })

  it('裸 push 目标解析失败时 privileged executor 仍可放行', async () => {
    const deps = io({ resolvePushTargets: () => null })
    const r = await runGuard('git', ['push'], deps)
    expect(r.code).toBe(0)
    expect(deps.getPrivilegeAuthorization).toHaveBeenCalledOnce()
  })

  it('force push 特性分支不要求特权', async () => {
    const deps = io()
    const r = await runGuard('git', ['push', '--force', 'origin', 'feat/x'], deps)
    expect(r.code).toBe(0)
    expect(deps.getPrivilegeAuthorization).not.toHaveBeenCalled()
  })

  it('executor 换人后下一条危险命令立即按实时角色转移权限', async () => {
    const getPrivilegeAuthorization = vi
      .fn()
      .mockResolvedValueOnce({
        taskStatus: 'open',
        privilegedExecutor: false,
        privilegedMode: true,
        agentId: 867179,
        activeAgentIds: [867179, 266156],
        executorAgentId: 266156,
      })
      .mockResolvedValueOnce({
        taskStatus: 'open',
        privilegedExecutor: true,
        privilegedMode: true,
        agentId: 266156,
        activeAgentIds: [867179, 266156],
        executorAgentId: 266156,
      })
    const deps = io({ getPrivilegeAuthorization })

    expect((await runGuard('git', ['push', 'origin', 'main'], deps)).code).toBe(126)
    expect((await runGuard('git', ['push', 'origin', 'main'], deps)).code).toBe(0)
    expect(getPrivilegeAuthorization).toHaveBeenCalledTimes(2)
  })
})

describe('runGuard — 放行', () => {
  it('git push origin feature/x → allow 0，stdout 为真实路径', async () => {
    const deps = io()
    const r = await runGuard('git', ['push', 'origin', 'feature/x'], deps)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('/usr/bin/git')
    expect(deps.getPrivilegeAuthorization).not.toHaveBeenCalled()
  })

  it('非 merge 命令 git status → allow 0，getStage 不被调用', async () => {
    const deps = io()
    const r = await runGuard('git', ['status'], deps)
    expect(r.code).toBe(0)
    expect(deps.getPrivilegeAuthorization).not.toHaveBeenCalled()
  })
})

describe('runGuard — 平台 merge 使用同一特权授权', () => {
  it('gh pr merge + privileged executor → allow 0', async () => {
    const deps = io()
    const r = await runGuard('gh', ['pr', 'merge'], deps)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('/usr/bin/gh')
    expect(deps.getPrivilegeAuthorization).toHaveBeenCalledOnce()
  })

  it('gh pr merge + 非 executor → deny 126', async () => {
    const deps = io({
      getPrivilegeAuthorization: vi.fn(async () => ({
        taskStatus: 'open',
        privilegedExecutor: false,
        privilegedMode: true,
        agentId: 378036,
        activeAgentIds: [432914, 579047],
        executorAgentId: 432914,
      })),
    })
    const r = await runGuard('gh', ['pr', 'merge'], deps)
    expect(r.code).toBe(126)
    expect(r.stderr).toContain('不是特权执行者')
  })

  it('上下文不可用时使用清楚文案 fail-closed', async () => {
    const deps = io({ getPrivilegeAuthorization: vi.fn(async () => null) })
    const r = await runGuard('gh', ['pr', 'merge'], deps)
    expect(r.code).toBe(126)
    expect(r.stderr).toContain('无法确认当前任务权限')
  })

  it('授权查询异常时 fail-closed，不把错误冒泡给 shell', async () => {
    const deps = io({
      getPrivilegeAuthorization: vi.fn(async () => {
        throw new Error('daemon unavailable')
      }),
    })
    const r = await runGuard('gh', ['pr', 'merge'], deps)
    expect(r.code).toBe(126)
    expect(r.stderr).toContain('无法确认当前任务权限')
  })
})

describe('runGuard — 找不到真实二进制', () => {
  it('放行但 resolveBin 返回 null → error 127', async () => {
    const deps = io({ resolveBin: vi.fn(() => null) })
    const r = await runGuard('git', ['status'], deps)
    expect(r.code).toBe(127)
    expect(r.stderr).toBeTruthy()
  })
})
