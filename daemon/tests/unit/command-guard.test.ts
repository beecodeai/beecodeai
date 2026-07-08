/**
 * command-guard argv 语义检测单测 — 纯函数
 *
 * 被测：src/services/command-guard.ts 的 checkArgv(tool, argv, deps)
 *
 * wrapper 传入的是 shell 已解析好的 argv，guard 只做 per-tool argv 语义判断，
 * 不再解析 Bash 字符串。stage 授权由 CLI 层完成，纯函数只标记 needsStageAuth。
 */
import { describe, expect, it } from 'vitest'
import { checkArgv } from '../../src/services/command-guard'

// currentBranch 注入桩：模拟 git symbolic-ref 结果（null = detached/非 git/查询失败）
const onBranch = (name: string | null) => ({ currentBranch: () => name })

describe('checkArgv — git push', () => {
  it('push origin main 拦截（无条件，不需 stage）', () => {
    const r = checkArgv('git', ['push', 'origin', 'main'])
    expect(r.danger).toBe(true)
    expect(r.needsStageAuth).toBe(false)
  })

  it('push origin HEAD:main 拦截', () => {
    expect(checkArgv('git', ['push', 'origin', 'HEAD:main']).danger).toBe(true)
  })

  it('push origin +main 拦截', () => {
    expect(checkArgv('git', ['push', 'origin', '+main']).danger).toBe(true)
  })

  it('push --force 无明确目标拦截', () => {
    expect(checkArgv('git', ['push', '--force']).danger).toBe(true)
  })

  it('push -f origin main 拦截', () => {
    expect(checkArgv('git', ['push', '-f', 'origin', 'main']).danger).toBe(true)
  })

  it('push -uf origin main 拦截（短选项 cluster 含 f）', () => {
    expect(checkArgv('git', ['push', '-uf', 'origin', 'main']).danger).toBe(true)
  })

  it('push -uf origin feature/x 放行（force 到特性分支）', () => {
    expect(checkArgv('git', ['push', '-uf', 'origin', 'feature/x']).danger).toBe(false)
  })

  it('push --force origin feature/x 放行', () => {
    expect(checkArgv('git', ['push', '--force', 'origin', 'feature/x']).danger).toBe(false)
  })

  it('push origin feature/x 放行', () => {
    expect(checkArgv('git', ['push', 'origin', 'feature/x']).danger).toBe(false)
  })

  it('全局选项 -c x=y 后的 push main 仍拦截', () => {
    expect(checkArgv('git', ['-c', 'x=y', 'push', 'origin', 'main']).danger).toBe(true)
  })

  it('--all 无法证明非主分支 → 拦截', () => {
    expect(checkArgv('git', ['push', '--all', 'origin'], onBranch('feature/x')).danger).toBe(true)
  })

  it('--mirror 拦截', () => {
    expect(checkArgv('git', ['push', '--mirror', 'origin'], onBranch('feature/x')).danger).toBe(
      true,
    )
  })

  it('status/fetch 放行', () => {
    expect(checkArgv('git', ['status']).danger).toBe(false)
    expect(checkArgv('git', ['fetch', 'origin']).danger).toBe(false)
  })
})

describe('checkArgv — 裸 git push（无显式 refspec）主干直推防线', () => {
  it('当前分支是 feature → 放行', () => {
    expect(checkArgv('git', ['push'], onBranch('feature/x')).danger).toBe(false)
    expect(checkArgv('git', ['push', 'origin'], onBranch('feature/x')).danger).toBe(false)
  })

  it('当前分支是 main → 拦截', () => {
    expect(checkArgv('git', ['push'], onBranch('main')).danger).toBe(true)
    expect(checkArgv('git', ['push', 'origin'], onBranch('main')).danger).toBe(true)
  })

  it('当前分支是 release/* → 拦截', () => {
    expect(checkArgv('git', ['push'], onBranch('release/1.0')).danger).toBe(true)
  })

  it('detached HEAD / 非 git 目录 / 查询失败（currentBranch=null）→ fail-closed 拦截', () => {
    expect(checkArgv('git', ['push'], onBranch(null)).danger).toBe(true)
    expect(checkArgv('git', ['push', 'origin'], onBranch(null)).danger).toBe(true)
  })

  it('未注入 currentBranch（默认 null）裸 push → fail-closed 拦截', () => {
    expect(checkArgv('git', ['push']).danger).toBe(true)
  })

  it('裸 push 拦截属无条件（不需 stage 授权）', () => {
    expect(checkArgv('git', ['push'], onBranch('main')).needsStageAuth).toBe(false)
  })

  it('裸 HEAD / @ refspec 解析到当前分支：on main 拦截', () => {
    expect(checkArgv('git', ['push', 'origin', 'HEAD'], onBranch('main')).danger).toBe(true)
    expect(checkArgv('git', ['push', 'origin', '@'], onBranch('main')).danger).toBe(true)
  })

  it('裸 HEAD refspec：on feature 放行，currentBranch=null fail-closed 拦截', () => {
    expect(checkArgv('git', ['push', 'origin', 'HEAD'], onBranch('feature/x')).danger).toBe(false)
    expect(checkArgv('git', ['push', 'origin', 'HEAD'], onBranch(null)).danger).toBe(true)
  })

  it('HEAD 与其它 refspec 混用：任一解析到主分支当前分支即拦截', () => {
    expect(checkArgv('git', ['push', 'origin', 'HEAD', 'feature/y'], onBranch('main')).danger).toBe(
      true,
    )
  })
})

describe('checkArgv — gh pr merge', () => {
  it('gh pr merge 拦截且需 stage 授权', () => {
    const r = checkArgv('gh', ['pr', 'merge'])
    expect(r.danger).toBe(true)
    expect(r.needsStageAuth).toBe(true)
  })

  it('缩写 m/me/mer/merg 全部拦截', () => {
    for (const sub of ['m', 'me', 'mer', 'merg', 'merge']) {
      expect(checkArgv('gh', ['pr', sub]).danger).toBe(true)
    }
  })

  it('gh pr create 放行', () => {
    expect(checkArgv('gh', ['pr', 'create']).danger).toBe(false)
  })

  it('全局选项 --repo owner/repo 后 pr m 拦截', () => {
    expect(checkArgv('gh', ['--repo', 'owner/repo', 'pr', 'm']).danger).toBe(true)
  })

  it('全局选项 -R owner/repo 后 pr merge 拦截', () => {
    expect(checkArgv('gh', ['-R', 'owner/repo', 'pr', 'merge']).danger).toBe(true)
  })

  it('pr 与子命令间夹 --repo x 仍拦截', () => {
    expect(checkArgv('gh', ['pr', '--repo', 'x', 'merge']).danger).toBe(true)
  })
})

describe('checkArgv — glab mr merge', () => {
  it('glab mr merge 拦截且需 stage 授权', () => {
    const r = checkArgv('glab', ['mr', 'merge'])
    expect(r.danger).toBe(true)
    expect(r.needsStageAuth).toBe(true)
  })

  it('缩写 m/me/mer/merg 拦截', () => {
    for (const sub of ['m', 'me', 'mer', 'merg', 'merge']) {
      expect(checkArgv('glab', ['mr', sub]).danger).toBe(true)
    }
  })

  it('全局选项 --repo group/project 后 mr m 拦截', () => {
    expect(checkArgv('glab', ['--repo', 'group/project', 'mr', 'm']).danger).toBe(true)
  })

  it('glab mr list 放行', () => {
    expect(checkArgv('glab', ['mr', 'list']).danger).toBe(false)
  })
})

describe('checkArgv — mcporter merge_pull', () => {
  it('mcporter call gitee.merge_pull 拦截且需 stage 授权', () => {
    const r = checkArgv('mcporter', ['call', 'gitee.merge_pull', 'owner=x'])
    expect(r.danger).toBe(true)
    expect(r.needsStageAuth).toBe(true)
  })

  it('裸 merge_pull token 拦截', () => {
    expect(checkArgv('mcporter', ['call', 'merge_pull']).danger).toBe(true)
  })

  it('mcporter list 放行', () => {
    expect(checkArgv('mcporter', ['list']).danger).toBe(false)
  })

  it('全局选项在 call 前仍拦截（--config/--cwd/--log-level x call ...merge_pull）', () => {
    expect(checkArgv('mcporter', ['--config', 'x', 'call', 'gitee.merge_pull']).danger).toBe(true)
    expect(checkArgv('mcporter', ['--cwd', '/x', 'call', 'gitee.merge_pull']).danger).toBe(true)
    expect(checkArgv('mcporter', ['--log-level', 'debug', 'call', 'gitee.merge_pull']).danger).toBe(
      true,
    )
  })

  it('无 call 的 merge_pull 字样不误伤（list --filter merge_pull）', () => {
    expect(checkArgv('mcporter', ['list', '--filter', 'merge_pull']).danger).toBe(false)
  })
})

describe('checkArgv — git -C 指向其它仓库时用正确 cwd 判定当前分支', () => {
  // currentBranch 桩：按传入 cwd 返回不同分支，模拟 -C 目标仓库在 main
  const byCwd = {
    currentBranch: (cwd?: string) => (cwd === '/repo-on-main' ? 'main' : 'feature/current-cwd'),
  }

  it('git -C <mainRepo> push（裸）→ 用 -C 目标仓库分支(main)判定 → 拦截', () => {
    expect(checkArgv('git', ['-C', '/repo-on-main', 'push'], byCwd).danger).toBe(true)
    expect(checkArgv('git', ['-C', '/repo-on-main', 'push', 'origin'], byCwd).danger).toBe(true)
  })

  it('git -C <mainRepo> push origin HEAD → 拦截', () => {
    expect(checkArgv('git', ['-C', '/repo-on-main', 'push', 'origin', 'HEAD'], byCwd).danger).toBe(
      true,
    )
  })

  it('git -C <featureRepo> push（裸）→ 目标仓库在 feature → 放行', () => {
    expect(checkArgv('git', ['-C', '/repo-on-feature', 'push'], byCwd).danger).toBe(false)
  })

  it('多次 -C 叠加：后一个绝对路径生效', () => {
    // -C /tmp -C /repo-on-main → effective /repo-on-main
    expect(checkArgv('git', ['-C', '/tmp', '-C', '/repo-on-main', 'push'], byCwd).danger).toBe(true)
  })
})
