/**
 * 首提示 resource 注入测试
 *
 * 覆盖：
 * - buildCredentialSection XML 容器标签正确闭合
 * - buildReferencedRepoSectionFromIds 自引用跳过
 * - createTask description 自动解析资源投影
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const {
  mockGetDatabase,
  mockGetCredential,
  mockGetRepo,
  mockGetTask,
  mockExistsSync,
  mockExpandTilde,
} = vi.hoisted(() => ({
  mockGetDatabase: vi.fn(() => ({})),
  mockGetCredential: vi.fn(),
  mockGetRepo: vi.fn(),
  mockGetTask: vi.fn(),
  mockExistsSync: vi.fn(() => false),
  mockExpandTilde: vi.fn((p: string) => p),
}))

vi.mock('../../src/db/database.js', () => ({ getDatabase: mockGetDatabase }))
vi.mock('../../src/db/credentials.js', () => ({ getCredential: mockGetCredential }))
vi.mock('../../src/db/repos.js', () => ({ getRepo: mockGetRepo }))
vi.mock('../../src/db/tasks.js', () => ({
  getTask: mockGetTask,
  createTask: vi.fn(),
}))
vi.mock('node:fs', () => ({ existsSync: mockExistsSync }))
vi.mock('../../src/services/workdir.js', () => ({ expandTilde: mockExpandTilde }))
vi.mock('../../src/services/task-paths.js', () => ({
  taskReferencedRepoDir: vi.fn(
    (_taskId: string, repoId: string) => `/tasks/t1/ref-repos/${repoId}`,
  ),
  taskCredentialEnv: vi.fn(
    (taskId: string, credentialId: string) => `/tasks/${taskId}/credentials/${credentialId}.env`,
  ),
  taskCredentialFile: vi.fn(
    (taskId: string, credentialId: string, filename: string) =>
      `/tasks/${taskId}/credentials/${credentialId}/${filename}`,
  ),
}))

import { buildCredentialSection } from '../../src/services/event-credential-context'
import { buildFirstPrompt } from '../../src/services/event-first-prompt'
import { buildReferencedRepoSectionFromIds } from '../../src/services/event-referenced-repo-context'

function makeCredentialRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ds1',
    name: 'Test DS',
    description: 'A test credential',
    instructions: 'Use this for testing',
    env_text: 'KEY=value\nSECRET=xxx',
    created_at: 0,
    updated_at: 0,
    ...overrides,
  }
}

function makeRepoRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'repo-a',
    repo_type: 'git',
    git_url: 'git@github.com:org/repo.git',
    branch: 'main',
    description: 'A test repo',
    subdirectory: null,
    local_path: null,
    allow_init_script: false,
    credential_ids: [],
    created_at: 0,
    updated_at: 0,
    ...overrides,
  }
}

describe('buildCredentialSection', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('空 ID 列表 → 返回空串', () => {
    expect(buildCredentialSection([], 'task-1', 'repo-credentials')).toBe('')
  })

  it('存在的 credential → XML 包裹在指定容器标签内', () => {
    mockGetCredential.mockReturnValue(makeCredentialRow())
    const result = buildCredentialSection(['ds1'], 'task-1', 'repo-credentials')
    expect(result).toMatch(/^<repo-credentials>/)
    expect(result).toMatch(/<\/repo-credentials>$/)
    expect(result).toContain('<credential')
    expect(result).toContain('id="ds1"')
    expect(result).not.toContain('<task-credentials>')
  })

  it('task-credentials 容器标签正确', () => {
    mockGetCredential.mockReturnValue(makeCredentialRow())
    const result = buildCredentialSection(['ds1'], 'task-1', 'task-credentials')
    expect(result).toMatch(/^<task-credentials>/)
    expect(result).toMatch(/<\/task-credentials>$/)
  })

  it('开闭标签成对出现且只出现一次', () => {
    mockGetCredential.mockReturnValue(makeCredentialRow())
    const result = buildCredentialSection(['ds1'], 'task-1', 'custom-tag')
    const openCount = (result.match(/<custom-tag>/g) || []).length
    const closeCount = (result.match(/<\/custom-tag>/g) || []).length
    expect(openCount).toBe(1)
    expect(closeCount).toBe(1)
  })

  it('不存在的 credential → 跳过，返回空串', () => {
    mockGetCredential.mockReturnValue(undefined)
    const result = buildCredentialSection(['ds-nonexistent'], 'task-1', 'repo-credentials')
    expect(result).toBe('')
  })

  it('多个 credential，部分不存在 → 仅包含存在的', () => {
    mockGetCredential.mockImplementation((_db: unknown, id: string) => {
      if (id === 'ds1' || id === 'ds3') return makeCredentialRow({ id })
      return undefined
    })
    const result = buildCredentialSection(['ds1', 'ds2', 'ds3'], 'task-1', 'repo-credentials')
    expect(result).toContain('id="ds1"')
    expect(result).toContain('id="ds3"')
    expect(result).not.toContain('id="ds2"')
  })
})

describe('buildReferencedRepoSectionFromIds', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('空 ID 列表 → 返回空串', () => {
    mockGetTask.mockReturnValue({ repo_id: 'repo-1' })
    expect(buildReferencedRepoSectionFromIds([], 'task-1')).toBe('')
  })

  it('自引用（与任务 repo 相同）→ 跳过', () => {
    mockGetTask.mockReturnValue({ repo_id: 'repo-1' })
    mockGetRepo.mockReturnValue(makeRepoRow({ id: 'repo-1' }))
    const result = buildReferencedRepoSectionFromIds(['repo-1'], 'task-1')
    expect(result).toBe('')
    // getRepo 在 filter 阶段就被跳过，不会调用
  })

  it('repo 不存在 → 跳过', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetRepo.mockReturnValue(undefined)
    const result = buildReferencedRepoSectionFromIds(['nonexistent'], 'task-1')
    expect(result).toBe('')
  })

  it('git 类型 repo 已克隆 → 输出路径', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetRepo.mockReturnValue(makeRepoRow({ id: 'repo-a' }))
    mockExistsSync.mockReturnValue(true)
    const result = buildReferencedRepoSectionFromIds(['repo-a'], 'task-1')
    expect(result).toContain('<referenced-repo')
    expect(result).toContain('id="repo-a"')
    expect(result).toContain('<path>/tasks/t1/ref-repos/repo-a</path>')
    expect(result).not.toContain('<error>')
  })

  it('git 类型无 git_url → 输出 error', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetRepo.mockReturnValue(makeRepoRow({ id: 'repo-a', git_url: null }))
    const result = buildReferencedRepoSectionFromIds(['repo-a'], 'task-1')
    expect(result).toContain('<error>')
    expect(result).toContain('git_url')
  })

  it('local_path 存在 → 输出展开后路径', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetRepo.mockReturnValue(
      makeRepoRow({ id: 'repo-a', repo_type: 'local_path', local_path: '/home/user/proj' }),
    )
    mockExistsSync.mockReturnValue(true)
    mockExpandTilde.mockReturnValue('/home/user/proj')
    const result = buildReferencedRepoSectionFromIds(['repo-a'], 'task-1')
    expect(result).toContain('<path>/home/user/proj</path>')
  })

  it('local_path 不存在 → 输出 error', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetRepo.mockReturnValue(
      makeRepoRow({ id: 'repo-a', repo_type: 'local_path', local_path: '/home/user/broken' }),
    )
    mockExistsSync.mockReturnValue(false)
    const result = buildReferencedRepoSectionFromIds(['repo-a'], 'task-1')
    expect(result).toContain('<error>')
  })

  it('自引用 + 多个 repo → 仅输出非自引用', () => {
    mockGetTask.mockReturnValue({ repo_id: 'self-repo' })
    mockGetRepo.mockImplementation((_db: unknown, id: string) => {
      if (id === 'self-repo') return makeRepoRow({ id: 'self-repo' })
      return makeRepoRow({ id })
    })
    mockExistsSync.mockReturnValue(true)
    const result = buildReferencedRepoSectionFromIds(['self-repo', 'repo-a'], 'task-1')
    expect(result).toContain('repo-a')
    expect(result).not.toContain('self-repo')
  })
})

describe('buildFirstPrompt — task resource 注入', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('taskCredentialIds 非空 → 首提示含 <task-credentials> 节点', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetCredential.mockReturnValue(makeCredentialRow())

    const result = buildFirstPrompt([], 'agent-1', {
      task: { id: 'task-1', title: 'Test' },
      taskCredentialIds: ['ds1'],
    })

    expect(result).toContain('<task-credentials>')
    expect(result).toContain('</task-credentials>')
    expect(result).toContain('id="ds1"')
  })

  it('taskReferencedRepoIds 非空 → 首提示含 <referenced-repo> 节点', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetRepo.mockReturnValue(makeRepoRow({ id: 'repo-a' }))
    mockExistsSync.mockReturnValue(true)

    const result = buildFirstPrompt([], 'agent-1', {
      task: { id: 'task-1', title: 'Test' },
      taskReferencedRepoIds: ['repo-a'],
    })

    expect(result).toContain('<referenced-repo')
    expect(result).toContain('id="repo-a"')
  })

  it('taskCredentialIds 和 taskReferencedRepoIds 同时传入 → 两者都出现在首提示', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })
    mockGetCredential.mockReturnValue(makeCredentialRow())
    mockGetRepo.mockReturnValue(makeRepoRow({ id: 'repo-a' }))
    mockExistsSync.mockReturnValue(true)

    const result = buildFirstPrompt([], 'agent-1', {
      task: { id: 'task-1', title: 'Test' },
      taskCredentialIds: ['ds1'],
      taskReferencedRepoIds: ['repo-a'],
    })

    expect(result).toContain('<task-credentials>')
    expect(result).toContain('<referenced-repo')
  })

  it('taskCredentialIds 空 → 首提示不含 <task-credentials>', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })

    const result = buildFirstPrompt([], 'agent-1', {
      task: { id: 'task-1', title: 'Test' },
      taskCredentialIds: [],
    })

    expect(result).not.toContain('<task-credentials>')
  })

  it('taskReferencedRepoIds 空 → 首提示不含 <referenced-repo>', () => {
    mockGetTask.mockReturnValue({ repo_id: 'task-repo' })

    const result = buildFirstPrompt([], 'agent-1', {
      task: { id: 'task-1', title: 'Test' },
      taskReferencedRepoIds: [],
    })

    expect(result).not.toContain('<referenced-repo')
  })
})
