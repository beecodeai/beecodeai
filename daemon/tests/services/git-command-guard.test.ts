/**
 * git-command-guard 单元测试
 *
 * 覆盖场景：
 * 1. gh pr merge / glab mr merge / gitee merge_pull → stage≠prmerge 拦截，=prmerge 放行
 * 2. git push <主分支> → 无条件拦截
 * 3. git push --force / -f / --force-with-lease → 无条件拦截
 * 4. 特性分支 / 非 merge 命令 → 放行
 * 5. 多命令拆分 / 命令替换递归 / 全路径 / 引号语义 / sh -c 递归
 * 6. 边界情况（空命令、非 Bash 工具、非 string command 等）
 *
 * 注意：checkDangerousCommand 返回解析结果（不查 DB），
 * createGitCommandGuardHook 才负责 stage 判断。
 */

import { describe, expect, it } from 'vitest'
import {
  buildGitCommandGuardHooks,
  checkDangerousCommand,
  commandBasename,
  createGitCommandGuardHook,
  isForceFlag,
  isMainBranchRefspec,
  splitShellCommands,
  tokenizeCommand,
} from '../../src/services/git-command-guard'

// ============================================================================
// helpers
// ============================================================================

/** 模拟 SDK PreToolUse Hook input（Bash 工具） */
function makeBashInput(command: string, overrides: Record<string, unknown> = {}) {
  return {
    session_id: 'test-session-001',
    transcript_path: '/tmp/test-transcript.json',
    cwd: '/home/user/project',
    hook_event_name: 'PreToolUse' as const,
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'toolu_001',
    ...overrides,
  }
}

/** 调用 hook 并返回 deny 信息 */
async function getDenyReason(
  hook: ReturnType<typeof createGitCommandGuardHook>,
  command: string,
): Promise<string | undefined> {
  const result = await hook(makeBashInput(command), undefined, {
    signal: new AbortController().signal,
  })
  const hso = result?.hookSpecificOutput as Record<string, unknown> | undefined
  if (hso?.permissionDecision !== 'deny') return undefined
  return hso?.permissionDecisionReason as string | undefined
}

// ============================================================================
// commandBasename
// ============================================================================

describe('commandBasename', () => {
  it('strips /usr/bin/ prefix', () => {
    expect(commandBasename('/usr/bin/gh')).toBe('gh')
  })

  it('strips /usr/local/bin/ prefix', () => {
    expect(commandBasename('/usr/local/bin/git')).toBe('git')
  })

  it('strips relative path prefix', () => {
    expect(commandBasename('./bin/gh')).toBe('gh')
  })

  it('keeps bare command unchanged', () => {
    expect(commandBasename('gh')).toBe('gh')
  })

  it('handles deeply nested path', () => {
    expect(commandBasename('/a/b/c/d/glab')).toBe('glab')
  })
})

// ============================================================================
// isForceFlag
// ============================================================================

describe('isForceFlag', () => {
  const forceFlags = ['-f', '--force', '--force-with-lease', '--force-if-includes']
  for (const flag of forceFlags) {
    it(`detects ${flag}`, () => {
      expect(isForceFlag(flag)).toBe(true)
    })
  }

  it('detects --force-with-lease=refs/heads/main', () => {
    expect(isForceFlag('--force-with-lease=refs/heads/main')).toBe(true)
  })

  const nonForce = ['-u', '--set-upstream', '-fu', '--forced', 'force', '-F', '--all']
  for (const flag of nonForce) {
    it(`does NOT detect ${flag}`, () => {
      expect(isForceFlag(flag)).toBe(false)
    })
  }
})

// ============================================================================
// isMainBranchRefspec
// ============================================================================

describe('isMainBranchRefspec', () => {
  const mainBranches = [
    'main',
    'master',
    'develop',
    'release',
    'releases',
    'prod',
    'production',
    'staging',
    'trunk',
    'live',
  ]
  for (const branch of mainBranches) {
    it(`detects ${branch}`, () => {
      expect(isMainBranchRefspec(branch)).toBe(true)
    })
  }

  it('detects release/* glob', () => {
    expect(isMainBranchRefspec('release/v1.0')).toBe(true)
    expect(isMainBranchRefspec('release/2024Q1')).toBe(true)
  })

  it('detects refspec HEAD:main', () => {
    expect(isMainBranchRefspec('HEAD:main')).toBe(true)
  })

  it('detects refspec :main (delete)', () => {
    expect(isMainBranchRefspec(':main')).toBe(true)
  })

  it('detects refspec main:main', () => {
    expect(isMainBranchRefspec('main:main')).toBe(true)
  })

  it('detects refspec refs/heads/main:main', () => {
    expect(isMainBranchRefspec('refs/heads/main:main')).toBe(true)
  })

  it('detects refs/heads/main (bare ref)', () => {
    expect(isMainBranchRefspec('refs/heads/main')).toBe(true)
  })

  it('detects +main (force refspec)', () => {
    expect(isMainBranchRefspec('+main')).toBe(true)
  })

  it('detects +HEAD:main (force refspec)', () => {
    expect(isMainBranchRefspec('+HEAD:main')).toBe(true)
  })

  const nonMainBranches = [
    'dev',
    'feat/x',
    'feature/main',
    'fix/bug-123',
    'origin',
    'HEAD',
    'my-branch',
  ]
  for (const branch of nonMainBranches) {
    it(`does NOT detect ${branch}`, () => {
      expect(isMainBranchRefspec(branch)).toBe(false)
    })
  }
})

// ============================================================================
// tokenizeCommand
// ============================================================================

describe('tokenizeCommand', () => {
  it('splits simple command by spaces', () => {
    expect(tokenizeCommand('gh pr merge')).toEqual(['gh', 'pr', 'merge'])
  })

  it('collapses multiple spaces', () => {
    expect(tokenizeCommand('gh   pr   merge')).toEqual(['gh', 'pr', 'merge'])
  })

  it('handles leading/trailing whitespace', () => {
    expect(tokenizeCommand('  gh pr merge  ')).toEqual(['gh', 'pr', 'merge'])
  })

  it('preserves single-quoted content', () => {
    expect(tokenizeCommand("echo 'hello world'")).toEqual(['echo', 'hello world'])
  })

  it('preserves double-quoted content', () => {
    expect(tokenizeCommand('echo "hello world"')).toEqual(['echo', 'hello world'])
  })

  it('handles escaped quotes in double quotes', () => {
    const result = tokenizeCommand('echo "hello \\"world\\""')
    expect(result[0]).toBe('echo')
    expect(result[1]).toContain('hello')
    expect(result[1]).toContain('world')
  })

  it('handles empty command', () => {
    expect(tokenizeCommand('')).toEqual([])
  })

  it('handles whitespace-only command', () => {
    expect(tokenizeCommand('   ')).toEqual([])
  })

  it('token with = sign stays whole', () => {
    expect(tokenizeCommand('mcporter call gitee.merge_pull owner=beecodeai')).toEqual([
      'mcporter',
      'call',
      'gitee.merge_pull',
      'owner=beecodeai',
    ])
  })
})

// ============================================================================
// splitShellCommands
// ============================================================================

describe('splitShellCommands', () => {
  it('splits on &&', () => {
    const result = splitShellCommands('echo hello && gh pr merge')
    expect(result).toContain('echo hello')
    expect(result).toContain('gh pr merge')
  })

  it('splits on ||', () => {
    const result = splitShellCommands('gh pr merge || echo failed')
    expect(result).toContain('gh pr merge')
    expect(result).toContain('echo failed')
  })

  it('splits on ;', () => {
    const result = splitShellCommands('git checkout main; git push origin main')
    expect(result).toContain('git checkout main')
    expect(result).toContain('git push origin main')
  })

  it('splits on newline', () => {
    const result = splitShellCommands('echo hello\ngh pr merge')
    expect(result).toContain('echo hello')
    expect(result).toContain('gh pr merge')
  })

  it('splits on | (pipe)', () => {
    const result = splitShellCommands('gh pr merge | cat')
    expect(result).toContain('gh pr merge')
    expect(result).toContain('cat')
  })

  it('does NOT split on || as pipe', () => {
    const result = splitShellCommands('a || b')
    expect(result).toEqual(['a', 'b'])
    expect(result.length).toBe(2)
  })

  it('does NOT split on && as pipe', () => {
    const result = splitShellCommands('a && b')
    expect(result).toEqual(['a', 'b'])
  })

  it('respects quotes — does not split inside single quotes', () => {
    const result = splitShellCommands("echo 'hello && world'")
    expect(result).toEqual(["echo 'hello && world'"])
  })

  it('respects quotes — does not split inside double quotes', () => {
    const result = splitShellCommands('echo "hello && world"')
    expect(result).toEqual(['echo "hello && world"'])
  })

  it('recursively expands $(...) command substitution', () => {
    const result = splitShellCommands('echo $(gh pr merge)')
    expect(result).toContain('gh pr merge')
  })

  it('recursively expands backtick command substitution', () => {
    const result = splitShellCommands('echo `gh pr merge`')
    expect(result).toContain('gh pr merge')
  })

  it('handles nested command substitution', () => {
    const result = splitShellCommands('echo $(echo $(gh pr merge))')
    expect(result).toContain('gh pr merge')
  })

  it('handles multiple separators in one command', () => {
    const result = splitShellCommands('git checkout main && git push origin main || echo "done"')
    expect(result).toContain('git checkout main')
    expect(result).toContain('git push origin main')
    expect(result).toContain('echo "done"')
  })
})

// ============================================================================
// checkDangerousCommand — 纯函数（不查 DB，返回 needsStageAuth 标志）
// ============================================================================

describe('checkDangerousCommand', () => {
  // ============================
  // gh pr merge
  // ============================
  describe('gh pr merge — needs stage auth', () => {
    const mergeCases = [
      'gh pr merge',
      'gh pr merge --squash',
      'gh pr merge --rebase',
      'gh pr merge 123',
      'gh pr merge --squash 123',
    ]

    for (const cmd of mergeCases) {
      it(`detects: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(true)
        expect(r.needsStageAuth).toBe(true)
        expect(r.reason).toBeTruthy()
      })
    }

    it('detects full path /usr/bin/gh pr merge', () => {
      const r = checkDangerousCommand('/usr/bin/gh pr merge')
      expect(r.danger).toBe(true)
      expect(r.needsStageAuth).toBe(true)
    })
  })

  describe('gh non-merge — safe', () => {
    const safeCases = [
      'gh pr view',
      'gh pr list',
      'gh pr status',
      'gh pr create',
      'gh issue list',
      'gh auth status',
    ]

    for (const cmd of safeCases) {
      it(`allows: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(false)
      })
    }
  })

  // ============================
  // glab mr merge
  // ============================
  describe('glab mr merge — needs stage auth', () => {
    const mergeCases = ['glab mr merge', 'glab mr merge 12', 'glab mr merge --squash']

    for (const cmd of mergeCases) {
      it(`detects: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(true)
        expect(r.needsStageAuth).toBe(true)
      })
    }

    it('detects full path /usr/local/bin/glab mr merge', () => {
      const r = checkDangerousCommand('/usr/local/bin/glab mr merge')
      expect(r.danger).toBe(true)
    })
  })

  describe('glab non-merge — safe', () => {
    const safeCases = ['glab mr view', 'glab mr list', 'glab mr create']

    for (const cmd of safeCases) {
      it(`allows: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(false)
      })
    }
  })

  // ============================
  // mcporter call ... merge_pull
  // ============================
  describe('mcporter call gitee.merge_pull — needs stage auth', () => {
    it('detects server.tool form', () => {
      const r = checkDangerousCommand(
        'mcporter call gitee.merge_pull owner=beecodeai repo=example number=15',
      )
      expect(r.danger).toBe(true)
      expect(r.needsStageAuth).toBe(true)
    })

    it('detects quoted function-call form', () => {
      const r = checkDangerousCommand(
        'mcporter call "gitee.merge_pull(owner: \\"beecodeai\\", number: 15)"',
      )
      expect(r.danger).toBe(true)
      expect(r.needsStageAuth).toBe(true)
    })
  })

  describe('mcporter non-merge — safe', () => {
    const safeCases = [
      'mcporter call gitee.create_pull owner=X repo=Y',
      'mcporter call gitee.manage_pull_review owner=beecodeai repo=example number=15 action=approve',
      'mcporter list gitee',
    ]

    for (const cmd of safeCases) {
      it(`allows: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(false)
      })
    }
  })

  // ============================
  // git push --force
  // ============================
  describe('git push --force — conditional block', () => {
    const stillBlocked = [
      // No refspec → can't verify target, conservative block
      { label: 'git push --force', cmd: 'git push --force' },
      { label: 'git push -f', cmd: 'git push -f' },
      { label: 'git push --force-with-lease', cmd: 'git push --force-with-lease' },
      { label: 'git push --force-if-includes', cmd: 'git push --force-if-includes' },
      // Force + only remote (no refspec) — unknown target
      { label: 'git push -f origin', cmd: 'git push -f origin' },
      { label: 'git push --force origin', cmd: 'git push --force origin' },
      // Force + HEAD/@ — resolves to current branch, unknown target
      { label: 'git push -f origin HEAD', cmd: 'git push -f origin HEAD' },
      { label: 'git push -f origin @', cmd: 'git push -f origin @' },
      // Force + main branch refspec
      { label: 'git push origin main --force', cmd: 'git push origin main --force' },
      { label: 'git push -f origin main', cmd: 'git push -f origin main' },
      {
        label: 'git push --force-with-lease=refs/heads/main origin main',
        cmd: 'git push --force-with-lease=refs/heads/main origin main',
      },
      // Force + refspec targeting main (src:dst form)
      { label: 'git push -f origin feat/x:main', cmd: 'git push -f origin feat/x:main' },
      { label: 'git push -f origin HEAD:main', cmd: 'git push -f origin HEAD:main' },
    ]

    const nowAllowed = [
      // Force + non-main branch refspec (rebase workflow)
      {
        label: 'git push --force-with-lease origin feat/x',
        cmd: 'git push --force-with-lease origin feat/x',
      },
      { label: 'git push -f origin feat/x', cmd: 'git push -f origin feat/x' },
      { label: 'git push -f origin HEAD:feat/x', cmd: 'git push -f origin HEAD:feat/x' },
      // Force refspec without -f flag
      { label: 'git push origin +feat/x', cmd: 'git push origin +feat/x' },
    ]

    for (const { label, cmd } of stillBlocked) {
      it(`blocks: ${label}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(true)
        expect(r.needsStageAuth).toBe(false)
        expect(r.reason).toBeTruthy()
      })
    }

    for (const { label, cmd } of nowAllowed) {
      it(`allows: ${label}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(false)
      })
    }
  })

  // ============================
  // git push <主分支>
  // ============================
  describe('git push <main branch> — unconditional block', () => {
    const mainPushCases: string[] = [
      'git push origin main',
      'git push origin master',
      'git push origin develop',
      'git push origin release',
      'git push origin prod',
      'git push origin production',
      'git push origin staging',
      'git push origin trunk',
      'git push origin live',
    ]

    for (const cmd of mainPushCases) {
      it(`detects: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(true)
        expect(r.needsStageAuth).toBe(false)
      })
    }

    it('detects release/* refspec', () => {
      const r = checkDangerousCommand('git push origin release/v1.0')
      expect(r.danger).toBe(true)
    })

    it('detects HEAD:main refspec', () => {
      const r = checkDangerousCommand('git push origin HEAD:main')
      expect(r.danger).toBe(true)
    })

    it('detects :main (delete remote branch)', () => {
      const r = checkDangerousCommand('git push origin :main')
      expect(r.danger).toBe(true)
    })

    it('detects refs/heads/main', () => {
      const r = checkDangerousCommand('git push origin refs/heads/main')
      expect(r.danger).toBe(true)
    })

    it('detects +main (force refspec, caught by main branch check)', () => {
      const r = checkDangerousCommand('git push origin +main')
      expect(r.danger).toBe(true)
    })
  })

  // ============================
  // git 全局选项绕过 — 仍能检测
  // ============================
  describe('git global options — still detected', () => {
    const bypassCases = [
      // 短选项带参数
      { label: 'git -c x=y push -f origin main', cmd: 'git -c x=y push -f origin main' },
      { label: 'git -C /tmp push origin main', cmd: 'git -C /tmp push origin main' },
      // 长选项等号形式
      {
        label: 'git --git-dir=/x push -f origin main',
        cmd: 'git --git-dir=/x push -f origin main',
      },
      { label: 'git --work-tree=/x push origin main', cmd: 'git --work-tree=/x push origin main' },
      // 长选项空格形式
      {
        label: 'git --git-dir /x push -f origin main',
        cmd: 'git --git-dir /x push -f origin main',
      },
      {
        label: 'git --work-tree /x push -f origin main',
        cmd: 'git --work-tree /x push -f origin main',
      },
      {
        label: 'git --namespace ns push -f origin main',
        cmd: 'git --namespace ns push -f origin main',
      },
      {
        label: 'git --shallow-file /x push -f origin main',
        cmd: 'git --shallow-file /x push -f origin main',
      },
      // --no- 否定变体
      {
        label: 'git --no-literal-pathspecs push -f origin main',
        cmd: 'git --no-literal-pathspecs push -f origin main',
      },
      // 混合场景
      {
        label: 'git --git-dir /x --no-pager push -f origin main',
        cmd: 'git --git-dir /x --no-pager push -f origin main',
      },
      {
        label: 'git --bare --no-pager push -f origin main',
        cmd: 'git --bare --no-pager push -f origin main',
      },
      // 布尔 flag
      { label: 'git --no-pager push -f origin main', cmd: 'git --no-pager push -f origin main' },
      {
        label: 'git --no-optional-locks push origin main',
        cmd: 'git --no-optional-locks push origin main',
      },
    ]

    for (const { label, cmd } of bypassCases) {
      it(`detects: ${label}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(true)
      })
    }

    it('allows git -c x=y push origin feat/x (non-main)', () => {
      const r = checkDangerousCommand('git -c x=y push origin feat/x')
      expect(r.danger).toBe(false)
    })
  })

  // ============================
  // git push 特性分支 → 放行
  // ============================
  describe('git push feature branch — safe', () => {
    const safeCases = [
      'git push origin feat/x',
      'git push origin feature/new-feature',
      'git push origin fix/bug-123',
      'git push origin dev',
      'git push -u origin feat/x',
      'git push --set-upstream origin feat/x',
    ]

    for (const cmd of safeCases) {
      it(`allows: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(false)
      })
    }

    it('allows bare git push (no refspec)', () => {
      const r = checkDangerousCommand('git push')
      expect(r.danger).toBe(false)
    })

    it('allows git push origin (no refspec)', () => {
      const r = checkDangerousCommand('git push origin')
      expect(r.danger).toBe(false)
    })
  })

  // ============================
  // 多命令拼接
  // ============================
  describe('multi-command (checked at hook level)', () => {
    it('detects danger in multi-command — pure function checks single cmd', () => {
      // checkDangerousCommand 只管单命令，多命令由 hook 层处理
      const r = checkDangerousCommand('cd /tmp && gh pr merge')
      // "cd /tmp && gh pr merge" 整个作为单命令传入 — tokenize 会把它当成一个整体
      // 第一个 token 是 "cd"，不是危险命令
      expect(r.danger).toBe(false)
    })
  })

  // ============================
  // sh -c / bash -c 递归
  // ============================
  describe('sh -c / bash -c recursive', () => {
    it('recursively detects gh pr merge inside sh -c', () => {
      const r = checkDangerousCommand('sh -c "gh pr merge"')
      expect(r.danger).toBe(true)
      expect(r.needsStageAuth).toBe(true)
    })

    it('recursively detects git push --force inside bash -c', () => {
      const r = checkDangerousCommand('bash -c "git push --force origin main"')
      expect(r.danger).toBe(true)
      expect(r.needsStageAuth).toBe(false)
    })

    it('allows safe command inside sh -c', () => {
      const r = checkDangerousCommand('sh -c "echo hello"')
      expect(r.danger).toBe(false)
    })

    it('detects bash -ic "gh pr merge" (combined short option)', () => {
      const r = checkDangerousCommand('bash -ic "gh pr merge"')
      expect(r.danger).toBe(true)
      expect(r.needsStageAuth).toBe(true)
    })

    it('detects bash -ci "gh pr merge" (combined short option)', () => {
      const r = checkDangerousCommand('bash -ci "gh pr merge"')
      expect(r.danger).toBe(true)
    })
  })

  // ============================
  // env / VAR= 前缀 — 仍然检测到危险命令
  // ============================
  describe('env / VAR= prefix — still detected', () => {
    const envCases = [
      { label: 'env gh pr merge', cmd: 'env gh pr merge' },
      { label: 'env VAR=1 gh pr merge', cmd: 'env VAR=1 gh pr merge' },
      { label: '/usr/bin/env gh pr merge', cmd: '/usr/bin/env gh pr merge' },
      { label: 'GIT_DIR=/tmp git push origin main', cmd: 'GIT_DIR=/tmp git push origin main' },
      { label: 'env -i gh pr merge', cmd: 'env -i gh pr merge' },
      { label: 'env -- gh pr merge', cmd: 'env -- gh pr merge' },
    ]

    for (const { label, cmd } of envCases) {
      it(`detects: ${label}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(true)
      })
    }

    it('allows env git push --force to non-main branch (rebase workflow)', () => {
      const r = checkDangerousCommand('env git push --force origin feat/x')
      expect(r.danger).toBe(false)
    })
  })

  // ============================
  // 反斜杠转义空格 — 仍然检测到
  // ============================
  describe('backslash-escaped spaces — still detected', () => {
    it('detects gh\\ pr\\ merge (escaped spaces)', () => {
      const r = checkDangerousCommand('gh\\ pr\\ merge')
      expect(r.danger).toBe(true)
      expect(r.needsStageAuth).toBe(true)
    })

    it('detects git\\ push\\ origin\\ main (escaped spaces)', () => {
      const r = checkDangerousCommand('git\\ push\\ origin\\ main')
      expect(r.danger).toBe(true)
    })
  })

  // ============================
  // 变量绕过 — 放行（已知局限）
  // ============================
  describe('variable bypass — allows (known limitation)', () => {
    it('allows git push origin "$BRANCH" (variable — cannot resolve statically)', () => {
      const r = checkDangerousCommand('git push origin "$BRANCH"')
      expect(r.danger).toBe(false)
    })

    it('allows git push origin $BRANCH (variable)', () => {
      const r = checkDangerousCommand('git push origin $BRANCH')
      expect(r.danger).toBe(false)
    })
  })

  // ============================
  // 非 git/gh 命令 — 放行
  // ============================
  describe('non-git commands — safe', () => {
    const safeCases = [
      'echo hello',
      'npm test',
      'ls -la',
      'cat file.txt',
      'git status',
      'git commit -m "fix"',
      'git diff',
      'git log',
    ]

    for (const cmd of safeCases) {
      it(`allows: ${cmd}`, () => {
        const r = checkDangerousCommand(cmd)
        expect(r.danger).toBe(false)
      })
    }
  })
})

// ============================================================================
// createGitCommandGuardHook — hook 回调（含 DB 查询，这里仅测非 DB 路径）
// ============================================================================

describe('createGitCommandGuardHook', () => {
  it('returns empty for non-Bash tool', async () => {
    const hook = createGitCommandGuardHook('test-task-id')
    const input = makeBashInput('gh pr merge', { tool_name: 'Read' })
    const result = await hook(input, undefined, { signal: new AbortController().signal })
    expect(result).toEqual({})
  })

  it('returns empty for empty command', async () => {
    const hook = createGitCommandGuardHook('test-task-id')
    const input = makeBashInput('')
    const result = await hook(input, undefined, { signal: new AbortController().signal })
    expect(result).toEqual({})
  })

  it('returns empty when tool_input is not an object', async () => {
    const hook = createGitCommandGuardHook('test-task-id')
    const input = makeBashInput('', { tool_input: 'not-an-object' })
    const result = await hook(input, undefined, { signal: new AbortController().signal })
    expect(result).toEqual({})
  })

  it('returns empty when command is not a string', async () => {
    const hook = createGitCommandGuardHook('test-task-id')
    const input = makeBashInput('', { tool_input: { command: 123 } })
    const result = await hook(input, undefined, { signal: new AbortController().signal })
    expect(result).toEqual({})
  })

  // === 以下测试依赖真实 DB（仅在集成测试中验证）===
  // stage≠prmerge 拦截、stage=prmerge 放行 → 参考集成测试

  it('denies gh pr merge (without DB — taskId invalid, fail-closed)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'gh pr merge')
    expect(reason).toBeTruthy()
  })

  it('denies git push --force', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'git push --force origin main')
    expect(reason).toBeTruthy()
  })

  it('denies git -c x=y push -f origin main (global option bypass)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'git -c x=y push -f origin main')
    expect(reason).toBeTruthy()
  })

  it('denies multi-command with danger', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'cd /tmp && gh pr merge')
    expect(reason).toBeTruthy()
  })

  it('denies command substitution $(gh pr merge)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'echo $(gh pr merge)')
    expect(reason).toBeTruthy()
  })

  it('denies backtick command substitution', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'echo `gh pr merge`')
    expect(reason).toBeTruthy()
  })

  it('allows safe git push to feature branch', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'git push origin feat/my-feature')
    expect(reason).toBeUndefined()
  })

  it('allows safe gh pr view', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'gh pr view')
    expect(reason).toBeUndefined()
  })

  it('blocks main thread Bash (does NOT have agent_id gate)', async () => {
    // 主线程无 agent_id，但仍应拦截
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'gh pr merge')
    expect(reason).toBeTruthy()
  })

  it('blocks sub-agent Bash (does NOT have agent_id gate)', async () => {
    // 子 agent 有 agent_id，但仍应拦截（和 image-read-guard 不同）
    const input = makeBashInput('gh pr merge', {
      agent_id: 'sub-agent-abc',
      agent_type: 'general-purpose',
    })
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const result = await hook(input, undefined, { signal: new AbortController().signal })
    const hso = result?.hookSpecificOutput as Record<string, unknown> | undefined
    expect(hso?.permissionDecision).toBe('deny')
  })

  it('denies full path /usr/bin/gh pr merge', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, '/usr/bin/gh pr merge')
    expect(reason).toBeTruthy()
  })

  it('denies git push origin main (unconditional)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'git push origin main')
    expect(reason).toBeTruthy()
  })

  it('allows force push to feature branch (rebase workflow)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'git push -f origin feat/x')
    expect(reason).toBeUndefined()
  })

  it('denies env gh pr merge (env prefix bypass)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'env gh pr merge')
    expect(reason).toBeTruthy()
  })

  it('denies VAR=value git push origin main (env assignment bypass)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'GIT_DIR=/tmp git push origin main')
    expect(reason).toBeTruthy()
  })

  it('denies bash -ic "gh pr merge" (combined short option bypass)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'bash -ic "gh pr merge"')
    expect(reason).toBeTruthy()
  })

  it('denies gh\\ pr\\ merge (backslash-escaped spaces bypass)', async () => {
    const hook = createGitCommandGuardHook('nonexistent-task-id')
    const reason = await getDenyReason(hook, 'gh\\ pr\\ merge')
    expect(reason).toBeTruthy()
  })
})

// ============================================================================
// buildGitCommandGuardHooks
// ============================================================================

describe('buildGitCommandGuardHooks', () => {
  it('always returns Bash matcher (unconditional registration)', () => {
    const hooks = buildGitCommandGuardHooks('test-task-id')
    expect(hooks).toHaveLength(1)
    expect(hooks[0].matcher).toBe('Bash')
    expect(hooks[0].hooks).toHaveLength(1)
    expect(typeof hooks[0].hooks[0]).toBe('function')
  })
})
