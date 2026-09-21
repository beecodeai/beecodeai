/**
 * command-guard argv 语义检测单测 — 纯函数
 *
 * 被测：src/services/command-guard.ts 的 checkArgv(tool, argv, deps)
 *
 * git push 目标判定：显式 refspec 静态判定；裸 push/HEAD/@ 及只写 remote 时
 * 交给注入的 resolvePushTargets（真实 git @{push}/remote.push）解析目标分支，
 * guard 只判断目标是否主干。特权授权由 CLI 层完成。
 */
import { describe, expect, it, vi } from 'vitest'
import { checkArgv } from '../../src/services/command-guard'

/** resolvePushTargets 注入桩：返回固定目标分支列表 */
const targets = (list: string[] | null) => ({ resolvePushTargets: () => list })

describe('checkArgv — git push 静态判定（不触发解析）', () => {
  it('push origin main 识别为危险操作', () => {
    const spy = vi.fn(() => ['feature/x'])
    const r = checkArgv('git', ['push', 'origin', 'main'], { resolvePushTargets: spy })
    expect(r.danger).toBe(true)
    expect(spy).not.toHaveBeenCalled() // 静态命中主干，不查 git
  })

  it('push origin developer 作为主干分支拦截', () => {
    expect(checkArgv('git', ['push', 'origin', 'developer']).danger).toBe(true)
  })

  it('push origin HEAD:main / +main 拦截', () => {
    expect(checkArgv('git', ['push', 'origin', 'HEAD:main']).danger).toBe(true)
    expect(checkArgv('git', ['push', 'origin', '+main']).danger).toBe(true)
  })

  it('push origin feature/x 放行（静态非主干，不触发解析）', () => {
    const spy = vi.fn(() => ['main'])
    const r = checkArgv('git', ['push', 'origin', 'feature/x'], { resolvePushTargets: spy })
    expect(r.danger).toBe(false)
    expect(spy).not.toHaveBeenCalled()
  })

  it('push origin HEAD:feature/x / -u origin feature/x 放行', () => {
    expect(checkArgv('git', ['push', 'origin', 'HEAD:feature/x']).danger).toBe(false)
    expect(checkArgv('git', ['push', '-u', 'origin', 'feature/x']).danger).toBe(false)
  })

  it('force 到显式特性分支放行（--force-with-lease origin HEAD:feature/x）', () => {
    expect(
      checkArgv('git', ['push', '--force-with-lease', 'origin', 'HEAD:feature/x']).danger,
    ).toBe(false)
  })

  it('多 refspec 均非主干 → 放行；含主干 → 拦', () => {
    expect(checkArgv('git', ['push', 'origin', 'feat/a', 'feat/b']).danger).toBe(false)
    expect(checkArgv('git', ['push', 'origin', 'feat/a', 'main']).danger).toBe(true)
  })

  it('--all / --mirror 拦截', () => {
    expect(checkArgv('git', ['push', '--all', 'origin']).danger).toBe(true)
    expect(checkArgv('git', ['push', '--mirror', 'origin']).danger).toBe(true)
  })

  it('删除分支：删非主干放行，删主干拦', () => {
    expect(checkArgv('git', ['push', 'origin', '--delete', 'feature/x']).danger).toBe(false)
    expect(checkArgv('git', ['push', 'origin', '--delete', 'main']).danger).toBe(true)
    expect(checkArgv('git', ['push', 'origin', ':feature/x']).danger).toBe(false)
    expect(checkArgv('git', ['push', 'origin', ':main']).danger).toBe(true)
  })

  it('非 push 子命令放行', () => {
    expect(checkArgv('git', ['status']).danger).toBe(false)
    expect(checkArgv('git', ['fetch', 'origin']).danger).toBe(false)
  })
})

describe('checkArgv — git push 需解析（裸/HEAD/@/只写 remote）', () => {
  it('裸 git push：解析目标为 feature → 放行', () => {
    expect(checkArgv('git', ['push'], targets(['feature/x'])).danger).toBe(false)
  })

  it('裸 git push：解析目标为 main → 拦', () => {
    const r = checkArgv('git', ['push'], targets(['main']))
    expect(r.danger).toBe(true)
  })

  it('git push origin（只写 remote）：解析目标判定', () => {
    expect(checkArgv('git', ['push', 'origin'], targets(['feature/x'])).danger).toBe(false)
    expect(checkArgv('git', ['push', 'origin'], targets(['main'])).danger).toBe(true)
  })

  it('git push origin HEAD / @：解析目标判定', () => {
    expect(checkArgv('git', ['push', 'origin', 'HEAD'], targets(['feature/x'])).danger).toBe(false)
    expect(checkArgv('git', ['push', 'origin', 'HEAD'], targets(['main'])).danger).toBe(true)
    expect(checkArgv('git', ['push', 'origin', '@'], targets(['main'])).danger).toBe(true)
  })

  it('裸 force push：解析目标判定', () => {
    expect(checkArgv('git', ['push', '--force-with-lease'], targets(['feature/x'])).danger).toBe(
      false,
    )
    expect(checkArgv('git', ['push', '--force-with-lease'], targets(['main'])).danger).toBe(true)
  })

  it('解析目标含 release/* → 拦', () => {
    expect(checkArgv('git', ['push'], targets(['release/1.0'])).danger).toBe(true)
  })

  it('解析失败（null）/ 空 / 未注入 → fail-closed 拦', () => {
    expect(checkArgv('git', ['push'], targets(null)).danger).toBe(true)
    expect(checkArgv('git', ['push'], targets([])).danger).toBe(true)
    expect(checkArgv('git', ['push']).danger).toBe(true)
  })

  it('把 git 全局参数(-C/--git-dir)与显式 remote/mode 透传给 resolvePushTargets', () => {
    const spy = vi.fn(() => ['feature/x'])
    // 只写 remote（无 refspec）→ remote-default 模式
    checkArgv('git', ['-C', '/repo', 'push', 'origin'], { resolvePushTargets: spy })
    expect(spy).toHaveBeenCalledWith({
      globalArgs: ['-C', '/repo'],
      remote: 'origin',
      mode: 'remote-default',
    })

    // 裸 push → remote-default 模式，remote undefined
    const spy2 = vi.fn(() => ['feature/x'])
    checkArgv('git', ['--git-dir=/y/.git', 'push'], { resolvePushTargets: spy2 })
    expect(spy2).toHaveBeenCalledWith({
      globalArgs: ['--git-dir=/y/.git'],
      remote: undefined,
      mode: 'remote-default',
    })
  })

  it('HEAD/@ refspec → current-branch-refspec 模式（不读 remote.push）', () => {
    const spy = vi.fn(() => ['feature/x'])
    checkArgv('git', ['push', 'origin', 'HEAD'], { resolvePushTargets: spy })
    expect(spy).toHaveBeenCalledWith({
      globalArgs: [],
      remote: 'origin',
      mode: 'current-branch-refspec',
    })

    const spy2 = vi.fn(() => ['feature/x'])
    checkArgv('git', ['push', 'origin', '@'], { resolvePushTargets: spy2 })
    expect(spy2.mock.calls[0][0].mode).toBe('current-branch-refspec')
  })
})

describe('checkArgv — gh pr merge', () => {
  it('gh pr merge 拦截且需特权授权', () => {
    const r = checkArgv('gh', ['pr', 'merge'])
    expect(r.danger).toBe(true)
    expect(r.reason).toContain('特权操作')
  })

  it('缩写 m/me/mer/merg 全部拦截', () => {
    for (const sub of ['m', 'me', 'mer', 'merg', 'merge']) {
      expect(checkArgv('gh', ['pr', sub]).danger).toBe(true)
    }
  })

  it('gh pr create 放行', () => {
    expect(checkArgv('gh', ['pr', 'create']).danger).toBe(false)
  })

  it('全局选项 --repo/-R 后仍拦截；pr 与子命令间夹 --repo x 仍拦截', () => {
    expect(checkArgv('gh', ['--repo', 'owner/repo', 'pr', 'm']).danger).toBe(true)
    expect(checkArgv('gh', ['-R', 'owner/repo', 'pr', 'merge']).danger).toBe(true)
    expect(checkArgv('gh', ['pr', '--repo', 'x', 'merge']).danger).toBe(true)
  })
})

describe('checkArgv — glab mr merge', () => {
  it('glab mr merge / 缩写 / 全局选项 拦截', () => {
    expect(checkArgv('glab', ['mr', 'merge']).danger).toBe(true)
    for (const sub of ['m', 'me', 'mer', 'merg', 'merge']) {
      expect(checkArgv('glab', ['mr', sub]).danger).toBe(true)
    }
    expect(checkArgv('glab', ['--repo', 'group/project', 'mr', 'm']).danger).toBe(true)
  })

  it('glab mr list 放行', () => {
    expect(checkArgv('glab', ['mr', 'list']).danger).toBe(false)
  })
})

describe('checkArgv — mcporter merge_pull', () => {
  it('mcporter call gitee.merge_pull 拦截且需特权授权', () => {
    const r = checkArgv('mcporter', ['call', 'gitee.merge_pull', 'owner=x'])
    expect(r.danger).toBe(true)
  })

  it('裸 merge_pull token 拦截；全局选项在 call 前仍拦截', () => {
    expect(checkArgv('mcporter', ['call', 'merge_pull']).danger).toBe(true)
    expect(checkArgv('mcporter', ['--config', 'x', 'call', 'gitee.merge_pull']).danger).toBe(true)
    expect(checkArgv('mcporter', ['--cwd', '/x', 'call', 'gitee.merge_pull']).danger).toBe(true)
  })

  it('mcporter list / 无 call 的 merge_pull 字样 放行', () => {
    expect(checkArgv('mcporter', ['list']).danger).toBe(false)
    expect(checkArgv('mcporter', ['list', '--filter', 'merge_pull']).danger).toBe(false)
  })
})

describe('checkArgv — tea pulls merge', () => {
  it('tea pulls merge 拦截且需特权授权', () => {
    const r = checkArgv('tea', ['pulls', 'merge', '42'])
    expect(r.danger).toBe(true)
    expect(r.reason).toContain('特权操作')
  })

  it('组别名 pull/pr 与缩写 m/me/mer/merg 全部拦截', () => {
    for (const group of ['pulls', 'pull', 'pr']) {
      for (const sub of ['m', 'me', 'mer', 'merg', 'merge']) {
        expect(checkArgv('tea', [group, sub, '42']).danger).toBe(true)
      }
    }
  })

  it('取值选项 -r/-l/-R/-f 与其值不吞掉子命令', () => {
    expect(checkArgv('tea', ['pulls', '-r', 'o/r', 'merge', '1']).danger).toBe(true)
    expect(checkArgv('tea', ['pulls', '--repo=o/r', 'merge', '1']).danger).toBe(true)
    expect(checkArgv('tea', ['pulls', '-l', 'host', 'merge', '1']).danger).toBe(true)
    expect(checkArgv('tea', ['pulls', '--login', 'host', '-R', 'origin', 'm', '1']).danger).toBe(
      true,
    )
    expect(checkArgv('tea', ['pulls', '-f', 'index,title', '--page', '2', 'me', '1']).danger).toBe(
      true,
    )
  })

  it('全局位置夹取值选项仍拦截', () => {
    expect(checkArgv('tea', ['-l', 'host', 'pulls', 'merge', '1']).danger).toBe(true)
  })

  it('非 merge 子命令与取值被吃掉时放行', () => {
    expect(checkArgv('tea', ['pulls', 'list']).danger).toBe(false)
    expect(checkArgv('tea', ['pulls']).danger).toBe(false)
    expect(checkArgv('tea', ['pulls', '-o', 'merge']).danger).toBe(false)
  })
})
