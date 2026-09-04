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
      agentMemory: '<memory_scope><memory id="7">stable {{EXAMPLE}}</memory></memory_scope>',
    })

    expect(result).toContain('Test Agent（ID: 529838），for <template> testing')
    expect(result).toContain('323794')
    expect(result).toContain(
      '<memory_scope><memory id="7">stable {{EXAMPLE}}</memory></memory_scope>',
    )
  })

  it('puts repository preparation status in the repository context', () => {
    const result = buildRepoContext(baseContext.repo, '代码库准备失败，当前目录可能不是最新内容。')

    expect(result).toContain('- **准备状态**: 代码库准备失败，当前目录可能不是最新内容。')
  })

  it('keeps repo-specific context for local and test repositories', () => {
    const localResult = buildSystemPrompt({
      ...baseContext,
      repo: {
        ...baseContext.repo,
        repoType: 'local_path',
        gitUrl: null,
        localPath: '/work/repo',
      },
    })
    expect(localResult).toContain('固定路径')
    expect(localResult).toContain('/work/repo')
    expect(localResult).not.toContain('git@github.com:user/myrepo.git')

    const testResult = buildSystemPrompt({
      ...baseContext,
      repo: {
        ...baseContext.repo,
        repoType: 'test',
        gitUrl: null,
      },
    })
    expect(testResult).toContain('系统自检')
    expect(testResult).toContain('跳过 clone/init')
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
