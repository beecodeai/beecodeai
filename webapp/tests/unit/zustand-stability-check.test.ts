/**
 * Zustand Selector 稳定性检测测试
 *
 * 在测试时自动运行 check-zustand-selectors.mjs，检测所有 selector 中的危险模式。
 * 如果发现危险模式，测试会失败并输出具体问题。
 */

import { execSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

describe('Zustand Selector Stability Check', () => {
  it('should not have unstable selector patterns', () => {
    try {
      const output = execSync('node scripts/check-zustand-selectors.mjs', {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      // 如果检测通过，输出成功信息
      console.log(output)
      expect(true).toBe(true)
    } catch (error: unknown) {
      // 如果检测失败，输出错误信息
      const err = error as { stdout?: string; stderr?: string; status?: number }
      const output = err.stdout || err.stderr || ''
      console.error('Zustand Selector Stability Check Failed:')
      console.error(output)
      // 让测试失败，并显示具体问题
      expect(output).toContain('No unstable selector patterns found')
    }
  })
})
