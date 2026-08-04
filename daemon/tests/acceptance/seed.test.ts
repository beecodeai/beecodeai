import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../src/runtime/managed-runtime-manifest'
import { ACCEPTANCE_AGENT_DEFINITIONS, UI_TASK_FIXTURE } from './seed'

describe('webapp acceptance fixture', () => {
  it('is a non-LLM task attached to the UI-visible git repo', () => {
    expect(UI_TASK_FIXTURE).toEqual({
      id: 'acc-ui-task',
      num: 1,
      repoId: 'acc-ui-repo',
      title: 'Acceptance UI task',
      description: 'Non-LLM fixture for webapp acceptance tests',
      stage: 'discussing',
    })
  })
})

describe('managed Runtime acceptance coverage', () => {
  it('has one seed agent for every manifest runtime', () => {
    expect(Object.keys(ACCEPTANCE_AGENT_DEFINITIONS)).toEqual(MANAGED_RUNTIME_TYPES)
  })

  it('derives the acceptance runner runtime list from the manifest', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./run-acceptance.mjs', import.meta.url)),
      'utf8',
    )

    expect(source).toContain('MANAGED_RUNTIME_TYPES.map')
    expect(source).not.toMatch(/const RUNTIME_AGENTS = \[\s*\{/)
  })
})
