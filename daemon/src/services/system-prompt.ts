import Mustache from 'mustache'
import promptTemplate from './system-prompt.md' with { type: 'text' }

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
  TASK_ID: string
  REPO_CONTEXT: string
  REPO_PREPARATION_WARNING: string
  EFFECTIVE_MEMORY: string
}

export function renderSystemPromptTemplate(
  template: string,
  variables: SystemPromptVariables,
): string {
  return Mustache.render(template, variables)
}

function buildRepoContext(repo: AgentContext['repo']): string {
  const repoDescLine = repo.description ? `- **描述**: ${repo.description}` : ''
  if (repo.repoType === 'local_path') {
    return `- **Repo ID**: ${repo.id}
- **Repo 类型**: 固定路径
- **工作目录**: ${repo.localPath || '(未配置)'}
${repoDescLine}`
  }
  if (repo.repoType === 'test') {
    return `- **Repo ID**: ${repo.id}
- **Repo 类型**: 系统自检
- **工作目录**: 自检空工作目录（自动创建，跳过 clone/init）
${repoDescLine}`
  }
  const subdirLine = repo.subdirectory
    ? `- **工作子目录**: ${repo.subdirectory}\n- **主工作目录已自动设为**: 仓库根目录下的 \`${repo.subdirectory}/\` 子目录\n`
    : ''
  return `- **Repo ID**: ${repo.id}
- **Git URL**: ${repo.gitUrl || '(未配置)'}
- **默认分支**: ${repo.branch}
${repoDescLine}
${subdirLine}`
}

/** Build the static prompt template with the current Agent/Task/Repo context. */
export function buildSystemPrompt(context: AgentContext): string {
  const descPart = context.agent.description ? `，${context.agent.description}` : ''
  const repoWarning = context.repoPreparationWarning
    ? `- **准备状态**: ${context.repoPreparationWarning}`
    : ''
  const memory = context.agentMemory || '当前没有可注入的 Effective Memory。'
  return renderSystemPromptTemplate(promptTemplate, {
    AGENT_IDENTITY: `你是 ${context.agent.name}（ID: ${context.agent.id}）${descPart}，当前在任务 #${context.taskId} 的 Agent 分身。你的会话历史、临时状态和工作目录只属于当前任务；长期 Memory 属于 Agent，可由新 Session 继承。评论是跨任务沟通通道，你可以去其他任务发评论。`,
    TASK_ID: String(context.taskId),
    REPO_CONTEXT: buildRepoContext(context.repo),
    REPO_PREPARATION_WARNING: repoWarning,
    EFFECTIVE_MEMORY: memory,
  })
}
