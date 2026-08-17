import { execFileSync, spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  encodeSessionContext,
  getSessionContext,
  initializeSessionContext,
  parseSessionContext,
  SESSION_CONTEXT_ENV,
  type SessionContext,
} from '../../src/session-context'

const daemonRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const cli = join(daemonRoot, 'bin', 'beecodeai')

const context: SessionContext = {
  serverUrl: 'https://server.example.test/api/',
  daemonUrl: 'http://127.0.0.1:9689/control/',
  sessionId: 627611,
  agentId: 529838,
  taskId: 1019,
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

  it('clears a previous context before rejecting an invalid replacement', () => {
    initializeSessionContext({ [SESSION_CONTEXT_ENV]: encodeSessionContext(context) })
    expect(() => initializeSessionContext({ [SESSION_CONTEXT_ENV]: 'invalid+context' })).toThrow(
      /base64url/,
    )
    expect(getSessionContext()).toBeNull()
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
  it('initializes identity from the canonical environment variable and ignores legacy identity env', () => {
    const result = execFileSync(cli, ['config', 'get', '--json'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BEECODEAI_ENV: 'dev',
        BEECODEAI_SESSION_CONTEXT: encodeSessionContext(context),
        BEECODEAI_AGENT_ID: 'legacy-env-agent',
        BEECODEAI_TASK_ID: 'legacy-env-task',
      },
    })
    expect(JSON.parse(result)).toMatchObject({ agentId: 529838 })
  })

  it('rejects write commands without context even when legacy identity env is set', () => {
    const result = spawnSync(cli, ['task', 'create', '--repo-id', '323794', '--title', 'title'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BEECODEAI_ENV: 'dev',
        BEECODEAI_AGENT_ID: 'legacy-env-agent',
        BEECODEAI_TASK_ID: 'legacy-env-task',
        BEECODEAI_PORT: '1',
      },
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('无法确定 Agent 身份：缺少 session context')
    expect(result.stderr).not.toContain('fetch failed')
  })

  it('rejects session list without environment or explicit task id before calling the daemon', () => {
    const result = spawnSync(cli, ['session', 'list'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BEECODEAI_ENV: 'dev',
        BEECODEAI_AGENT_ID: 'legacy-env-agent',
        BEECODEAI_TASK_ID: 'legacy-env-task',
        BEECODEAI_PORT: '1',
      },
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('session list 必须提供 --task-id 或 session context')
    expect(result.stderr).not.toContain('fetch failed')
  })

  it('rejects malformed canonical context without falling back to legacy env', () => {
    const result = spawnSync(cli, ['config', 'get'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        BEECODEAI_ENV: 'dev',
        BEECODEAI_SESSION_CONTEXT: 'invalid+context',
        BEECODEAI_AGENT_ID: 'legacy-env-agent',
        BEECODEAI_TASK_ID: 'legacy-env-task',
      },
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('BEECODEAI_SESSION_CONTEXT 必须是有效的 base64url')
  })

  it('rejects the removed hidden CLI option', () => {
    const result = spawnSync(
      cli,
      ['--session-context', encodeSessionContext(context), 'config', 'get'],
      { encoding: 'utf8', env: { ...process.env, BEECODEAI_ENV: 'dev' } },
    )
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("unknown option '--session-context'")
  })

  it('does not expose the removed option in help', () => {
    const help = execFileSync(cli, ['--help'], { encoding: 'utf8', env: process.env })
    expect(help).not.toContain('--session-context')
  })
})
