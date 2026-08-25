import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPrompts } from '../verifier/prompts.mjs'

test('builds Runtime-neutral prompts with only four-digit variable facts', () => {
  const prompts = buildPrompts({ agentId: 12, first: 1234, second: 5678 })

  assert.equal(prompts.kickoff.includes('KICKOFF 1234'), true)
  assert.equal(prompts.followUpFirst.includes('CONTEXT 1234'), true)
  assert.equal(prompts.followUpSecond.includes('FILE 5678'), true)
  assert.equal(prompts.interrupt.includes('STARTED 1234'), true)
  assert.equal(prompts.interruptContinue.includes('CONTINUED 5678'), true)
  assert.equal(prompts.closeBefore.includes('BEFORE_CLOSE 1234'), true)
  assert.equal(prompts.closeAfter.includes('AFTER_CLOSE 5678'), true)
  assert.equal(prompts.workerBefore.includes('BEFORE_WORKER_CRASH 1234'), true)
  assert.equal(prompts.workerAfter.includes('AFTER_WORKER_CRASH 5678'), true)
  assert.equal(prompts.daemonBefore.includes('BEFORE_DAEMON_CRASH 1234'), true)
  assert.equal(prompts.daemonAfter.includes('AFTER_DAEMON_CRASH 5678'), true)
  assert.match(prompts.followUpSecond, /no trailing newline/i)
  assert.match(prompts.interruptContinue, /Do not publish COMPLETED 1234/)

  for (const prompt of Object.values(prompts)) {
    assert.match(prompt, /^\[@12\]\(mention:\/\/agent\/12\) /)
    assert.doesNotMatch(prompt, /claude|codex|qwen|bash|shell|tool name|sdk/iu)
    assert.doesNotMatch(prompt, /\bremember\b/iu)
  }
})
