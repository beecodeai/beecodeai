import { describe, expect, it } from 'vitest'
import { fromApi, getAgentStatus, isExternalAgent } from '@/services/agent-store.js'

describe('external Agent mapping', () => {
  it('maps delivery fields and identifies only the explicit external mode', () => {
    const agent = fromApi({
      id: 'notify',
      computerId: 'computer-a',
      displayName: 'Notify',
      providerId: '',
      builtinModel: '',
      description: 'Notify another system',
      runtimeType: 'external',
      message_delivery_script: 'await fetch("https://example.com")',
      order: null,
      deletedAt: null,
      createdAt: 1,
      updatedAt: 2,
    })

    expect(agent.computerId).toBe('computer-a')
    expect(agent.message_delivery_script).toContain('fetch')
    expect(isExternalAgent(agent)).toBe(true)
    expect(getAgentStatus(agent, null)).toBe('外部 Agent')
    expect(isExternalAgent({ runtimeType: 'claude' })).toBe(false)
  })
})

it('keeps direct runtimeType discrimination inside isExternalAgent', async () => {
  const { readdir, readFile } = await import('node:fs/promises')
  const { join, relative } = await import('node:path')
  const srcRoot = join(process.cwd(), 'src')
  const files = await readdir(srcRoot, { recursive: true })
  const violations: string[] = []
  for (const file of files) {
    if (!file.endsWith('.ts') && !file.endsWith('.tsx')) continue
    if (file === 'services/agent-store.ts') continue
    const content = await readFile(join(srcRoot, file), 'utf8')
    if (/runtimeType\s*===\s*['"]external['"]/.test(content)) {
      violations.push(relative(srcRoot, join(srcRoot, file)))
    }
  }
  expect(violations).toEqual([])
})
