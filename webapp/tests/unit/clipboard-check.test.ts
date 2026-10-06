/**
 * 剪贴板门禁自测
 *
 * 运行 check-clipboard.mjs，确认 webapp/src 没有直连浏览器剪贴板；有直连时测试失败。
 */

import { execSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

describe('Clipboard wrapper check', () => {
  it('has no direct browser clipboard usage in src', () => {
    try {
      const output = execSync('node scripts/check-clipboard.mjs', {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      console.log(output)
      expect(output).toContain('check-clipboard: 0 violations')
    } catch (error: unknown) {
      const err = error as { stdout?: string; stderr?: string }
      console.error('Clipboard wrapper check failed:')
      console.error(err.stdout || err.stderr || '')
      expect(false).toBe(true)
    }
  })
})
