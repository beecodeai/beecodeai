#!/usr/bin/env node

/**
 * Real Qwen SDK interrupt verifier.
 *
 * Required environment variables use the Qwen/Anthropic provider names:
 * ANTHROPIC_AUTH_TOKEN, ANTHROPIC_BASE_URL, ANTHROPIC_MODEL.
 * The script reports message shapes only and never prints provider values.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { query } from '@qwen-code/sdk'

const required = (name) => {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

const providerEnv = {
  ANTHROPIC_AUTH_TOKEN: required('ANTHROPIC_AUTH_TOKEN'),
  ANTHROPIC_API_KEY: required('ANTHROPIC_AUTH_TOKEN'),
  ANTHROPIC_BASE_URL: required('ANTHROPIC_BASE_URL'),
  ANTHROPIC_MODEL: required('ANTHROPIC_MODEL'),
}
const model = providerEnv.ANTHROPIC_MODEL.replace(/\[[\d.]+[km]\]$/i, '')

const executable = process.env.QWEN_EXECUTABLE?.trim() || 'qwen'
const tempRoot = join(process.cwd(), 'tmp')
await mkdir(tempRoot, { recursive: true })
const workdir = await mkdtemp(join(tempRoot, 'qwencode-sdk-interrupt-'))
const sessionId = randomUUID()

class Inbox {
  #pending = []
  #waiters = []
  #closed = false

  push(text) {
    if (this.#closed) throw new Error('inbox is closed')
    const message = {
      type: 'user',
      session_id: sessionId,
      message: { role: 'user', content: text },
      parent_tool_use_id: null,
    }
    const waiter = this.#waiters.shift()
    if (waiter) waiter({ value: message, done: false })
    else this.#pending.push(message)
  }

  close() {
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) waiter({ value: undefined, done: true })
  }

  [Symbol.asyncIterator]() {
    return {
      next: () => {
        const message = this.#pending.shift()
        if (message) return Promise.resolve({ value: message, done: false })
        if (this.#closed) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => this.#waiters.push(resolve))
      },
    }
  }
}

function summarize(message) {
  const summary = { type: message.type }
  if (typeof message.subtype === 'string') summary.subtype = message.subtype
  if (typeof message.is_error === 'boolean') summary.isError = message.is_error
  if (message.type === 'assistant' && Array.isArray(message.message?.content)) {
    summary.contentTypes = message.message.content.map((block) => block.type)
    summary.toolNames = message.message.content
      .filter((block) => block.type === 'tool_use')
      .map((block) => block.name)
    summary.text = message.message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .slice(0, 240)
  }
  if (message.type === 'result' && typeof message.error?.message === 'string') {
    summary.error = message.error.message
  }
  return summary
}

function hasShellTool(message) {
  return (
    message.type === 'assistant' &&
    Array.isArray(message.message?.content) &&
    message.message.content.some(
      (block) => block.type === 'tool_use' && /bash|shell/i.test(String(block.name)),
    )
  )
}

const inbox = new Inbox()
const q = query({
  prompt: inbox,
  options: {
    cwd: workdir,
    pathToQwenExecutable: executable,
    model,
    authType: 'anthropic',
    env: { ...process.env, ...providerEnv },
    permissionMode: 'yolo',
    coreTools: ['run_shell_command'],
    includePartialMessages: false,
  },
})

let interruptRequested = false
let secondPromptSent = false
const deadline = setTimeout(() => {
  console.error(JSON.stringify({ phase: 'deadline', interruptRequested, secondPromptSent }))
  void q.close()
}, 60_000)

try {
  await q.initialized
  inbox.push(
    "Use the run_shell_command tool now. Execute exactly `/bin/bash -lc 'sleep 30'`. Do not explain, do not reply with text, and do not finish before calling the tool.",
  )

  for await (const message of q) {
    console.log(JSON.stringify(summarize(message)))
    if (!interruptRequested && hasShellTool(message)) {
      interruptRequested = true
      await q.interrupt()
      console.log(JSON.stringify({ phase: 'interrupt-acknowledged' }))
      continue
    }
    if (interruptRequested && message.type === 'result' && !secondPromptSent) {
      secondPromptSent = true
      inbox.push('Reply with exactly RECOVERED and do not use tools.')
      console.log(JSON.stringify({ phase: 'recovery-prompt-sent' }))
      continue
    }
    if (secondPromptSent && message.type === 'result') break
  }
} finally {
  clearTimeout(deadline)
  inbox.close()
  await new Promise((resolve) => setTimeout(resolve, 25))
  await q.close().catch((error) => {
    console.error(JSON.stringify({ phase: 'close-error', error: String(error) }))
  })
  await rm(workdir, { recursive: true, force: true })
}
