/**
 * workdir / session-lifecycle 单元测试
 *
 * 验证：
 *  - cloneRepo / prepareWorkdir / prepareWorkdirForAgent（workdir 准备）
 *  - openSessionRuntime provider resolution（session 生命周期）
 */

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'

/** 使用真实 git（绕过 PATH 中的 git wrapper） */
const REAL_GIT = '/usr/bin/git'
function gitExec(cwd: string, ...args: string[]): void {
  execFileSync(REAL_GIT, args, { cwd, stdio: 'pipe' })
}

import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.BEECODEAI_ENV = 'dev'
  process.env.BEECODEAI_DIR = `${process.cwd()}/tmp/vitest-session-service-dir`
})
// cleanup isolated BEECODEAI_DIR
afterAll(() => {
  rmSync(process.env.BEECODEAI_DIR ?? '', { recursive: true, force: true })
})

// mock SDK 的 getSessionInfo
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>()
  return {
    ...actual,
    getSessionInfo: vi.fn(),
  }
})

// mock db/sessions for markSessionFailed 等错误路径
vi.mock('../../src/db/sessions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return {
    ...actual,
    closeSession: vi.fn(() => ({ id: 's-dummy', ended_at: Date.now() })),
    getSession: vi.fn(() => ({
      id: 's-dummy',
      task_id: 't-dummy',
      agent_id: 'a-dummy',
      workdir: '/tmp/dummy',
      runtime_type: 'claude',
      runtime_session_id: null,
      last_consumed_event_id: 0,
      created_at: 0,
      ended_at: null,
    })),
  }
})

// 在 mock 之后 import，确保拿到的是 mock 版本
import { getSessionInfo } from '@anthropic-ai/claude-agent-sdk'
import { cloneRepo, prepareWorkdir, prepareWorkdirForAgent } from '../../src/services/workdir'

describe('cloneRepo', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-clone-test-'))
  let testCounter = 0

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
    // 清理本测试创建的 cache，避免污染其他测试
    const cacheDir = path.join(
      process.env.BEECODEAI_DIR ?? '',
      '.cache',
      'repos',
      `test-repo-${testCounter}`,
    )
    rmSync(cacheDir, { recursive: true, force: true })
    testCounter++
  })

  it('git_url 为 null 时返回 null', async () => {
    const workdir = path.join(tempBase, 'test1')
    mkdirSync(workdir, { recursive: true })
    const result = await cloneRepo(workdir, {
      id: `test-repo-${testCounter}`,
      git_url: null,
      branch: 'main',
    })
    expect(result).toBeNull()
  })

  it('目录已有 .git 时返回 null', async () => {
    const workdir = path.join(tempBase, 'test2')
    mkdirSync(path.join(workdir, '.git'), { recursive: true })
    const result = await cloneRepo(workdir, {
      id: `test-repo-${testCounter}`,
      git_url: 'https://example.com/repo.git',
      branch: 'main',
    })
    expect(result).toBeNull()
  })

  it('clone 失败时返回错误信息', async () => {
    const workdir = path.join(tempBase, 'test3')
    mkdirSync(workdir, { recursive: true })
    const result = await cloneRepo(workdir, {
      id: `test-repo-${testCounter}`,
      git_url: 'https://invalid-url-that-does-not-exist.git',
      branch: 'main',
    })
    expect(result).not.toBeNull()
    expect(typeof result).toBe('string')
  })
})

describe('prepareWorkdirForAgent', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-prepare-agent-test-'))
  let testCounter = 0

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
    // 清理本测试创建的 cache，避免污染其他测试
    const cacheDir = path.join(homedir(), '.beecodeai', '.cache', `test-prepare-${testCounter}`)
    rmSync(cacheDir, { recursive: true, force: true })
    testCounter++
  })

  it('cache 更新失败(warning)但克隆成功时不在 daemon 执行 init.sh', async () => {
    // 1. 创建 file:// origin，commit 含 .beecodeai/init.sh
    const originRepo = path.join(tempBase, 'origin.git')
    mkdirSync(originRepo, { recursive: true })
    gitExec(originRepo, 'init', '--bare')

    const workDir = path.join(tempBase, 'work')
    mkdirSync(workDir, { recursive: true })
    gitExec(workDir, 'init')
    gitExec(workDir, 'config', 'user.email', 'test@test.com')
    gitExec(workDir, 'config', 'user.name', 'Test')
    mkdirSync(path.join(workDir, '.beecodeai'), { recursive: true })
    writeFileSync(
      path.join(workDir, '.beecodeai', 'init.sh'),
      '#!/bin/bash\ntouch .beecodeai/init-ran',
    )
    gitExec(workDir, 'add', '.')
    gitExec(workDir, 'commit', '-m', 'initial')
    gitExec(workDir, 'remote', 'add', 'origin', originRepo)
    gitExec(workDir, 'push', 'origin', 'HEAD:main')

    const repoId = `test-prepare-${testCounter}`

    // 2. 第一次 cloneRepo 建立 cache（workdir1 有 init.sh）
    const workdir1 = path.join(tempBase, 'workdir1')
    mkdirSync(workdir1, { recursive: true })
    await cloneRepo(workdir1, { id: repoId, git_url: originRepo, branch: 'main' })

    // 3. 改 cache 的 origin 到无效 URL（file:///nonexistent）→ 下次 fetch 必失败
    const { getBeecodeaiDir } = await import('../../src/env-config.js')
    const cachePath = path.join(getBeecodeaiDir(), '.cache', 'repos', repoId, 'source')
    gitExec(cachePath, 'remote', 'set-url', 'origin', 'file:///nonexistent')

    // 4. 第二次 prepareWorkdirForAgent → cloneRepo 返回 warning + workdir2 有 .git + init.sh
    const workdir2 = path.join(tempBase, 'workdir2')
    mkdirSync(workdir2, { recursive: true })
    await prepareWorkdirForAgent(workdir2, {
      id: repoId,
      git_url: originRepo,
      branch: 'main',
      allow_init_script: true,
    })

    expect(existsSync(path.join(workdir2, '.beecodeai', 'init.sh'))).toBe(true)
    expect(existsSync(path.join(workdir2, '.beecodeai', 'init-ran'))).toBe(false)
  })

  it('workdir 没有 .git 时不应执行 init.sh', async () => {
    // 模拟场景：cloneRepo 失败，workdir 没有 .git
    const workdir = path.join(tempBase, 'test-fail')
    mkdirSync(workdir, { recursive: true })

    // 调用 prepareWorkdirForAgent
    // cloneRepo 会失败（无效的 git_url）
    const errors = await prepareWorkdirForAgent(workdir, {
      id: `test-prepare-${testCounter}`,
      git_url: 'https://invalid-url-that-does-not-exist.git',
      branch: 'main',
    })

    // 应该有错误（clone 失败）
    expect(errors.length).toBeGreaterThan(0)
    expect(errors[0]).toContain('git clone')
  })
})

describe('prepareWorkdir', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-prepare-test-'))
  const fakeHome = path.join(tempBase, 'fake-home')

  beforeEach(() => {
    process.env.HOME = fakeHome
  })

  afterEach(() => {
    delete process.env.HOME
  })

  it('创建工作目录并返回路径', async () => {
    const workdir = await prepareWorkdir('agent-1', 'task-1')
    expect(existsSync(workdir)).toBe(true)
    expect(path.isAbsolute(workdir)).toBe(true)
  })

  it('返回的路径包含 agentId 和 taskId', async () => {
    const workdir = await prepareWorkdir('agent-1', 'task-1')
    expect(workdir).toContain('agent-1')
    expect(workdir).toContain('task-1')
  })

  afterAll(() => {
    rmSync(tempBase, { recursive: true, force: true })
  })
})

describe('openSessionRuntime provider resolution', () => {
  // 验证 openSessionRuntime 从 agent.provider_id 解析 provider env/model 的逻辑：
  //  - provider_id 为空时抛错
  //  - provider 在 SQLite 中不存在时抛错

  beforeEach(() => {
    vi.resetModules()
    vi.mocked(getSessionInfo).mockReset()
  })

  it('throws when agent has no provider_id configured', async () => {
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
    vi.doMock('../../src/services/agent-memory.js', () => ({
      getEffectiveAgentMemory: vi.fn(() => ''),
    }))
    vi.doMock('../../src/db/sessions.js', () => ({
      getSession: vi.fn(() => ({
        id: 's1',
        task_id: 'repo1_1',
        agent_id: 'agent-no-provider',
        workdir: '/tmp/wd',
        status: 'created',
        opened: false,
        last_consumed_event_id: 0,
        created_at: 0,
        ended_at: null,
      })),
      updateSessionOpened: vi.fn(),
      getLastConsumedEventId: vi.fn(() => 0),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(() => ({
        id: 'agent-no-provider',
        display_name: 'Test',
        provider_id: '', // ← 空 provider_id
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(() => ({
        id: 'repo1_1',
        num: 1,
        repo_id: 'repo1',
        title: 'Test',
        status: 'open',

        agent_ids: [],
        last_event_id: 0,
        related_ids: [],
        created_at: 0,
        updated_at: 0,
        closed_at: null,
      })),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(() => ({
        id: 'repo1',
        git_url: null,
        branch: 'main',
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      listTaskEvents: vi.fn(() => []),
    }))

    const { openSessionRuntime } = await import('../../src/services/session-lifecycle')
    const fakeRegistry = {
      get: vi.fn(() => ({ status: 'preparing' }) as never),
      openSession: vi.fn(),
      registerPlaceholder: vi.fn(),
    }

    await expect(openSessionRuntime(fakeRegistry as any, 's1')).rejects.toThrow(
      /未配置 provider_id/,
    )
  })

  it('throws when provider_id is not found in SQLite', async () => {
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
    vi.doMock('../../src/services/agent-memory.js', () => ({
      getEffectiveAgentMemory: vi.fn(() => ''),
    }))
    vi.doMock('../../src/db/sessions.js', () => ({
      getSession: vi.fn(() => ({
        id: 's1',
        task_id: 'repo1_1',
        agent_id: 'agent-bad-provider',
        workdir: '/tmp/wd',
        status: 'created',
        opened: false,
        last_consumed_event_id: 0,
        created_at: 0,
        ended_at: null,
      })),
      updateSessionOpened: vi.fn(),
      getLastConsumedEventId: vi.fn(() => 0),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(() => ({
        id: 'agent-bad-provider',
        display_name: 'Test',
        provider_id: 'nonexistent-provider', // ← SQLite 中不存在
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(() => ({
        id: 'repo1_1',
        num: 1,
        repo_id: 'repo1',
        title: 'Test',
        status: 'open',

        agent_ids: [],
        last_event_id: 0,
        related_ids: [],
        created_at: 0,
        updated_at: 0,
        closed_at: null,
      })),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(() => ({
        id: 'repo1',
        git_url: null,
        branch: 'main',
        description: '',
        created_at: 0,
        updated_at: 0,
      })),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      listTaskEvents: vi.fn(() => []),
    }))
    vi.doMock('../../src/db/model-providers.js', () => ({
      getModelProvider: vi.fn((_db: unknown, id: string) => {
        if (id === 'glm5') {
          return { id: 'glm5', env: { ANTHROPIC_MODEL: 'glm-5' }, created_at: 0, updated_at: 0 }
        }
        return undefined
      }),
    }))

    const { openSessionRuntime } = await import('../../src/services/session-lifecycle')
    const fakeRegistry = {
      get: vi.fn(() => ({ status: 'preparing' }) as never),
      openSession: vi.fn(),
      registerPlaceholder: vi.fn(),
    }

    await expect(openSessionRuntime(fakeRegistry as any, 's1')).rejects.toThrow(
      /Provider "nonexistent-provider" 不存在/,
    )
  })
})
