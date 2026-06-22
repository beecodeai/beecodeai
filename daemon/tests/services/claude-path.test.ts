/**
 * 单元测试 — findClaudeCodePath
 */

import { describe, expect, it } from 'vitest'
import { findClaudeCodePath } from '../../src/services/claude-path'

describe('findClaudeCodePath', () => {
  it('should return a path or undefined when claude is not installed', () => {
    const result = findClaudeCodePath()
    // claude 可能未安装，返回 undefined 让 SDK 使用捆绑版本
    if (result) {
      expect(typeof result).toBe('string')
    } else {
      expect(result).toBeUndefined()
    }
  })

  it('should return a valid path format when found', () => {
    const result = findClaudeCodePath()
    if (result) {
      expect(result).toContain('claude')
      expect(result.startsWith('/')).toBe(true)
    }
  })
})
