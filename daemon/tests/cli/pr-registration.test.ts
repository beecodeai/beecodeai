import { describe, expect, it } from 'vitest'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('pr command help', () => {
  it('is exposed through the unified invocation entry', async () => {
    const { result, requests } = await runWithJsonResponse(['pr', 'merge', '--help'], {})

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('合并 PR/MR')
    expect(result.stdout).toContain('特权任务的当前在岗 executor 可跨任务合并')
    expect(requests).toEqual([])
  })
})
