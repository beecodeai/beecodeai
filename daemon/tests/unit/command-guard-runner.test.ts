/**
 * runGuard 编排单测 — allow/deny/error 决策 + stage 惰性查询
 *
 * 被测：src/services/command-guard-runner.ts 的 runGuard(tool, argv, io)
 * io 全部注入，验证：
 * - 无条件危险（git push 主干/force）→ deny 126，不查 stage
 * - merge 类 → 仅此时查 stage：prmerge 放行，否则 fail-closed deny
 * - 放行 → resolveBin 得真实路径 exit 0；找不到 → error 127
 */
import { describe, expect, it, vi } from 'vitest'
import { runGuard } from '../../src/services/command-guard-runner'

function io(overrides: Record<string, unknown> = {}) {
  return {
    resolvePushTargets: () => ['feature/x'],
    getStage: vi.fn(async () => 'prmerge'),
    resolveBin: vi.fn((tool: string) => `/usr/bin/${tool}`),
    ...overrides,
  }
}

describe('runGuard — 无条件拦截（不查 stage）', () => {
  it('git push origin main → deny 126，getStage 不被调用', async () => {
    const deps = io()
    const r = await runGuard('git', ['push', 'origin', 'main'], deps)
    expect(r.code).toBe(126)
    expect(r.stderr).toBeTruthy()
    expect(deps.getStage).not.toHaveBeenCalled()
  })

  it('裸 git push 解析到 main → deny 126，不查 stage', async () => {
    const deps = io({ resolvePushTargets: () => ['main'] })
    const r = await runGuard('git', ['push'], deps)
    expect(r.code).toBe(126)
    expect(deps.getStage).not.toHaveBeenCalled()
  })
})

describe('runGuard — 放行', () => {
  it('git push origin feature/x → allow 0，stdout 为真实路径', async () => {
    const deps = io()
    const r = await runGuard('git', ['push', 'origin', 'feature/x'], deps)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('/usr/bin/git')
    expect(deps.getStage).not.toHaveBeenCalled()
  })

  it('非 merge 命令 git status → allow 0，getStage 不被调用', async () => {
    const deps = io()
    const r = await runGuard('git', ['status'], deps)
    expect(r.code).toBe(0)
    expect(deps.getStage).not.toHaveBeenCalled()
  })
})

describe('runGuard — merge 类惰性查 stage', () => {
  it('gh pr merge + stage=prmerge → allow 0', async () => {
    const deps = io({ getStage: vi.fn(async () => 'prmerge') })
    const r = await runGuard('gh', ['pr', 'merge'], deps)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('/usr/bin/gh')
    expect(deps.getStage).toHaveBeenCalledOnce()
  })

  it('gh pr merge + stage=reviewing → deny 126', async () => {
    const deps = io({ getStage: vi.fn(async () => 'reviewing') })
    const r = await runGuard('gh', ['pr', 'merge'], deps)
    expect(r.code).toBe(126)
  })

  it('gh pr merge + stage=null（无 task/API 失败）→ fail-closed deny 126', async () => {
    const deps = io({ getStage: vi.fn(async () => null) })
    const r = await runGuard('gh', ['pr', 'merge'], deps)
    expect(r.code).toBe(126)
  })

  it('glab mr m 缩写 + 非 prmerge → deny 126', async () => {
    const deps = io({ getStage: vi.fn(async () => 'developing') })
    const r = await runGuard('glab', ['mr', 'm'], deps)
    expect(r.code).toBe(126)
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
