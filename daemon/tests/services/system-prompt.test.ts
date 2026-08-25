import { describe, expect, it } from 'vitest'
import {
  type AgentContext,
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
      'task={{{TASK_ID}}}',
      'repo={{{REPO_CONTEXT}}}',
      'warning={{{REPO_PREPARATION_WARNING}}}',
      'memory={{{EFFECTIVE_MEMORY}}}',
    ].join('\n')

    expect(
      renderSystemPromptTemplate(template, {
        AGENT_IDENTITY: 'Agent <admin>',
        TASK_ID: '101',
        REPO_CONTEXT: '**Repo**',
        REPO_PREPARATION_WARNING: '<warning>',
        EFFECTIVE_MEMORY: '<memory>{{EXAMPLE}}</memory>',
      }),
    ).toBe(
      [
        'identity=Agent <admin>',
        'task=101',
        'repo=**Repo**',
        'warning=<warning>',
        'memory=<memory>{{EXAMPLE}}</memory>',
      ].join('\n'),
    )
  })

  it('renders runtime identity, task, repo, warning, and memory values', () => {
    const result = buildSystemPrompt({
      ...baseContext,
      agent: { ...baseContext.agent, description: 'for <template> testing' },
      repoPreparationWarning: '代码库准备失败，当前目录可能不是最新内容。',
      agentMemory: '<agent_memory><memory id="7">stable {{EXAMPLE}}</memory></agent_memory>',
    })

    expect(result).toContain('Test Agent（ID: 529838），for <template> testing')
    expect(result).toContain('任务 #101')
    expect(result).toContain('323794')
    expect(result).toContain('代码库准备失败，当前目录可能不是最新内容。')
    expect(result).toContain(
      '<agent_memory><memory id="7">stable {{EXAMPLE}}</memory></agent_memory>',
    )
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
})
