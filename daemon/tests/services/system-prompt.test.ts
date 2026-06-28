/**
 * services/system-prompt.ts — buildSystemPrompt 单元测试
 *
 * 验证系统提示构建逻辑：
 *  - Agent 身份信息注入（display_name、id、description）
 *  - Repo 信息注入（id、git_url、branch、description）
 *  - description 为空时的格式处理
 *
 * 注意：Task 信息已移至首次提示词，此处不测试。
 */

import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../../src/services/system-prompt'

describe('buildSystemPrompt', () => {
  const baseContext = {
    agent: {
      id: 'test-agent',
      display_name: 'Test Agent',
      description: 'A test agent for unit testing',
    },
    repo: {
      id: 'myrepo',
      git_url: 'git@github.com:user/myrepo.git',
      branch: 'main',
      description: 'My test repository',
    },
  }

  describe('核心约束', () => {
    it('以核心约束段开头', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result.startsWith('## 核心约束')).toBe(true)
    })

    it('明确禁止文字输出', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('禁止将文字输出作为回复方式')
      expect(result).toContain('beecodeai comment create')
    })
  })

  describe('Agent 身份信息', () => {
    it('包含 Agent display_name 和 id', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('Test Agent')
      expect(result).toContain('test-agent')
    })

    it('包含 Agent description', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('A test agent for unit testing')
    })

    it('description 为空时不显示孤立的逗号和句号', () => {
      const context = {
        ...baseContext,
        agent: { ...baseContext.agent, description: '' },
      }
      const result = buildSystemPrompt(context)
      // 不应该包含 "，。" 这样的孤立标点
      expect(result).not.toContain('，。')
      expect(result).toContain('Test Agent（ID: test-agent）')
    })
  })

  describe('Repo 信息', () => {
    it('包含 Repo ID', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('myrepo')
    })

    it('包含 Git URL', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('git@github.com:user/myrepo.git')
    })

    it('包含默认分支', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('main')
    })

    it('包含 Repo 描述', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('My test repository')
    })

    it('git_url 为空时显示 (未配置)', () => {
      const context = {
        ...baseContext,
        repo: { ...baseContext.repo, git_url: null },
      }
      const result = buildSystemPrompt(context)
      expect(result).toContain('(未配置)')
    })

    it('description 为空时不显示描述行', () => {
      const context = {
        ...baseContext,
        repo: { ...baseContext.repo, description: null },
      }
      const result = buildSystemPrompt(context)
      // 只检查 repo 描述行不出现；CLI 文档里的 --description "描述" 不算
      expect(result).not.toContain('**描述**:')
    })
  })

  describe('CLI 命令参考', () => {
    it('包含任务管理命令', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai task get')
      expect(result).toContain('beecodeai task update-stage')
    })

    it('包含评论命令', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai comment create')
      expect(result).toContain('beecodeai comment list')
    })

    it('包含上传命令', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('beecodeai upload')
    })
  })

  describe('工作流程', () => {
    it('包含工作流程约定', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('## 任务执行流程')
      expect(result).toContain('在评论中报告完成情况')
    })

    it('包含任务评论沟通机制', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('## 任务评论沟通机制')
      expect(result).toContain('必须通过任务评论进行所有沟通')
    })
  })

  describe('评论引用规则', () => {
    it('包含评论引用规则部分', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('## 评论引用规则')
    })

    it('包含 Agent 引用格式', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('[@agent_id](mention://agent/agent_id)')
    })

    it('包含任务引用格式', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('[#task_id](mention://task/task_id)')
    })

    it('包含 @ 指令说明', () => {
      const result = buildSystemPrompt(baseContext)
      expect(result).toContain('当你收到 @ 你的指令时')
      expect(result).toContain('当你看到 @ 其他 Agent 的指令时')
      expect(result).toContain('不应该抢话')
    })
  })
})
