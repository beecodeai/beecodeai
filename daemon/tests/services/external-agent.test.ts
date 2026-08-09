import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../src/runtime/managed-runtime-manifest'
import {
  AGENT_RUNTIME_TYPES,
  isExternalAgent,
  validateExternalAgentConfig,
} from '../../src/services/external-agent'

describe('external Agent domain boundary', () => {
  it('is allowed for Agent configuration but is not a managed Runtime', () => {
    expect(AGENT_RUNTIME_TYPES).toContain('external')
    expect(MANAGED_RUNTIME_TYPES).not.toContain('external')
  })

  it('centralizes runtime_type discrimination', () => {
    expect(isExternalAgent({ runtime_type: 'external' })).toBe(true)
    expect(isExternalAgent({ runtime_type: 'claude' })).toBe(false)
    expect(isExternalAgent(undefined)).toBe(false)
  })

  it('requires a script only for external Agents', () => {
    expect(validateExternalAgentConfig({ runtime_type: 'external' })).toMatchObject({
      path: 'message_delivery_script',
    })
    expect(
      validateExternalAgentConfig({ runtime_type: 'claude', message_delivery_script: 'script' }),
    ).toMatchObject({ path: 'message_delivery_script' })
    expect(
      validateExternalAgentConfig({
        runtime_type: 'external',
        message_delivery_script: 'await fetch("https://example.com")',
      }),
    ).toBeNull()
  })
})

it('keeps direct runtime_type discrimination inside the external Agent helper', async () => {
  const { readdir, readFile } = await import('node:fs/promises')
  const { join, relative } = await import('node:path')
  const srcRoot = join(process.cwd(), 'src')
  const files = await readdir(srcRoot, { recursive: true })
  const violations: string[] = []
  for (const file of files) {
    if (!file.endsWith('.ts') || file === 'services/external-agent.ts') continue
    const content = await readFile(join(srcRoot, file), 'utf8')
    if (/runtime_type\s*===\s*['"]external['"]/.test(content)) {
      violations.push(relative(srcRoot, join(srcRoot, file)))
    }
  }
  expect(violations).toEqual([])
})
