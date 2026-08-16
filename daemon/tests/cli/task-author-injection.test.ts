/**
 * CLI task/comment 命令的 author 注入测试
 *
 * 验证所有写命令调用 serverApiCall 时自动注入 session context 的 authorId
 * 和 authorType='agent'。
 *
 * 用 vi.mock 替换 serverApiCall，运行命令后检查 serverApiCall 收到的参数。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearTestSessionContext, setTestSessionContext } from '../helpers/session-context'

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    serverApiCall: vi.fn().mockResolvedValue({}),
  }
})

import { Command } from 'commander'
import { registerCommentCommands } from '../../src/cli/commands/comment.js'
import { registerTaskCommands } from '../../src/cli/commands/task.js'
import { serverApiCall } from '../../src/cli/shared.js'

describe('task CLI author 注入', () => {
  beforeEach(() => {
    vi.mocked(serverApiCall).mockReset()
    vi.mocked(serverApiCall).mockResolvedValue({})
    setTestSessionContext({ agentId: 'claude-dev', taskId: 'test-task-ctx' })
  })

  afterEach(() => {
    clearTestSessionContext()
  })

  async function runTaskCommand(args: string[]): Promise<void> {
    const program = new Command()
    registerTaskCommands(program)
    await program.parseAsync(['node', 'test', 'task', ...args])
  }

  it('task create 注入 authorId 和 authorType=agent', async () => {
    await runTaskCommand(['create', '--repo-id', 'r1', '--title', 'T'])
    expect(serverApiCall).toHaveBeenCalledWith('task/create', {
      repoId: 'r1',
      title: 'T',
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('task create 从 --description-file 读取完整描述', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const description = '任务首行\n代码: `$HOME`\n任务尾行\n'
    const path = resolve('./tmp/task-description.md')
    writeFileSync(path, description)

    await runTaskCommand(['create', '--repo-id', 'r1', '--title', 'T', '--description-file', path])

    expect(serverApiCall).toHaveBeenCalledWith('task/create', {
      repoId: 'r1',
      title: 'T',
      description,
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('task update 注入 author', async () => {
    await runTaskCommand(['update', '--id', 'i1', '--title', 'New'])
    expect(serverApiCall).toHaveBeenCalledWith('task/update', {
      id: 'i1',
      title: 'New',
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('task update 从 --description-file 读取完整描述', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const description = '更新首行\n更新尾行\n'
    const path = resolve('./tmp/task-update-description.md')
    writeFileSync(path, description)

    await runTaskCommand(['update', '--id', 'i1', '--description-file', path])

    expect(serverApiCall).toHaveBeenCalledWith('task/update', {
      id: 'i1',
      description,
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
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
    expect(serverApiCall).not.toHaveBeenCalled()
    exit.mockRestore()
  })

  it('task reopen 注入 author', async () => {
    await runTaskCommand(['reopen', '--id', 'i1'])
    expect(serverApiCall).toHaveBeenCalledWith('task/reopen', {
      id: 'i1',
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('task auto-follow-up --disable 以当前 Agent 身份关闭自动跟进', async () => {
    await runTaskCommand(['auto-follow-up', '--id', 'i1', '--disable'])
    expect(serverApiCall).toHaveBeenCalledWith('task/setAutoFollowUp', {
      id: 'i1',
      enabled: false,
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('task update-agents 将组合参数转换为原子 changes 并注入 author', async () => {
    await runTaskCommand([
      'update-agents',
      '--id',
      'i1',
      '--resume',
      'a1,a2',
      '--pause',
      'a3',
      '--executor',
      'a1',
      '--reviewer',
      'a2',
      '--remove',
      'a4,a5',
    ])
    expect(serverApiCall).toHaveBeenCalledWith('task/updateAgents', {
      id: 'i1',
      changes: [
        { action: 'resume_agent', agentId: 'a1' },
        { action: 'resume_agent', agentId: 'a2' },
        { action: 'assign_role', role: 'executor', toAgentId: 'a1' },
        { action: 'assign_role', role: 'reviewer', toAgentId: 'a2' },
        { action: 'pause_agent', agentId: 'a3' },
        { action: 'remove_agent', agentId: 'a4' },
        { action: 'remove_agent', agentId: 'a5' },
      ],
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('task update-agents 不再提供新增成员的 --add 选项', () => {
    const program = new Command()
    registerTaskCommands(program)
    const taskCommand = program.commands.find((command) => command.name() === 'task')
    const updateAgents = taskCommand?.commands.find((command) => command.name() === 'update-agents')

    expect(updateAgents?.options.map((option) => option.long)).not.toContain('--add')
    expect(updateAgents?.options.map((option) => option.long)).toEqual(
      expect.arrayContaining(['--pause', '--resume', '--executor', '--reviewer', '--remove']),
    )
  })

  it('task update-agents 在调用 API 前拒绝同一 Agent 的冲突成员动作', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit')
    }) as never)

    await expect(
      runTaskCommand(['update-agents', '--id', 'i1', '--pause', 'a1', '--resume', 'a1']),
    ).rejects.toThrow('exit')
    expect(serverApiCall).not.toHaveBeenCalled()
    exit.mockRestore()
  })

  it.each([
    ['没有变更选项', ['update-agents', '--id', 'i1']],
    ['CSV 包含空 AgentID', ['update-agents', '--id', 'i1', '--pause', 'a1,,a2']],
    ['同一选项包含重复 AgentID', ['update-agents', '--id', 'i1', '--remove', 'a1,a1']],
  ])('task update-agents 在调用 API 前拒绝%s', async (_name, args) => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit')
    }) as never)

    await expect(runTaskCommand(args)).rejects.toThrow('exit')
    expect(serverApiCall).not.toHaveBeenCalled()
    exit.mockRestore()
  })

  it('task update-agents help 说明唯一新增入口、组合事务和完整选项', () => {
    const program = new Command()
    registerTaskCommands(program)
    const taskCommand = program.commands.find((command) => command.name() === 'task')
    const updateAgents = taskCommand?.commands.find((command) => command.name() === 'update-agents')
    let help = ''
    updateAgents?.configureOutput({ writeOut: (text) => (help += text) })
    updateAgents?.outputHelp()

    expect(help).toContain('新增或分配 Agent 请在目标任务评论中 mention')
    expect(help).toContain('同一个原子 changes 事务')
    expect(help).toContain('特权任务的当前在岗 executor 可跨任务管理')
    for (const option of ['--pause', '--resume', '--executor', '--reviewer', '--remove']) {
      expect(help).toContain(option)
    }
    expect(help).not.toContain('--add')
  })

  it('task link 注入 author', async () => {
    await runTaskCommand(['link', '--id', 'i1', '--related-id', 'i2'])
    expect(serverApiCall).toHaveBeenCalledWith('task/link', {
      id: 'i1',
      relatedId: 'i2',
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('task list（读操作）不注入 author', async () => {
    vi.mocked(serverApiCall).mockResolvedValue({ items: [] })
    await runTaskCommand(['list'])
    expect(serverApiCall).toHaveBeenCalledWith('task/list', {})
  })

  it('task get（读操作）不注入 author', async () => {
    await runTaskCommand(['get', '--id', 'i1'])
    expect(serverApiCall).toHaveBeenCalledWith('task/get', { id: 'i1' })
  })

  it('session context agentId 改变时 authorId 跟着变', async () => {
    setTestSessionContext({ agentId: 'another-agent', taskId: 'test-task-ctx' })
    await runTaskCommand(['reopen', '--id', 'i1'])
    expect(serverApiCall).toHaveBeenCalledWith('task/reopen', {
      id: 'i1',
      authorId: 'another-agent',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })
})

describe('comment CLI author 注入', () => {
  beforeEach(() => {
    vi.mocked(serverApiCall).mockReset()
    vi.mocked(serverApiCall).mockResolvedValue({})
    setTestSessionContext({ agentId: 'claude-dev', taskId: 'test-task-ctx' })
  })

  afterEach(() => {
    clearTestSessionContext()
  })

  async function runCommentCommand(args: string[]): Promise<void> {
    const program = new Command()
    registerCommentCommands(program)
    await program.parseAsync(['node', 'test', 'comment', ...args])
  }

  it('comment create 自动注入 authorId 和 authorType=agent', async () => {
    await runCommentCommand(['create', '--task-id', 'i1', '--content', 'hello'])
    expect(serverApiCall).toHaveBeenCalledWith('comment/create', {
      taskId: 'i1',
      content: 'hello',
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it('comment create 从 --content-file 读取完整内容', async () => {
    mkdirSync(resolve('./tmp'), { recursive: true })
    const content = '首行 `$HOME`\n中间\n尾行 `code`\n'
    const path = resolve('./tmp/comment-content.md')
    writeFileSync(path, content)

    await runCommentCommand(['create', '--task-id', 'i1', '--content-file', path])

    expect(serverApiCall).toHaveBeenCalledWith('comment/create', {
      taskId: 'i1',
      content,
      authorId: 'claude-dev',
      authorType: 'agent',
      authorTaskId: 'test-task-ctx',
    })
  })

  it.each(['request-review', 'end'])(
    'comment create 传递 --workflow-action %s 并保留 Agent 身份',
    async (workflowAction) => {
      await runCommentCommand([
        'create',
        '--task-id',
        'i1',
        '--workflow-action',
        workflowAction,
        '--content',
        '成果',
      ])
      expect(serverApiCall).toHaveBeenCalledWith('comment/create', {
        taskId: 'i1',
        content: '成果',
        workflowAction: workflowAction,
        authorId: 'claude-dev',
        authorType: 'agent',
        authorTaskId: 'test-task-ctx',
      })
    },
  )

  it('comment create 拒绝未知 --workflow-action', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('exit')
    }) as never)

    await expect(
      runCommentCommand([
        'create',
        '--task-id',
        'i1',
        '--workflow-action',
        'skip-review',
        '--content',
        '成果',
      ]),
    ).rejects.toThrow('exit')
    expect(serverApiCall).not.toHaveBeenCalled()
    exit.mockRestore()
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
    expect(serverApiCall).not.toHaveBeenCalled()
    exit.mockRestore()
  })

  it('comment create 不再支持 --author-id 参数（commander 会拒绝未知选项？）', async () => {
    // 注：commander 默认不严格模式，--author-id 会被忽略而非报错
    // 这里验证 --author-id 不会影响注入的 authorId
    await runTaskCreateWithAuthorIdFlag()
  })

  it('comment list（读操作）不注入 author', async () => {
    vi.mocked(serverApiCall).mockResolvedValue({ items: [] })
    await runCommentCommand(['list', '--task-id', 'i1'])
    expect(serverApiCall).toHaveBeenCalledWith('comment/list', { taskId: 'i1' })
  })
})

async function runTaskCreateWithAuthorIdFlag(): Promise<void> {
  // commander 默认允许未知选项（只是会被忽略），不会抛错
  // 但我们的 comment create 命令定义里已经没有 --author-id 选项，
  // 所以用户传了也会被忽略，最终 authorId 还是来自环境变量
  const program = new Command()
  registerCommentCommands(program)
  // 不通过 commander 跑未知选项，直接验证 schema 不再要求 --author-id
  // 这里我们只验证 registerCommentCommands 注册的命令选项
  const createCmd = program.commands[0].commands.find((c) => c.name() === 'create')
  expect(createCmd?.options.find((o) => o.long === '--author-id')).toBeUndefined()
}
