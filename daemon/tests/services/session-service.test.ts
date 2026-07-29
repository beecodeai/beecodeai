/**
 * workdir / session-lifecycle / session-service 单元测试
 *
 * 验证：
 *  - cloneRepo / runInitScript / prepareWorkdir / prepareWorkdirForAgent（workdir 准备）
 *  - openSessionRuntime provider resolution（session 生命周期）
 */

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'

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
import {
  cloneRepo,
  prepareWorkdir,
  prepareWorkdirForAgent,
  runInitScript,
} from '../../src/services/workdir'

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

describe('runInitScript', () => {
  const tempBase = mkdtempSync(path.join(tmpdir(), 'beecodeai-init-test-'))

  afterEach(() => {
    rmSync(tempBase, { recursive: true, force: true })
  })

  it('脚本不存在时返回 null', async () => {
    const workdir = path.join(tempBase, 'test1')
    mkdirSync(workdir, { recursive: true })
    const result = await runInitScript(workdir, 'agent-1', 'task-1')
    expect(result).toBeNull()
  })

  it('脚本执行成功时返回 null', async () => {
    const workdir = path.join(tempBase, 'test2')
    mkdirSync(path.join(workdir, '.beecodeai'), { recursive: true })
    const scriptPath = path.join(workdir, '.beecodeai', 'init.sh')
    writeFileSync(scriptPath, '#!/bin/bash\necho "hello"')
    chmodSync(scriptPath, 0o755)
    const result = await runInitScript(workdir, 'agent-1', 'task-1', true)
    expect(result).toBeNull()
  })

  it('脚本执行失败时返回错误信息', async () => {
    const workdir = path.join(tempBase, 'test3')
    mkdirSync(path.join(workdir, '.beecodeai'), { recursive: true })
    const scriptPath = path.join(workdir, '.beecodeai', 'init.sh')
    writeFileSync(scriptPath, '#!/bin/bash\nexit 1')
    chmodSync(scriptPath, 0o755)
    const result = await runInitScript(workdir, 'agent-1', 'task-1', true)
    expect(result).not.toBeNull()
    expect(typeof result).toBe('string')
  })

  it('allow_init_script=false 时不执行 init.sh', async () => {
    const workdir = path.join(tempBase, 'test-disabled')
    mkdirSync(path.join(workdir, '.beecodeai'), { recursive: true })
    const scriptPath = path.join(workdir, '.beecodeai', 'init.sh')
    writeFileSync(scriptPath, '#!/bin/bash\ntouch .beecodeai/init-ran')
    chmodSync(scriptPath, 0o755)
    const result = await runInitScript(workdir, 'agent-1', 'task-1', false)
    expect(result).toBeNull()
    expect(existsSync(path.join(workdir, '.beecodeai', 'init-ran'))).toBe(false)
  })

  it('executes DB init_sh instead of the repository init.sh file', async () => {
    const workdir = path.join(tempBase, 'test-db-config')
    mkdirSync(path.join(workdir, '.beecodeai'), { recursive: true })
    writeFileSync(path.join(workdir, '.beecodeai', 'init.sh'), 'touch repo-init-ran')
    chmodSync(path.join(workdir, '.beecodeai', 'init.sh'), 0o755)

    const result = await runInitScript(
      workdir,
      'agent-db',
      'task-db',
      true,
      'touch db-init-ran && printf "%s/%s" "$BEECODEAI_AGENT_ID" "$BEECODEAI_TASK_ID" > db-context',
    )

    expect(result).toBeNull()
    expect(existsSync(path.join(workdir, 'db-init-ran'))).toBe(true)
    expect(existsSync(path.join(workdir, 'repo-init-ran'))).toBe(false)
    expect(readFileSync(path.join(workdir, 'db-context'), 'utf8')).toBe('agent-db/task-db')
  })

  it('runs DB init_sh with ordinary Bash options', async () => {
    const workdir = path.join(tempBase, 'test-db-config-bash')
    mkdirSync(workdir, { recursive: true })
    const variableName = 'BEECODEAI_TEST_OPTIONAL_DB_VAR'
    const previous = process.env[variableName]
    delete process.env[variableName]

    try {
      const result = await runInitScript(
        workdir,
        'agent-db',
        'task-db',
        true,
        `printf '<%s>' "\${${variableName}}" > db-bash-context; false | true; touch db-bash-ran`,
      )

      expect(result).toBeNull()
      expect(readFileSync(path.join(workdir, 'db-bash-context'), 'utf8')).toBe('<>')
      expect(existsSync(path.join(workdir, 'db-bash-ran'))).toBe(true)
    } finally {
      if (previous === undefined) delete process.env[variableName]
      else process.env[variableName] = previous
    }
  })

  it('does not execute DB init_sh when setup is disabled', async () => {
    const workdir = path.join(tempBase, 'test-db-config-disabled')
    mkdirSync(workdir, { recursive: true })

    const result = await runInitScript(workdir, 'agent-db', 'task-db', false, 'touch db-init-ran')

    expect(result).toBeNull()
    expect(existsSync(path.join(workdir, 'db-init-ran'))).toBe(false)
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

  it('cache 更新失败(warning)但克隆成功时仍跑 init.sh（P0 守护）', async () => {
    // 1. 创建 file:// origin，commit 含 .beecodeai/init.sh（内容：touch .beecodeai/init-ran）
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
    chmodSync(path.join(workDir, '.beecodeai', 'init.sh'), 0o755)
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
    await prepareWorkdirForAgent(
      workdir2,
      { id: repoId, git_url: originRepo, branch: 'main', allow_init_script: true },
      'agent-1',
      'task-1',
    )

    // 5. 断言 init.sh 执行了：workdir2/.beecodeai/init-ran 存在
    expect(existsSync(path.join(workdir2, '.beecodeai', 'init-ran'))).toBe(true)
  })

  it('workdir 没有 .git 时不应执行 init.sh', async () => {
    // 模拟场景：cloneRepo 失败，workdir 没有 .git
    const workdir = path.join(tempBase, 'test-fail')
    mkdirSync(workdir, { recursive: true })

    // 调用 prepareWorkdirForAgent
    // cloneRepo 会失败（无效的 git_url）
    // runInitScript 不应执行（因为 workdir 没有 .git）
    const errors = await prepareWorkdirForAgent(
      workdir,
      {
        id: `test-prepare-${testCounter}`,
        git_url: 'https://invalid-url-that-does-not-exist.git',
        branch: 'main',
      },
      'agent-1',
      'task-1',
    )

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
  //  - provider 在 ccc.json 不存在时抛错

  beforeEach(() => {
    vi.resetModules()
    vi.mocked(getSessionInfo).mockReset()
  })

  it('throws when agent has no provider_id configured', async () => {
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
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

  it('throws when provider_id not found in ccc.json', async () => {
    vi.doMock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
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
        provider_id: 'nonexistent-provider', // ← ccc.json 里没有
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

describe('startAgentAsync: 失败时不重复调 markSessionFailed', () => {
  const mockMarkSessionFailed = vi.fn()
  const mockEnsureSessionOpen = vi.fn()

  beforeEach(async () => {
    vi.resetModules()
    mockMarkSessionFailed.mockReset()
    mockEnsureSessionOpen.mockReset()

    vi.doMock('../../src/services/session-lifecycle.js', () => ({
      openSessionRuntime: mockEnsureSessionOpen,
      markSessionFailed: mockMarkSessionFailed,
    }))
    vi.doMock('../../src/services/workdir.js', () => ({
      prepareLocalPath: vi.fn(() => ({ workdir: '/tmp/w', error: null })),
      prepareWorkdir: vi.fn(() => '/tmp/w'),
      prepareWorkdirForAgent: vi.fn().mockResolvedValue([]),
      ensureAgentCwd: vi.fn(() => ({ warning: null })),
      resolveSubdir: vi.fn((root: string) => root),
    }))
    vi.doMock('../../src/db/database.js', () => ({
      getDatabase: vi.fn(() => ({})),
    }))
    vi.doMock('../../src/db/sessions.js', () => ({
      updateSessionWorkdir: vi.fn(),
      listSessions: vi.fn(() => []),
      createSession: vi.fn(),
      getSession: vi.fn(() => ({ ended_at: null })),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      handleTaskEvent: vi.fn(),
    }))
    vi.doMock('../../src/handlers/broadcast.js', () => ({
      broadcastSessionCreated: vi.fn(),
    }))
    vi.doMock('../../src/services/session-status.js', () => ({
      toSessionRowOut: vi.fn(() => ({})),
    }))
  })

  it('openSessionRuntime reject 后不调 markSessionFailed（内层已负责）', async () => {
    mockEnsureSessionOpen.mockRejectedValue(new Error('CODEBUDDY_API_KEY is required'))

    const { startAgentAsync } = await import('../../src/services/session-service.js')

    const fakeRepo = {
      id: 'repo-1',
      repo_type: 'git',
      git_url: 'https://example.com/repo.git',
      branch: 'main',
      description: null,
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      created_at: 0,
      updated_at: 0,
    }

    await startAgentAsync(
      { get: vi.fn(() => undefined), registerPlaceholder: vi.fn() } as any,
      'session-1',
      '/tmp/clone-root',
      '/tmp/clone-root',
      fakeRepo as any,
      'agent-1',
      'task-1',
    )

    // 等待异步完成
    await new Promise((r) => setTimeout(r, 10))

    expect(mockEnsureSessionOpen).toHaveBeenCalled()
    // 关键断言：外层不应再调 markSessionFailed
    expect(mockMarkSessionFailed).not.toHaveBeenCalled()
  })
})

// ─── startAgentAsync: repo_type='test' skips clone/init ────────────────

describe('startAgentAsync — repo_type=test', () => {
  const mockEnsureSessionOpen = vi.fn()

  beforeEach(async () => {
    vi.resetModules()
    mockEnsureSessionOpen.mockReset()
    mockEnsureSessionOpen.mockResolvedValue(undefined)

    vi.doMock('../../src/services/session-lifecycle.js', () => ({
      openSessionRuntime: mockEnsureSessionOpen,
      markSessionFailed: vi.fn(),
      computeSdkResume: vi.fn().mockResolvedValue(false),
      createRuntimeSession: vi.fn(),
    }))
    vi.doMock('../../src/services/workdir.js', () => ({
      prepareLocalPath: vi.fn(() => ({ workdir: '/tmp/w', error: null })),
      prepareWorkdir: vi.fn(() => '/tmp/w'),
      prepareWorkdirForAgent: vi.fn().mockResolvedValue([]),
      ensureAgentCwd: vi.fn(() => ({ warning: null })),
      resolveSubdir: vi.fn((root: string) => root),
    }))
    vi.doMock('../../src/db/database.js', () => ({
      getDatabase: vi.fn(() => ({})),
    }))
    vi.doMock('../../src/db/sessions.js', () => ({
      updateSessionWorkdir: vi.fn(),
      listSessions: vi.fn(() => []),
      createSession: vi.fn(),
      getSession: vi.fn(() => ({ ended_at: null })),
    }))
    vi.doMock('../../src/db/agents.js', () => ({
      getAgent: vi.fn(),
    }))
    vi.doMock('../../src/db/repos.js', () => ({
      getRepo: vi.fn(),
    }))
    vi.doMock('../../src/db/tasks.js', () => ({
      getTask: vi.fn(),
    }))
    vi.doMock('../../src/handlers/task-event.js', () => ({
      handleTaskEvent: vi.fn(),
    }))
    vi.doMock('../../src/handlers/broadcast.js', () => ({
      broadcastSessionCreated: vi.fn(),
    }))
    vi.doMock('../../src/services/session-status.js', () => ({
      toSessionRowOut: vi.fn(() => ({})),
    }))
  })

  it('test branch skips clone/init and calls openSessionRuntime', async () => {
    // 使用 vi.doMock 的工作区模块来 spy
    const workdirMod = await import('../../src/services/workdir.js')
    const pfaSpy = vi.mocked(workdirMod.prepareWorkdirForAgent)

    const { startAgentAsync } = await import('../../src/services/session-service.js')

    const repo = {
      id: '__system_test__',
      repo_type: 'test',
      git_url: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      created_at: 0,
      updated_at: 0,
    }

    await startAgentAsync(
      { get: vi.fn(() => undefined), registerPlaceholder: vi.fn() } as any,
      's-test',
      '/tmp/wd',
      '/tmp/wd',
      repo,
      'a1',
      't1',
    )

    // test 分支不调 prepareWorkdirForAgent（clone + init.sh）
    expect(pfaSpy).not.toHaveBeenCalled()
    // pipeline 走到了 openSessionRuntime
    expect(mockEnsureSessionOpen).toHaveBeenCalled()
  })
})
