import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import * as schema from '../../src/db/schema'
import { createRouter } from '../../src/router-setup'
import { SessionRegistry } from '../../src/session/registry'
import { createSessionComposition } from '../../src/session-manager/session-composition'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const exec = promisify(execFile)
const dirs: string[] = []
const transports: DaemonTransport[] = []
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function context(root: string, repoType: 'git' | 'local_path' = 'git') {
  return {
    session: { id: 's1', task_id: 't1', agent_id: 'a1', computer_id: 'c1' },
    agent: {
      id: 'a1',
      computer_id: 'c1',
      display_name: 'Agent',
      description: '',
      provider_id: 'p1',
      runtime_type: 'claude',
      builtin_model: '',
      message_delivery_script: null,
      order: null,
      created_at: 1,
      updated_at: 2,
    },
    task: {
      id: 't1',
      num: 1,
      repo_id: 'r1',
      title: 'Task',
      description: '',
      status: 'open',
      agent_ids: ['a1'],
      paused_agent_ids: [],
      executor_agent_id: 'a1',
      reviewer_agent_id: null,
      last_event_id: 0,
      related_ids: [],
      created_at: 1,
      updated_at: 2,
      closed_at: null,
      is_recurring: false,
      recurrence_rule: null,
      dtstart: null,
      last_triggered_at: null,
      recurring_agent_ids: [],
      next_run_at: null,
      workflow_stage: 'developing',
      privileged_mode: false,
      credential_ids: [],
      referenced_repo_ids: [],
      auto_follow_up_enabled: false,
      auto_follow_up_last_activity_at: null,
    },
    repo: {
      id: 'r1',
      repo_type: repoType,
      computer_id: repoType === 'local_path' ? 'c1' : null,
      git_url: repoType === 'git' ? 'https://example/repo.git' : null,
      branch: repoType === 'git' ? 'main' : null,
      local_path: repoType === 'local_path' ? join(root, 'external') : null,
      description: null,
      subdirectory: 'src',
      allow_init_script: false,
      init_sh: null,
      workdir_cache_json: null,
      credential_ids: [],
      created_at: 1,
      updated_at: 2,
    },
    memories: [],
  }
}

async function start(root: string, response: object | Promise<never>, deadlineMs = 5_000) {
  vi.stubEnv('BEECODEAI_DIR', root)
  const nativeFetch = globalThis.fetch
  const requests: unknown[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input))
      if (url.hostname !== 'server.example') return nativeFetch(input, init)
      requests.push(JSON.parse(String(init?.body)))
      return Response.json(await response)
    }),
  )
  const sqlite = new Database(':memory:')
  sqlite.exec(
    'CREATE TABLE session_checkpoints (session_id TEXT PRIMARY KEY, runtime_session_id TEXT, last_consumed_event_id INTEGER NOT NULL DEFAULT 0)',
  )
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const { manager } = createSessionComposition({
    db: drizzle(sqlite, { schema }),
    registry,
    getComputerConfig: () => ({
      computer_id: 'c1',
      server_url: 'https://server.example',
      listen_port: 0,
    }),
    materialize: vi.fn(),
    rollback: vi.fn(),
    credentialRoot: join(root, 'materializations'),
    createWorker: vi.fn(),
    prepareWorkdir: vi.fn(),
    operationDeadlineMs: deadlineMs,
  })
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    sessionManager: manager,
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return { manager, requests, port: (await transport.start()).port }
}

async function post(port: number) {
  const response = await fetch(`http://127.0.0.1:${port}/api/daemon/session/git-status`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's1' }),
  })
  return { status: response.status, body: await response.json() }
}

describe('production daemon Session git-status', () => {
  it('reads a real managed Git subdirectory and sends the full active relationship', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-git-production-'))
    dirs.push(root)
    const repo = join(root, 'tasks/t1/workdirs/a1')
    await mkdir(join(repo, 'src'), { recursive: true })
    await exec('git', ['init', '-b', 'main'], { cwd: repo })
    await writeFile(join(repo, 'src', 'changed.txt'), 'changed')
    const { manager, port, requests } = await start(root, context(root))
    await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
    await manager.waitForBackground('s1')
    requests.splice(0)

    await expect(post(port)).resolves.toMatchObject({
      status: 200,
      body: { status: 'git', isClean: false, changes: [{ path: 'src/' }] },
    })
    expect(requests).toEqual([{ session_id: 's1', task_id: 't1', agent_id: 'a1' }])
  })

  it('rejects local_path without executing Git in the external directory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-git-local-'))
    dirs.push(root)
    const external = join(root, 'external')
    await mkdir(join(external, 'src'), { recursive: true })
    await exec('git', ['init'], { cwd: external })
    await writeFile(join(external, 'src', 'canary'), 'keep')
    const { port } = await start(root, context(root, 'local_path'))
    await expect(post(port)).resolves.toMatchObject({
      status: 500,
      body: { code: 'InternalError' },
    })
  })

  it('maps execution-context timeout to OutcomeUnknown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-git-context-timeout-'))
    dirs.push(root)
    const { port } = await start(root, new Promise<never>(() => undefined), 10)
    await expect(post(port)).resolves.toMatchObject({
      status: 504,
      body: { code: 'OutcomeUnknown' },
    })
  })

  it('maps a real git status timeout to OutcomeUnknown', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-git-command-timeout-'))
    dirs.push(root)
    const repo = join(root, 'tasks/t1/workdirs/a1')
    await mkdir(join(repo, 'src'), { recursive: true })
    await exec('git', ['init'], { cwd: repo })
    const hook = join(root, 'slow-fsmonitor.sh')
    await writeFile(hook, '#!/bin/sh\nsleep 10\n')
    await chmod(hook, 0o755)
    await exec('git', ['config', 'core.fsmonitor', hook], { cwd: repo })
    const { port } = await start(root, context(root), 7_000)
    await expect(post(port)).resolves.toMatchObject({
      status: 504,
      body: { code: 'OutcomeUnknown' },
    })
  }, 10_000)
})
