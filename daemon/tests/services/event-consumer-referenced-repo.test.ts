/**
 * services/event-consumer.ts → buildReferencedRepoContextMap 单元测试
 *
 * 覆盖评论区 @ 引用代码库的上下文构建逻辑：
 * - 自引用跳过
 * - local_path 存在 / 不存在
 * - git clone 成功 / 未完成 / 无 git_url
 * - repo 不存在跳过
 * - 无 repo mention 返回空 map
 */
import { existsSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// ═══ mock 文件系统 ═══
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, existsSync: vi.fn() }
})

// ═══ mock DB 层 ═══
const { mockGetRepo, mockGetTask } = vi.hoisted(() => ({
  mockGetRepo: vi.fn(),
  mockGetTask: vi.fn(),
}))

vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../src/db/repos.js', () => ({ getRepo: mockGetRepo }))
vi.mock('../../src/db/tasks.js', () => ({ getTask: mockGetTask }))

import type { TaskEvent } from '../../src/schemas/task-events'
import { buildReferencedRepoContextMap } from '../../src/services/event-consumer'

function makeCommentEvent(content: string): TaskEvent {
  return {
    id: 1,
    task_id: 'task-1',
    type: 'comment',
    author_id: 'boss',
    author_type: 'human',
    author_task_id: null,
    created_at: 0,
    content,
  } as TaskEvent
}

const TASK_ID = 'task-1'
const TASK_REPO_ID = 'my-repo'

beforeEach(() => {
  vi.clearAllMocks()
  mockGetTask.mockReturnValue({ id: TASK_ID, repo_id: TASK_REPO_ID })
})

describe('buildReferencedRepoContextMap — 自引用', () => {
  it('mention 与任务所属 repo 相同 → 跳过，不生成节点', () => {
    mockGetRepo.mockReturnValue({
      id: TASK_REPO_ID,
      repo_type: 'git',
      git_url: 'git@github.com:user/my-repo.git',
      branch: 'main',
      description: null,
    })
    const events = [makeCommentEvent('[@my-repo](mention://repo/my-repo)')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(map[TASK_REPO_ID]).toBeUndefined()
    expect(Object.keys(map)).toHaveLength(0)
  })
})

describe('buildReferencedRepoContextMap — local_path', () => {
  it('local_path 存在 → 路径出现在 XML 节点中', () => {
    vi.mocked(existsSync).mockReturnValue(true)
    mockGetRepo.mockReturnValue({
      id: 'local-repo',
      repo_type: 'local_path',
      local_path: '/home/user/projects/local-repo',
      git_url: null,
      branch: 'main',
      description: null,
    })
    const events = [makeCommentEvent('[@local-repo](mention://repo/local-repo)')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(map['local-repo']).toBeDefined()
    expect(map['local-repo']).toContain('<referenced-repo id="local-repo"')
    expect(map['local-repo']).toContain('<path>/home/user/projects/local-repo</path>')
    expect(map['local-repo']).toContain('<instructions>')
    expect(map['local-repo']).not.toContain('<error>')
  })

  it('local_path 路径不存在 → 显示错误信息', () => {
    vi.mocked(existsSync).mockReturnValue(false)
    mockGetRepo.mockReturnValue({
      id: 'local-repo',
      repo_type: 'local_path',
      local_path: '/nonexistent/path',
      git_url: null,
      branch: 'main',
      description: null,
    })
    const events = [makeCommentEvent('[@local-repo](mention://repo/local-repo)')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(map['local-repo']).toBeDefined()
    expect(map['local-repo']).toContain('<error>')
    expect(map['local-repo']).toContain('本地路径不存在')
  })
})

describe('buildReferencedRepoContextMap — git clone', () => {
  it('git clone 成功（目录存在）→ 路径出现在 XML 节点中', () => {
    vi.mocked(existsSync).mockReturnValue(true)
    mockGetRepo.mockReturnValue({
      id: 'git-repo',
      repo_type: 'git',
      git_url: 'git@github.com:user/git-repo.git',
      branch: 'main',
      description: 'A test repo',
    })
    const events = [makeCommentEvent('[@git-repo](mention://repo/git-repo)')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(map['git-repo']).toBeDefined()
    expect(map['git-repo']).toContain('<referenced-repo id="git-repo"')
    expect(map['git-repo']).toContain('<path>')
    expect(map['git-repo']).toContain('referenced-repos/git-repo')
    expect(map['git-repo']).toContain('<git-url>git@github.com:user/git-repo.git</git-url>')
    expect(map['git-repo']).toContain('<branch>main</branch>')
    expect(map['git-repo']).toContain('<instructions>')
    expect(map['git-repo']).not.toContain('<error>')
  })

  it('git clone 未完成（目录不存在）→ 显示"尚未克隆完成"', () => {
    vi.mocked(existsSync).mockReturnValue(false)
    mockGetRepo.mockReturnValue({
      id: 'git-repo',
      repo_type: 'git',
      git_url: 'git@github.com:user/git-repo.git',
      branch: 'main',
      description: null,
    })
    const events = [makeCommentEvent('[@git-repo](mention://repo/git-repo)')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(map['git-repo']).toBeDefined()
    expect(map['git-repo']).toContain('<error>')
    expect(map['git-repo']).toContain('代码库尚未克隆完成')
  })

  it('git 类型但无 git_url → 显示配置错误', () => {
    mockGetRepo.mockReturnValue({
      id: 'git-repo',
      repo_type: 'git',
      git_url: null,
      branch: 'main',
      description: null,
    })
    const events = [makeCommentEvent('[@git-repo](mention://repo/git-repo)')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(map['git-repo']).toBeDefined()
    expect(map['git-repo']).toContain('<error>')
    expect(map['git-repo']).toContain('未配置 git_url')
  })
})

describe('buildReferencedRepoContextMap — 容错', () => {
  it('repo 不存在 → 跳过', () => {
    mockGetRepo.mockReturnValue(undefined)
    const events = [makeCommentEvent('[@unknown-repo](mention://repo/unknown-repo)')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(Object.keys(map)).toHaveLength(0)
  })

  it('无 repo mention → 返回空 map', () => {
    const events = [makeCommentEvent('这是一条普通评论，没有 @ 任何代码库')]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(Object.keys(map)).toHaveLength(0)
  })

  it('多个 repo mention 混合：自引用跳过 + 正常 repo 保留', () => {
    vi.mocked(existsSync).mockReturnValue(true)
    mockGetRepo.mockImplementation((_db: unknown, id: string) => {
      if (id === TASK_REPO_ID) {
        return {
          id: TASK_REPO_ID,
          repo_type: 'git',
          git_url: 'git@github.com:user/my-repo.git',
          branch: 'main',
          description: null,
        }
      }
      if (id === 'other-repo') {
        return {
          id: 'other-repo',
          repo_type: 'git',
          git_url: 'git@github.com:user/other-repo.git',
          branch: 'main',
          description: null,
        }
      }
      return undefined
    })
    const events = [
      makeCommentEvent(
        '参考 [@my-repo](mention://repo/my-repo) 和 [@other-repo](mention://repo/other-repo)',
      ),
    ]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    // 自引用跳过
    expect(map[TASK_REPO_ID]).toBeUndefined()
    // 正常 repo 保留
    expect(map['other-repo']).toBeDefined()
    expect(map['other-repo']).toContain('<referenced-repo id="other-repo"')
    expect(Object.keys(map)).toHaveLength(1)
  })

  it('同一 repo 多次 mention → 节点只生成一次', () => {
    vi.mocked(existsSync).mockReturnValue(true)
    mockGetRepo.mockReturnValue({
      id: 'git-repo',
      repo_type: 'git',
      git_url: 'git@github.com:user/git-repo.git',
      branch: 'main',
      description: null,
    })
    const events = [
      makeCommentEvent('[@git-repo](mention://repo/git-repo)'),
      makeCommentEvent('再看 [@git-repo](mention://repo/git-repo)'),
    ]
    const map = buildReferencedRepoContextMap(events, TASK_ID)
    expect(Object.keys(map)).toEqual(['git-repo'])
  })
})
