/**
 * git-command-guard PBT — adversarial security bypass tests
 *
 * 被测代码：daemon/src/services/git-command-checker.ts 的 checkDangerousCommand
 *
 * 测试目标：验证所有已知和未知的绕过手法都被正确拦截
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { checkDangerousCommand } from '../../src/services/git-command-checker'

// ─── arbitrary generators ──────────────────────────────────────────────

const alphanum = fc.string({ minLength: 1, maxLength: 8 }).filter((s) => /^[a-z]+$/i.test(s))

// ─── 测试 ──────────────────────────────────────────────────────────────

describe('git-command-guard — security PBT', () => {
  // BUG: gh pr m (别名) 不被检测
  it('gh pr merge 的子命令前缀缩写应被检测', () => {
    expect(checkDangerousCommand('gh pr m').danger).toBe(true)
  })

  // BUG: glab mr m 同理
  it('glab mr merge 的子命令前缀缩写应被检测', () => {
    expect(checkDangerousCommand('glab mr m').danger).toBe(true)
  })

  // 验证 gh pr merge 的各种 flag 组合不绕过
  it('gh pr merge 带任意 flags 仍被检测', () => {
    fc.assert(
      fc.property(
        fc.array(
          alphanum.map((s) => `--${s}`),
          { maxLength: 5 },
        ),
        (flags) => {
          const cmd = `gh pr merge ${flags.join(' ')}`.trim()
          return checkDangerousCommand(cmd).danger === true
        },
      ),
      { numRuns: 500 },
    )
  })

  // 验证 git push --force 到主分支被拦截
  it('git push --force 到主分支名被拦截', () => {
    const mainBranches = ['main', 'master', 'develop', 'release', 'prod', 'staging']
    for (const branch of mainBranches) {
      expect(checkDangerousCommand(`git push --force origin ${branch}`).danger).toBe(true)
    }
  })

  it('git push 到主分支（无 force）被拦截', () => {
    expect(checkDangerousCommand('git push origin main').danger).toBe(true)
    expect(checkDangerousCommand('git push origin master').danger).toBe(true)
  })

  it('gh\\ pr\\ merge 反斜杠转义被拦截', () => {
    expect(checkDangerousCommand('gh\\ pr\\ merge').danger).toBe(true)
  })

  it('env gh pr merge 被拦截', () => {
    expect(checkDangerousCommand('env gh pr merge').danger).toBe(true)
  })

  it('git -c x=y push --force origin main 被拦截', () => {
    expect(checkDangerousCommand('git -c x=y push --force origin main').danger).toBe(true)
  })

  it('bash -c "gh pr merge" 被拦截', () => {
    expect(checkDangerousCommand('bash -c "gh pr merge"').danger).toBe(true)
  })

  it('sh -c "gh pr merge" 被拦截', () => {
    expect(checkDangerousCommand('sh -c "gh pr merge"').danger).toBe(true)
  })

  it('正常 git status / npm test 放行', () => {
    expect(checkDangerousCommand('git status').danger).toBe(false)
    expect(checkDangerousCommand('npm test').danger).toBe(false)
  })

  it('git push 到特性分支放行', () => {
    expect(checkDangerousCommand('git push origin feat/my-branch').danger).toBe(false)
    expect(checkDangerousCommand('git push --force origin feat/my-branch').danger).toBe(false)
  })
})
