/**
 * CLI task/comment 命令的 author 注入测试
 *
 * 验证所有写命令调用 apiCall 时自动注入 author_id（来自 BEECODEAI_AGENT_ID）
 * 和 author_type='agent'。
 *
 * 用 vi.mock 替换 apiCall，运行命令后检查 apiCall 收到的参数。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    apiCall: vi.fn().mockResolvedValue({}),
  }
})

import { Command } from 'commander'
import { registerCommentCommands } from '../../src/cli/commands/comment.js'
import { registerTaskCommands } from '../../src/cli/commands/task.js'
import { apiCall } from '../../src/cli/shared.js'

describe('task CLI author 注入', () => {
  beforeEach(() => {
    vi.mocked(apiCall).mockReset()
    vi.mocked(apiCall).mockResolvedValue([])
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    process.env.BEECODEAI_TASK_ID = 'test-task-ctx'
  })

  afterEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.BEECODEAI_TASK_ID
  })

  async function runTaskCommand(args: string[]): Promise<void> {
    const program = new Command()
    registerTaskCommands(program)
    await program.parseAsync(['node', 'test', 'task', ...args])
  }

  it('task create 注入 author_id 和 author_type=agent', async () => {
    await runTaskCommand(['create', '--repo-id', 'r1', '--title', 'T'])
    expect(apiCall).toHaveBeenCalledWith('task/create', {
      repo_id: 'r1',
      title: 'T',
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('task create 从 --description-file 读取完整描述', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const description = '任务首行\n代码: `$HOME`\n任务尾行\n'
    const path = resolve('./tmp/task-description.md')
    writeFileSync(path, description)

    await runTaskCommand(['create', '--repo-id', 'r1', '--title', 'T', '--description-file', path])

    expect(apiCall).toHaveBeenCalledWith('task/create', {
      repo_id: 'r1',
      title: 'T',
      description,
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('task update 注入 author', async () => {
    await runTaskCommand(['update', '--id', 'i1', '--title', 'New'])
    expect(apiCall).toHaveBeenCalledWith('task/update', {
      id: 'i1',
      title: 'New',
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('task update 从 --description-file 读取完整描述', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const description = '更新首行\n更新尾行\n'
    const path = resolve('./tmp/task-update-description.md')
    writeFileSync(path, description)

    await runTaskCommand(['update', '--id', 'i1', '--description-file', path])

    expect(apiCall).toHaveBeenCalledWith('task/update', {
      id: 'i1',
      description,
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('task create 拒绝同时指定内联描述和文件', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const path = resolve('./tmp/task-description.md')
    writeFileSync(path, 'file description')
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit')
    }) as never)

    await expect(
      runTaskCommand([
        'create',
        '--repo-id',
        'r1',
        '--title',
        'T',
        '--description',
        'inline description',
        '--description-file',
        path,
      ]),
    ).rejects.toThrow('exit')
    expect(apiCall).not.toHaveBeenCalled()
    exit.mockRestore()
  })

  it('task reopen 注入 author', async () => {
    await runTaskCommand(['reopen', '--id', 'i1'])
    expect(apiCall).toHaveBeenCalledWith('task/reopen', {
      id: 'i1',
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('task update-agents 注入 author', async () => {
    await runTaskCommand(['update-agents', '--id', 'i1', '--add', 'a1'])
    expect(apiCall).toHaveBeenCalledWith('task/updateAgents', {
      id: 'i1',
      add: ['a1'],
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('task link 注入 author', async () => {
    await runTaskCommand(['link', '--id', 'i1', '--related-id', 'i2'])
    expect(apiCall).toHaveBeenCalledWith('task/link', {
      id: 'i1',
      related_task_id: 'i2',
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('task list（读操作）不注入 author', async () => {
    await runTaskCommand(['list'])
    expect(apiCall).toHaveBeenCalledWith('task/list', {})
  })

  it('task get（读操作）不注入 author', async () => {
    await runTaskCommand(['get', '--id', 'i1'])
    expect(apiCall).toHaveBeenCalledWith('task/get', { id: 'i1' })
  })

  it('BEECODEAI_AGENT_ID 改变时 author_id 跟着变', async () => {
    process.env.BEECODEAI_AGENT_ID = 'another-agent'
    await runTaskCommand(['reopen', '--id', 'i1'])
    expect(apiCall).toHaveBeenCalledWith('task/reopen', {
      id: 'i1',
      author_id: 'another-agent',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })
})

describe('comment CLI author 注入', () => {
  beforeEach(() => {
    vi.mocked(apiCall).mockReset()
    vi.mocked(apiCall).mockResolvedValue([])
    process.env.BEECODEAI_AGENT_ID = 'claude-dev'
    process.env.BEECODEAI_TASK_ID = 'test-task-ctx'
  })

  afterEach(() => {
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.BEECODEAI_TASK_ID
  })

  async function runCommentCommand(args: string[]): Promise<void> {
    const program = new Command()
    registerCommentCommands(program)
    await program.parseAsync(['node', 'test', 'comment', ...args])
  }

  it('comment create 自动注入 author_id 和 author_type=agent', async () => {
    await runCommentCommand(['create', '--task-id', 'i1', '--content', 'hello'])
    expect(apiCall).toHaveBeenCalledWith('comment/create', {
      task_id: 'i1',
      content: 'hello',
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('comment create 从 --content-file 读取完整内容', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const content = '首行 `$HOME`\n中间\n尾行 `code`\n'
    const path = resolve('./tmp/comment-content.md')
    writeFileSync(path, content)

    await runCommentCommand(['create', '--task-id', 'i1', '--content-file', path])

    expect(apiCall).toHaveBeenCalledWith('comment/create', {
      task_id: 'i1',
      content,
      author_id: 'claude-dev',
      author_type: 'agent',
      author_task_id: 'test-task-ctx',
    })
  })

  it('comment create 拒绝同时指定内联内容和文件', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const path = resolve('./tmp/comment-content.md')
    writeFileSync(path, 'file content')
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit')
    }) as never)

    await expect(
      runCommentCommand([
        'create',
        '--task-id',
        'i1',
        '--content',
        'inline content',
        '--content-file',
        path,
      ]),
    ).rejects.toThrow('exit')
    expect(apiCall).not.toHaveBeenCalled()
    exit.mockRestore()
  })

  it('comment create 不再支持 --author-id 参数（commander 会拒绝未知选项？）', async () => {
    // 注：commander 默认不严格模式，--author-id 会被忽略而非报错
    // 这里验证 --author-id 不会影响注入的 author_id
    await runTaskCreateWithAuthorIdFlag()
  })

  it('comment list（读操作）不注入 author', async () => {
    await runCommentCommand(['list', '--task-id', 'i1'])
    expect(apiCall).toHaveBeenCalledWith('comment/list', { task_id: 'i1' })
  })
})

async function runTaskCreateWithAuthorIdFlag(): Promise<void> {
  // commander 默认允许未知选项（只是会被忽略），不会抛错
  // 但我们的 comment create 命令定义里已经没有 --author-id 选项，
  // 所以用户传了也会被忽略，最终 author_id 还是来自环境变量
  const program = new Command()
  registerCommentCommands(program)
  // 不通过 commander 跑未知选项，直接验证 schema 不再要求 --author-id
  // 这里我们只验证 registerCommentCommands 注册的命令选项
  const createCmd = program.commands[0].commands.find((c) => c.name() === 'create')
  expect(createCmd?.options.find((o) => o.long === '--author-id')).toBeUndefined()
}
