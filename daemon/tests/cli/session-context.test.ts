import { describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import {
  encodeSessionContext,
  parseSessionContext,
  type SessionContext,
} from '../../src/session-context'

const context: SessionContext = {
  serverUrl: 'https://server.example.test/api/',
  daemonUrl: 'http://127.0.0.1:9689/control/',
  sessionId: 627611,
  agentId: 529838,
  taskId: 1019,
  computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
}

describe('session context codec', () => {
  it('round-trips the complete context through base64url', () => {
    const encoded = encodeSessionContext(context)
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(parseSessionContext(encoded)).toEqual({
      ...context,
      serverUrl: context.serverUrl.slice(0, -1),
      daemonUrl: context.daemonUrl.slice(0, -1),
    })
  })

  it('allows username and password while retaining URL routing constraints', () => {
    const encoded = Buffer.from(
      JSON.stringify({
        ...context,
        serverUrl: 'https://user:pass@server.test/control',
        daemonUrl: 'http://daemon:secret@127.0.0.1:9689/control',
      }),
    ).toString('base64url')
    expect(parseSessionContext(encoded)).toMatchObject({
      serverUrl: 'https://user:pass@server.test/control',
      daemonUrl: 'http://daemon:secret@127.0.0.1:9689/control',
    })
  })

  it.each([
    ['', /base64url/],
    ['not+base64url', /base64url/],
    [Buffer.from('not json').toString('base64url'), /有效的 JSON/],
    [
      Buffer.from(
        JSON.stringify({
          serverUrl: context.serverUrl,
          daemonUrl: context.daemonUrl,
          sessionId: context.sessionId,
          agentId: 529838,
        }),
      ).toString('base64url'),
      /taskId/,
    ],
    [
      Buffer.from(JSON.stringify({ ...context, unexpected: true })).toString('base64url'),
      /未知字段/,
    ],
    [
      Buffer.from(JSON.stringify({ ...context, serverUrl: 'https://server.test?a=b' })).toString(
        'base64url',
      ),
      /serverUrl.*query\/hash/,
    ],
    [
      Buffer.from(JSON.stringify({ ...context, daemonUrl: 'file:///tmp/socket' })).toString(
        'base64url',
      ),
      /HTTP\(S\)/,
    ],
    [
      Buffer.from(JSON.stringify({ ...context, daemonUrl: 'http://127.0.0.1:9689?a=b' })).toString(
        'base64url',
      ),
      /无 query\/hash/,
    ],
  ])('rejects malformed context %#', (encoded, message) => {
    expect(() => parseSessionContext(encoded)).toThrow(message)
  })
})

describe('CLI session context environment', () => {
  it('rejects write commands without context even when legacy identity env is set', async () => {
    const result = await runCli({
      argv: ['task', 'create', '--repo-id', '323794', '--title', 'title', '--source-event', '42'],
      env: {
        BEECODEAI_AGENT_ID: 'legacy-env-agent',
        BEECODEAI_TASK_ID: 'legacy-env-task',
        BEECODEAI_PORT: '1',
      },
      fetch: async () => {
        throw new Error('must not fetch without context')
      },
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('无法确定 Agent 身份：缺少 session context')
    expect(result.requests).toEqual([])
  })

  it('rejects session list without environment or explicit task id before calling the daemon', async () => {
    const result = await runCli({
      argv: ['session', 'list'],
      env: {
        BEECODEAI_AGENT_ID: 'legacy-env-agent',
        BEECODEAI_TASK_ID: 'legacy-env-task',
        BEECODEAI_PORT: '1',
      },
      fetch: async () => {
        throw new Error('must not fetch without context')
      },
    })
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('session list 必须提供 --task-id 或 session context')
    expect(result.requests).toEqual([])
  })

  it('rejects malformed canonical context without falling back to legacy env', async () => {
    const result = await runCli({
      argv: ['task', 'create', '--repo-id', '323794', '--title', 'title', '--source-event', '42'],
      env: {
        BEECODEAI_SESSION_CONTEXT: 'invalid+context',
        BEECODEAI_AGENT_ID: 'legacy-env-agent',
        BEECODEAI_TASK_ID: 'legacy-env-task',
      },
      fetch: async () => {
        throw new Error('must not fetch with malformed context')
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('BEECODEAI_SESSION_CONTEXT 必须是有效的 base64url')
    expect(result.requests).toEqual([])
  })

  it('rejects the removed hidden CLI option', async () => {
    const result = await runCli({
      argv: ['--session-context', encodeSessionContext(context), 'daemon', 'status'],
      env: {},
      fetch: async () => {
        throw new Error('must not fetch for unknown option')
      },
    })
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain("unknown option '--session-context'")
  })

  it('does not expose the removed option in help', async () => {
    const result = await runCli({
      argv: ['--help'],
      env: { BEECODEAI_SESSION_CONTEXT: 'invalid+context' },
      fetch: async () => {
        throw new Error('help must not fetch')
      },
    })
    expect(result.exitCode).toBe(0)
    expect(result.stdout).not.toContain('--session-context')
    expect(result.requests).toEqual([])
  })
})
