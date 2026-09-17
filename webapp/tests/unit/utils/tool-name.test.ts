import { describe, expect, it } from 'vitest'
import { canonicalToolName } from '@/utils/tool-name'

describe('canonicalToolName', () => {
  it('maps DSH native tool names to canonical names', () => {
    expect(canonicalToolName('bash')).toBe('Bash')
    expect(canonicalToolName('read')).toBe('Read')
    expect(canonicalToolName('write')).toBe('Write')
    expect(canonicalToolName('edit')).toBe('Edit')
    expect(canonicalToolName('grep')).toBe('Grep')
    expect(canonicalToolName('glob')).toBe('Glob')
    expect(canonicalToolName('web_fetch')).toBe('WebFetch')
    expect(canonicalToolName('web_search')).toBe('WebSearch')
  })

  it('passes through canonical, run_code, and unknown names', () => {
    // 幂等：canonical 名再归一不变
    expect(canonicalToolName('Bash')).toBe('Bash')
    expect(canonicalToolName('run_code')).toBe('run_code')
    expect(canonicalToolName('job_output')).toBe('job_output')
    expect(canonicalToolName('mcp__x__y')).toBe('mcp__x__y')
  })
})
