import { describe, expect, it } from 'vitest'
import { isGitLike, REPO_TYPES } from '../../src/utils/repo-type'

describe('isGitLike', () => {
  it('把外部 Git 与内置 Gitea 都当作 git 语义', () => {
    expect(isGitLike('git')).toBe(true)
    expect(isGitLike('builtin_gitea')).toBe(true)
  })

  it('不把 local_path / empty / 未知类型当成 git', () => {
    expect(isGitLike('local_path')).toBe(false)
    expect(isGitLike('empty')).toBe(false)
    expect(isGitLike('unknown')).toBe(false)
  })

  it('REPO_TYPES 覆盖四种来源，顺序稳定', () => {
    expect(REPO_TYPES).toEqual(['git', 'builtin_gitea', 'local_path', 'empty'])
  })
})
