import { expect, it } from 'vitest'
import {
  acceptanceFollowUpToolPrompt,
  acceptanceScenarioPrompt,
} from '../../src/acceptance-runtime-prompts.js'

const forbiddenRuntimeTerms = [
  'Bash',
  'run_shell_command',
  'shell_command',
  'execute_command',
  'Claude',
  'Qwen',
  'Codex',
]

it.each(['kickoff', 'follow-up-and-tool', 'interrupt-and-continue', 'close-and-cleanup'] as const)(
  'builds a Runtime-neutral %s prompt with its evidence nonce',
  (scenario) => {
    const prompt = acceptanceScenarioPrompt(scenario, 'nonce-123')

    expect(prompt).toContain('nonce-123')
    for (const term of forbiddenRuntimeTerms) expect(prompt).not.toContain(term)
  },
)

it('requires the tool scenario to publish a Workfile reference through a task comment', () => {
  const prompt = acceptanceFollowUpToolPrompt('nonce-123')

  expect(prompt).toContain('Workfile')
  expect(prompt).toContain('任务评论')
  expect(prompt).toContain('第二条指令')
})

it('makes the interrupt probe compatible with the mandatory task-comment rule', () => {
  const prompt = acceptanceScenarioPrompt('interrupt-and-continue', 'nonce-123')

  expect(prompt).toContain('先发布任务评论')
  expect(prompt).toContain('等待 30 秒')
})
