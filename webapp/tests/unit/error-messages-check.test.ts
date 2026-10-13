/**
 * 错误文案门禁自测
 *
 * 运行 check-error-messages.mjs，确认 UI 错误展示没有裸 .message 直出；有命中时测试失败。
 *
 * 与 clipboard-check.test.ts / zustand-stability-check.test.ts 同形。
 */

import { execSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

describe('Error messages check', () => {
  it('has no raw error message usage in src', () => {
    try {
      const output = execSync('node scripts/check-error-messages.mjs', {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      console.log(output)
      expect(output).toContain('check-error-messages: 0 violations')
    } catch (error: unknown) {
      const err = error as { stdout?: string; stderr?: string }
      console.error('Error messages check failed:')
      console.error(err.stdout || err.stderr || '')
      expect(false).toBe(true)
    }
  })
})
