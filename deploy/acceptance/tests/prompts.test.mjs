import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPrompts } from '../verifier/prompts.mjs'

test('builds simple Runtime-neutral prompts for each product scenario', () => {
  const prompts = buildPrompts({ agentId: 12, first: 1234, second: 5678 })

  assert.equal(prompts.kickoff, '[@12](mention://agent/12) Reply with 1234 only.')
  assert.equal(prompts.followUpFirst, '[@12](mention://agent/12) Reply with 1234 only.')
  assert.equal(
    prompts.followUpSecond,
    '[@12](mention://agent/12) Create a file ./test-5678.txt containing 5678. Reply with a Workfile reference to the file.',
  )
  assert.equal(
    prompts.interrupt,
    '[@12](mention://agent/12) Remember the number 1234. Run the command `sleep 8`, then reply with 1234.',
  )
  assert.equal(
    prompts.interruptContinue,
    '[@12](mention://agent/12) What number did I ask you to remember? Reply with it only.',
  )
  assert.equal(
    prompts.interruptToolRecovery,
    '[@12](mention://agent/12) Run the command `sleep 2 && echo recovery-5678` and reply with its output only.',
  )
  assert.equal(
    prompts.closeBefore,
    '[@12](mention://agent/12) Remember the number 1234, and reply with 1234 only.',
  )
  assert.equal(prompts.closeAfter, prompts.interruptContinue)
  assert.equal(prompts.workerRemember, prompts.closeBefore)
  assert.equal(
    prompts.workerActive,
    '[@12](mention://agent/12) Run the command `sleep 8`.',
  )
  assert.equal(prompts.workerAfter, prompts.interruptContinue)
  assert.equal(prompts.daemonRemember, prompts.closeBefore)
  assert.equal(prompts.daemonActive, prompts.workerActive)
  assert.equal(prompts.daemonAfter, prompts.interruptContinue)

  for (const prompt of Object.values(prompts)) {
    assert.match(prompt, /^\[@12\]\(mention:\/\/agent\/12\) /)
    assert.doesNotMatch(prompt, /claude|codex|qwen|bash|shell|tool name|sdk/iu)
    assert.doesNotMatch(prompt, /crash|worker|daemon|probe/iu)
  }
})
