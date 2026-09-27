import { describe, expect, it } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events'
import type { AgentConfig } from '@/services/agent-store'
import {
  agentsAffectedByProvider,
  computerImpact,
  credentialImpact,
  tasksAffectedByAgent,
  tasksAffectedByRepo,
} from '@/services/deletion-impact'
import type { RepoConfig } from '@/services/repo-store'

const agent = (overrides: Partial<AgentConfig> = {}): AgentConfig => ({
  id: 1,
  computerId: 10,
  memoryPoolId: null,
  name: 'Agent 1',
  providerId: 20,
  builtinModel: '',
  modelId: 'model',
  modelApi: 'openai.chat',
  reasoningEffort: null,
  description: '',
  runtimeType: 'codex',
  order: null,
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

const repo = (overrides: Partial<RepoConfig> = {}): RepoConfig => ({
  id: 30,
  name: 'Repo 30',
  repoType: 'git',
  computerId: 10,
  gitUrl: 'git:x',
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
  allowInitScript: false,
  initSh: null,
  workdirCacheJson: null,
  initSource: 'repo_file',
  workdirCacheSource: 'repo_file',
  credentialIds: [40],
  visibility: 'internal',
  canGovern: false,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  ...overrides,
})

const task = (overrides: Partial<TaskConfig> = {}): TaskConfig => ({
  id: 50,
  repoId: 30,
  title: 'Task 50',
  description: '',
  status: 'open',
  agentIds: [1],
  pausedAgentIds: [],
  executorAgentId: 1,
  reviewerAgentId: 1,
  workflowStage: 'developing',
  privilegedMode: false,
  lastEventId: null,
  parentTaskId: null,
  parentTitle: null,
  relatedIds: [],
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  isRecurring: true,
  isPinned: false,
  recurrenceRule: 'FREQ=DAILY',
  dtstart: 1,
  lastTriggeredAt: null,
  recurringAgentIds: [1],
  nextRunAt: 2,
  credentialIds: [40],
  autoFollowUpEnabled: false,
  autoFollowUpLastActivityAt: null,
  ...overrides,
})

describe('deletion impact projections', () => {
  it('lists active objects and always excludes closed Tasks and deleted Repos', () => {
    const tasks = [task(), task({ id: 51, title: 'Closed', status: 'closed' })]
    const agents = [agent(), agent({ id: 2, name: 'Agent 2', providerId: null })]
    const repos = [
      repo(),
      repo({ id: 31, name: 'Deleted', deletedAt: 2 }),
      repo({ id: 32, name: 'Other', computerId: 11, credentialIds: [40] }),
    ]

    expect(tasksAffectedByAgent(1, tasks)).toEqual([
      { id: 50, name: 'Task 50', note: '删除后停止重复运行' },
    ])
    expect(agentsAffectedByProvider(20, agents)).toEqual([{ id: 1, name: 'Agent 1' }])
    expect(credentialImpact(40, 30, repos, tasks)).toEqual({
      owner: [{ id: 30, name: 'Repo 30' }],
      tasks: [{ id: 50, name: 'Task 50' }],
    })
    expect(tasksAffectedByRepo(30, tasks)).toEqual([{ id: 50, name: 'Task 50' }])
    expect(computerImpact(10, agents, repos, tasks)).toEqual({
      agents: [
        { id: 1, name: 'Agent 1' },
        { id: 2, name: 'Agent 2' },
      ],
      repos: [{ id: 30, name: 'Repo 30' }],
      tasks: [{ id: 50, name: 'Task 50', note: '删除后停止重复运行' }],
    })
  })

  it('only marks a Computer task when every recurring Agent will be deleted', () => {
    const agents = [agent(), agent({ id: 2, name: 'Other computer Agent', computerId: 11 })]
    const tasks = [task({ recurringAgentIds: [1, 2] })]

    expect(computerImpact(10, agents, [], tasks).tasks).toEqual([
      { id: 50, name: 'Task 50', note: undefined },
    ])
  })
})
