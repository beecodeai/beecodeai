import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CodeBuddyRuntimeSession } from '../../../src/runtime/codebuddy/CodeBuddyRuntimeSession'
import { SessionStreamBufferManager } from '../../../src/session/buffer'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../../src/session/message-store/sqlite-store'
import { createBufferSink } from '../../../src/session/sink-factory'
import type { SessionEntry } from '../../../src/session/types'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

const FAKE_CLI = [
  "import readline from 'node:readline'",
  '',
  "if (process.argv.includes('--version')) {",
  "  process.stdout.write('2.185.0\\n')",
  '  process.exit(0)',
  '}',
  '',
  'const input = readline.createInterface({ input: process.stdin })',
  'let emitted = false',
  "input.on('line', (line) => {",
  '  const message = JSON.parse(line)',
  "  if (message.type === 'control_request') {",
  '    process.stdout.write(',
  '      JSON.stringify({',
  "        type: 'control_response',",
  "        response: { subtype: 'success', request_id: message.request_id, response: {} },",
  "      }) + '\\n',",
  '    )',
  '    return',
  '  }',
  "  if (message.type !== 'user' || emitted) return",
  '  emitted = true',
  "  process.stdout.write(JSON.stringify({ type: 'keepalive', ts: 1 }) + '\\n')",
  '  process.stdout.write(',
  '    JSON.stringify({',
  "      type: 'result',",
  "      subtype: 'success',",
  "      result: 'ok',",
  '      is_error: false,',
  "      _meta: { 'codebuddy.ai/contextUsed': 1234 },",
  '      modelUsage: { model: { contextWindow: 200_000 } },',
  "    }) + '\\n',",
  '  )',
  '})',
].join('\n')

describe('CodeBuddy SDK message guard patch', () => {
  it('passes an unknown top-level message through the real SDK transport into raw storage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'codebuddy-guard-'))
    tempDirs.push(dir)
    const cliPath = join(dir, 'fake-codebuddy.mjs')
    const dbPath = join(dir, 'messages.sqlite')
    await writeFile(cliPath, FAKE_CLI)

    const writer = new SessionMessageWriter('guard-test', dbPath)
    const reader = new SessionMessageReader('guard-test', dbPath)
    const entry = {
      sessionId: 1,
      agentId: 0,
      taskId: 0,
      runtimeType: 'codebuddy',
      session: null as never,
      turnQueue: null as never,
      buffer: new SessionStreamBufferManager().create(1),
      status: 'idle',
      turnActive: false,
      subagentActive: false,
      jobActive: false,
      lastActiveAt: Date.now(),
      lastRuntimeOutputAt: 0,
      runtimeOutputCount: 0,
      messageWriter: writer,
      messageReader: reader,
    } as SessionEntry
    const sink = createBufferSink(entry, {
      entries: new Map(),
      buffers: { remove: () => {} },
      clearIdleTimer: () => {},
    })

    const session = new CodeBuddyRuntimeSession({
      sessionId: 1,
      baseOptions: {
        cwd: dir,
        permissionMode: 'bypassPermissions',
        pathToCodebuddyCode: cliPath,
        executable: process.execPath,
        env: { ...process.env, HOME: dir, CODEBUDDY_CONFIG_DIR: join(dir, '.codebuddy') },
      } as never,
      codebuddySessionId: 'guard-test-1',
      initialMode: 'new',
    })
    await session.connect()
    const outputs: Array<{ raw: unknown; normalized: unknown[] }> = []
    const consumer = (async () => {
      try {
        for await (const output of session.messages()) {
          outputs.push(output)
          sink.onRuntimeOutput(output as never)
        }
      } catch {
        // The fake CLI exits after one result; error paths are asserted elsewhere.
      }
    })()

    await session.prompt({ inputId: crypto.randomUUID(), text: 'hi' })
    await vi.waitFor(
      () => {
        expect(
          outputs.some((output) => (output.raw as { type?: string })?.type === 'keepalive'),
        ).toBe(true)
      },
      { timeout: 8_000, interval: 50 },
    )
    await session.close()
    await consumer

    const unknown = outputs.find(
      (output) => (output.raw as { type?: string })?.type === 'keepalive',
    )
    expect(unknown?.raw).toEqual({ type: 'keepalive', ts: 1 })
    expect(unknown?.normalized).toEqual([])

    const rawRows = reader.listAfter(0, reader.maxSeq()).filter((row) => row.kind === 'raw')
    const stored = rawRows.find(
      (row) => (row.content as { type?: string } | undefined)?.type === 'keepalive',
    )
    expect(stored?.content).toEqual({ type: 'keepalive', ts: 1 })
    await expect(session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: {
        totalTokens: 1234,
        maxTokens: 200_000,
        source: 'codebuddy.result.contextUsed',
      },
    })
    writer.close()
    reader.close()
  }, 15_000)
})
