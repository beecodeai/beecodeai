import { describe, expect, it } from 'vitest'
import {
  type AgentContext,
  buildRepoContext,
  buildSystemPrompt,
  renderSystemPromptTemplate,
} from '../../src/services/system-prompt'

const baseContext: AgentContext = {
  agent: { id: 529838, name: 'Test Agent', description: 'for testing' },
  repo: {
    id: 323794,
    repoType: 'git',
    gitUrl: 'git@github.com:user/myrepo.git',
    branch: 'main',
    description: 'My test repository',
    subdirectory: null,
    localPath: null,
  },
  taskId: 101,
}

describe('buildSystemPrompt', () => {
  it('renders every dynamic field once without escaping or reinterpreting values', () => {
    const template = [
      'identity={{{AGENT_IDENTITY}}}',
      'repo={{{REPO_CONTEXT}}}',
      'memory={{{EFFECTIVE_MEMORY}}}',
    ].join('\n')

    expect(
      renderSystemPromptTemplate(template, {
        AGENT_IDENTITY: 'Agent <admin>',
        REPO_CONTEXT: '**Repo** <warning>',
        EFFECTIVE_MEMORY: '<memory>{{EXAMPLE}}</memory>',
      }),
    ).toBe(
      [
        'identity=Agent <admin>',
        'repo=**Repo** <warning>',
        'memory=<memory>{{EXAMPLE}}</memory>',
      ].join('\n'),
    )
  })

  it('renders runtime identity, repo, and memory values', () => {
    const result = buildSystemPrompt({
      ...baseContext,
      agent: { ...baseContext.agent, description: 'for <template> testing' },
      repoPreparationWarning: '代码库准备失败，当前目录可能不是最新内容。',
      agentMemory: '<agent_memory><memory id="7">stable {{EXAMPLE}}</memory></agent_memory>',
    })

    expect(result).toContain('Test Agent（ID: 529838），for <template> testing')
    expect(result).toContain('323794')
    expect(result).toContain(
      '<agent_memory><memory id="7">stable {{EXAMPLE}}</memory></agent_memory>',
    )
  })

  it('puts repository preparation status in the repository context', () => {
    const result = buildRepoContext(baseContext.repo, '代码库准备失败，当前目录可能不是最新内容。')

    expect(result).toContain('- **准备状态**: 代码库准备失败，当前目录可能不是最新内容。')
  })

  it('keeps local path as an instruction while Runtime starts from the Task/Agent workdir', () => {
    const localResult = buildSystemPrompt({
      ...baseContext,
      repo: {
        ...baseContext.repo,
        repoType: 'local_path',
        gitUrl: null,
        localPath: '/work/repo',
      },
    })
    expect(localResult).toContain('代码来源**: 本地路径')
    expect(localResult).toContain('本地路径**: /work/repo')
    expect(localResult).toContain('Runtime 从当前 Task/Agent 工作目录启动')
    expect(localResult).toContain('请自行切换到该路径')
    expect(localResult).not.toContain('工作目录**: /work/repo')
    expect(localResult).not.toContain('git@github.com:user/myrepo.git')
  })

  it('renders empty and systemTest repositories identically without exposing self-test details', () => {
    const emptyResult = buildSystemPrompt({
      ...baseContext,
      repo: { ...baseContext.repo, repoType: 'empty', gitUrl: null },
    })
    const systemTestResult = buildSystemPrompt({
      ...baseContext,
      repo: {
        ...baseContext.repo,
        repoType: 'systemTest',
        gitUrl: null,
      },
    })
    expect(systemTestResult).toBe(emptyResult)
    expect(systemTestResult).toContain('代码来源**: 无（临时目录）')
    expect(systemTestResult).toContain('请直接在当前目录工作')
    expect(systemTestResult).not.toContain('系统自检')
  })

  it('keeps Git URL and branch while subdirectory is only an instruction', () => {
    const result = buildRepoContext({ ...baseContext.repo, subdirectory: 'daemon/' })
    expect(result).toContain('代码来源**: Git 仓库')
    expect(result).toContain('Git URL**: git@github.com:user/myrepo.git')
    expect(result).toContain('默认分支**: main')
    expect(result).toContain('建议工作子目录**: daemon/')
    expect(result).toContain('Runtime 从仓库根目录启动')
    expect(result).toContain('请自行进入')
    expect(result).not.toContain('主工作目录已自动设为')
  })

  it('describes proposal collaboration inside the five-stage workflow', () => {
    const result = buildSystemPrompt(baseContext)

    expect(result).toContain(
      'discussing(讨论) → developing(实施) → reviewing(审查) → acceptance(验收) → done(完成)',
    )
    expect(result).not.toContain('discussing → proposed')
    expect(result).not.toContain('`propose`')
    expect(result).toContain('方向明确后，Executor 整理推荐方案')
    expect(result).toContain('TL;DR')
    expect(result).toContain('提案必须详细周全')
    expect(result).toContain('最小有效/KISS 约束的是方案设计，不是提案文档的内容完整度')
    expect(result).toContain('提案文档以附件交付')
    expect(result).toContain('Boss 执行 `approve-proposal` 后进入 developing')
    expect(result).toContain('此前不得进行实现性改动')
    expect(result).toContain('进入 developing 后')
    expect(result).not.toContain('当 Boss 明确说"开始实施"')
  })
})
