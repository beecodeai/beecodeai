import { readFileSync } from 'node:fs'
import Mustache from 'mustache'

const promptTemplate =
  typeof Bun === 'undefined'
    ? readFileSync(new URL('./system-prompt.md', import.meta.url), 'utf8')
    : (await import('./system-prompt.md', { with: { type: 'text' } })).default

/** Execution context materialized by Server for one local Runtime. */
export interface AgentContext {
  agent: { id: number; name: string; description: string }
  repo: {
    id: number
    repoType: string
    gitUrl: string | null
    branch: string
    description: string | null
    subdirectory: string | null
    localPath: string | null
  }
  taskId: number
  agentMemory?: string
  repoPreparationWarning?: string
}

export interface SystemPromptVariables {
  AGENT_IDENTITY: string
  REPO_CONTEXT: string
  EFFECTIVE_MEMORY: string
}

export function renderSystemPromptTemplate(
  template: string,
  variables: SystemPromptVariables,
): string {
  return Mustache.render(template, variables)
}

export function buildRepoContext(repo: AgentContext['repo'], preparationWarning?: string): string {
  const repoDescLine = repo.description ? `- **描述**: ${repo.description}` : ''
  const preparationWarningLine = preparationWarning ? `- **准备状态**: ${preparationWarning}` : ''
  if (repo.repoType === 'local_path') {
    return `- **Repo ID**: ${repo.id}
- **代码来源**: 本地路径
- **本地路径**: ${repo.localPath || '(未配置)'}
- **工作方式**: Runtime 从当前 Task/Agent 工作目录启动；需要操作上述代码时，请自行切换到该路径。该路径不由 BeeCodeAI 创建或清理。
${repoDescLine}
${preparationWarningLine}`
  }
  if (repo.repoType === 'empty' || repo.repoType === 'systemTest') {
    return `- **Repo ID**: ${repo.id}
- **代码来源**: 无（临时目录）
- **工作方式**: 当前 Task/Agent 工作目录是临时工作区，没有自动克隆的代码库；请直接在当前目录工作。
${repoDescLine}
${preparationWarningLine}`
  }
  const subdirLine = repo.subdirectory
    ? `- **建议工作子目录**: ${repo.subdirectory}\n- **进入方式**: 如本次任务涉及该子目录，请自行进入。\n`
    : ''
  return `- **Repo ID**: ${repo.id}
- **代码来源**: Git 仓库
- **Git URL**: ${repo.gitUrl || '(未配置)'}
- **默认分支**: ${repo.branch}
- **工作方式**: 代码已准备在当前 Task/Agent 工作目录，Runtime 从仓库根目录启动。
${repoDescLine}
${subdirLine}${preparationWarningLine ? `${preparationWarningLine}\n` : ''}`
}

/** Build the static prompt template with the current Agent/Task/Repo context. */
export function buildSystemPrompt(context: AgentContext): string {
  const descPart = context.agent.description ? `，${context.agent.description}` : ''
  const memory = context.agentMemory || '当前没有可注入的 Effective Memory。'
  return renderSystemPromptTemplate(promptTemplate, {
    AGENT_IDENTITY: `你是 ${context.agent.name}（ID: ${context.agent.id}）${descPart}，当前在任务 #${context.taskId} 的 Agent 分身。`,
    REPO_CONTEXT: buildRepoContext(context.repo, context.repoPreparationWarning),
    EFFECTIVE_MEMORY: memory,
  })
}
