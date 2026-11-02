import { describe, expect, it } from 'vitest'
import { buildRepoContext, type FirstPromptRepo } from '../../src/services/event-first-prompt'
import { buildSystemPrompt } from '../../src/services/system-prompt'

const TEAM = { id: 1, name: '测试团队', description: null }
const baseRepo: FirstPromptRepo = {
  id: 323794,
  name: 'myrepo',
  repoType: 'git',
  gitUrl: 'git@github.com:user/myrepo.git',
  branch: 'main',
  description: 'My test repository',
  subdirectory: null,
  localPath: null,
}

// buildSystemPrompt() 返回跨所有 Runtime 共用的固定系统提示词文本（无动态变量、无模板占位符）。
// Agent 身份、记忆、代码库由首条用户提示词注入，不在其中。
// 这里只守卫两件事：固定文本约束成立、关键章节仍在；不逐句断言提示词内容——
// 否则测试会变成提示词的副本，规则一改就要同步改测试，还会掩盖真正的结构变化。
describe('buildSystemPrompt', () => {
  it('固定文本：无模板变量，身份/记忆/代码库不在其中', () => {
    const result = buildSystemPrompt()

    expect(result).toContain('# BeeCodeAI 系统规则')
    expect(result).not.toContain('{{')
    expect(result).not.toContain('## 你的记忆')
    expect(result).not.toContain('## 你的身份')
    expect(result).not.toContain('## 代码库\n')
  })

  it('关键章节在位', () => {
    const result = buildSystemPrompt()

    for (const section of [
      '## 任务隔离与 Agent 分身',
      '## 任务评论与协作',
      '## 任务阶段和流程',
      '## 大型任务规划与拆分',
      '## 工程判断标准',
    ]) {
      expect(result).toContain(section)
    }
  })
})

describe('buildRepoContext', () => {
  it('puts repository preparation status in the repository context', () => {
    const result = buildRepoContext(baseRepo, TEAM, '代码库准备失败，当前目录可能不是最新内容。')

    expect(result).toContain('- **准备状态**: 代码库准备失败，当前目录可能不是最新内容。')
  })

  it('preparation failure does not claim the code is ready', () => {
    const result = buildRepoContext(baseRepo, TEAM, '代码库克隆失败。')

    expect(result).not.toContain('代码已准备在当前 Task/Agent 工作目录')
    expect(result).toContain(
      '- **工作方式**: 代码库未就绪，当前工作目录可能是空白或旧内容；请先确认，并向用户说明原因并给出修复指引，再操作。',
    )
  })

  it('successful preparation still claims the code is ready', () => {
    const result = buildRepoContext(baseRepo, TEAM)

    expect(result).toContain(
      '- **工作方式**: 代码已准备在当前 Task/Agent 工作目录，Runtime 从仓库根目录启动。',
    )
    expect(result).not.toContain('准备状态')
  })

  it('keeps local path as an instruction while Runtime starts from the Task/Agent workdir', () => {
    const result = buildRepoContext(
      {
        ...baseRepo,
        repoType: 'local_path',
        gitUrl: null,
        localPath: '/work/repo',
      },
      TEAM,
    )
    expect(result).toContain('代码来源**: 本地路径')
    expect(result).toContain('本地路径**: /work/repo')
    expect(result).toContain('Runtime 从当前 Task/Agent 工作目录启动')
    expect(result).toContain('请自行切换到该路径')
    expect(result).not.toContain('工作目录**: /work/repo')
    expect(result).not.toContain('git@github.com:user/myrepo.git')
  })

  it('renders an empty Task as team + temporary workspace', () => {
    const result = buildRepoContext({ ...baseRepo, repoType: 'empty' }, TEAM)
    expect(result).toContain('- **团队**: [测试团队](mention://team/1)')
    expect(result).toContain('代码来源**: 无（临时目录）')
    expect(result).toContain('请直接在当前目录工作')
    expect(result).not.toContain('系统自检')
  })

  it('treats builtin_gitea as a Git repository, not a local path', () => {
    const result = buildRepoContext(
      {
        ...baseRepo,
        repoType: 'builtin_gitea',
        gitUrl: 'https://gitea.test/beecodeai/repo-323794.git',
      },
      TEAM,
    )
    expect(result).toContain('代码来源**: Git 仓库')
    expect(result).toContain('Git URL**: https://gitea.test/beecodeai/repo-323794.git')
    expect(result).toContain('默认分支**: main')
    expect(result).toContain('Runtime 从仓库根目录启动')
    expect(result).not.toContain('代码来源**: 本地路径')
  })

  it('keeps Git URL and branch while subdirectory is only an instruction', () => {
    const result = buildRepoContext({ ...baseRepo, subdirectory: 'daemon/' }, TEAM)
    expect(result).toContain('代码来源**: Git 仓库')
    expect(result).toContain('Git URL**: git@github.com:user/myrepo.git')
    expect(result).toContain('默认分支**: main')
    expect(result).toContain('建议工作子目录**: daemon/')
    expect(result).toContain('Runtime 从仓库根目录启动')
    expect(result).toContain('请自行进入')
    expect(result).not.toContain('主工作目录已自动设为')
  })
})
