/**
 * validateGitUrl 单元测试 — git_url 安全校验
 */

import { describe, expect, it } from 'vitest'
import { validateGitUrl } from '../../src/services/exec-utils'

describe('validateGitUrl', () => {
  // ✅ 应该通过的安全 URL
  describe('允许的 URL 格式', () => {
    it('允许 https://', () => {
      expect(validateGitUrl('https://github.com/user/repo.git')).toBeNull()
    })

    it('允许 http://', () => {
      expect(validateGitUrl('http://internal-git/repo.git')).toBeNull()
    })

    it('允许 git@ (SCP-like)', () => {
      expect(validateGitUrl('git@github.com:user/repo.git')).toBeNull()
    })

    it('允许 ssh://', () => {
      expect(validateGitUrl('ssh://git@github.com/user/repo.git')).toBeNull()
    })

    it('允许 git://', () => {
      expect(validateGitUrl('git://github.com/user/repo.git')).toBeNull()
    })

    it('允许 file://', () => {
      expect(validateGitUrl('file:///path/to/repo.git')).toBeNull()
    })

    it('允许本地绝对路径', () => {
      expect(validateGitUrl('/home/user/repo.git')).toBeNull()
    })

    it('允许本地绝对路径（简单）', () => {
      expect(validateGitUrl('/tmp/test-repo')).toBeNull()
    })
  })

  // 🚨 应该拒绝的危险 URL
  describe('拒绝的 URL 格式', () => {
    it('拒绝 ext:: transport（RCE 载体）', () => {
      const result = validateGitUrl('ext::sh -c "whoami"')
      expect(result).not.toBeNull()
      expect(result).toContain('不支持的 git_url 格式')
    })

    it('拒绝 ext:: (无参数)', () => {
      const result = validateGitUrl('ext::')
      expect(result).not.toBeNull()
    })

    it('拒绝以 - 开头的值（选项注入）', () => {
      const result = validateGitUrl('--upload-pack=malicious')
      expect(result).not.toBeNull()
      expect(result).toContain('不能以 "-" 开头')
    })

    it('拒绝 - 开头的短选项', () => {
      const result = validateGitUrl('-o')
      expect(result).not.toBeNull()
    })

    it('拒绝 ftp://（安全性差）', () => {
      const result = validateGitUrl('ftp://example.com/repo.git')
      expect(result).not.toBeNull()
    })

    it('拒绝 ftps://', () => {
      const result = validateGitUrl('ftps://example.com/repo.git')
      expect(result).not.toBeNull()
    })

    it('拒绝相对路径', () => {
      const result = validateGitUrl('relative/path/repo.git')
      expect(result).not.toBeNull()
    })

    it('拒绝空字符串', () => {
      const result = validateGitUrl('')
      expect(result).not.toBeNull()
    })

    it('拒绝 javascript: 协议', () => {
      const result = validateGitUrl('javascript:alert(1)')
      expect(result).not.toBeNull()
    })
  })
})
