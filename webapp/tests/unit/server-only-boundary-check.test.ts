/**
 * Server-only 边界门禁自测
 *
 * 运行 check-server-only.mjs，确认 Webapp 没有绕过 SDK transport 直连；有命中时测试失败。
 *
 * 与 clipboard-check.test.ts / zustand-stability-check.test.ts 同形。
 */

import { execSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'

describe('Server-only boundary check', () => {
  it('has no direct transport outside SDK', () => {
    try {
      const output = execSync('node scripts/check-server-only.mjs', {
        cwd: process.cwd(),
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      console.log(output)
      expect(output).toContain('Server-only boundary passed')
    } catch (error: unknown) {
      const err = error as { stdout?: string; stderr?: string }
      console.error('Server-only boundary check failed:')
      console.error(err.stdout || err.stderr || '')
      expect(false).toBe(true)
    }
  })
})
