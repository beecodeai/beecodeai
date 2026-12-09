/**
 * 执行工作目录与引用库。
 *
 * prepareExecutionWorkdir 保证本机工作目录就绪（git 库 clone、失败保留 warning 供会话消息展示）；
 * materializeRepoUse 按需克隆单个引用库；format* 只做引用库节点格式化，启动时不做任何物化。
 */

import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'

import { RpcError } from '../errors'
import {
  formatReferencedRepoContext,
  formatReferencedRepoError,
} from '../services/event-delivery-context'
import { cloneFailureReason } from '../services/git-command'
import { taskReferencedRepoDir, taskReferencedReposDir, taskWorkdir } from '../services/task-paths'
import { cloneRepo, prepareWorkdir, prepareWorkdirForAgent } from '../services/workdir'
import { isGitLike } from '../utils/repo-type'
import { materializeResource, ResourceMaterializationError } from './resource-materialization'
import type { SessionServerClient } from './server-client'
import type { RepoUseParams, RepoUseResult } from './session-manager-contract'

type ExecutionContext = Awaited<ReturnType<SessionServerClient['getExecutionContext']>>
type ReferencedRepo = ExecutionContext['referencedRepos'][number]

export async function prepareExecutionWorkdir(
  context: Awaited<ReturnType<SessionServerClient['getExecutionContext']>>,
  prepareManagedRoot: typeof prepareWorkdir = prepareWorkdir,
  prepareRepository: typeof prepareWorkdirForAgent = prepareWorkdirForAgent,
): Promise<{ path: string; warning?: string }> {
  const expectedRoot = taskWorkdir(context.task.id, context.agent.id)
  const preparedRoot = await prepareManagedRoot(context.agent.id, context.task.id)
  if (preparedRoot !== expectedRoot) throw new Error('Managed workdir root mismatch')
  const repo = context.repo
  if (!isGitLike(repo.repoType)) return { path: preparedRoot }
  if (!repo.gitUrl || !repo.branch)
    return {
      path: preparedRoot,
      warning: '代码库配置无效，当前工作目录可能是已有旧内容或空白目录。',
    }
  const gitUrl = repo.gitUrl
  const branch = repo.branch
  // 真实原因要在最后一次尝试后仍然可用，materializeResource 只回 reason 枚举，所以在这里接住。
  let failureReason = ''
  const prepared = await materializeResource(async () => {
    const errors = await prepareRepository(preparedRoot, {
      id: repo.id,
      gitUrl,
      branch,
      allowInitScript: repo.allowInitScript,
      workdirCacheJson: repo.workdirCacheJson,
    })
    if (errors.length > 0) {
      failureReason = cloneFailureReason(errors[0] ?? '')
      throw new ResourceMaterializationError('network', true)
    }
  })
  if (prepared.status === 'failed') {
    await rm(`${preparedRoot}.tmp`, { recursive: true, force: true })
    return { path: preparedRoot, warning: repoPreparationWarning(failureReason) }
  }
  return { path: preparedRoot }
}

export function repoPreparationWarning(reason: string): string {
  const cause = reason.trim() || '未知错误'
  return `代码库未就绪（原因：${cause}），当前工作目录可能是空白或旧内容；具体错误见接入器日志。`
}

export function resolveManagedWorkdirBinding(
  taskId: number,
  agentId: number,
): {
  referencePath: string
  managedRoot?: string
} {
  const textualRoot = taskWorkdir(taskId, agentId)
  if (!existsSync(textualRoot)) return { referencePath: textualRoot, managedRoot: textualRoot }
  const managedRoot = realpathSync(textualRoot)
  return { referencePath: managedRoot, managedRoot }
}

function formatRepoNode(repo: ReferencedRepo, path: string): string {
  return formatReferencedRepoContext({
    repo: {
      id: repo.id,
      gitUrl: repo.gitUrl,
      branch: repo.branch,
      description: repo.description,
    },
    path,
  })
}

export function formatReferencedRepoNodes(context: ExecutionContext): Map<number, string> {
  const nodes = new Map<number, string>()
  for (const repo of context.referencedRepos) {
    if (repo.id === context.repo?.id) continue
    nodes.set(repo.id, formatReferencedRepoNode(repo))
  }
  return nodes
}

export function formatReferencedRepoNode(repo: ReferencedRepo): string {
  if (repo.repoType === 'empty') return formatReferencedRepoError(repo.id, '没有可读取的代码')
  if (repo.repoType === 'local_path') {
    if (!repo.localPath) return formatReferencedRepoError(repo.id, '代码库配置无效')
    return formatRepoNode(repo, repo.localPath)
  }
  if (!isGitLike(repo.repoType) || !repo.gitUrl || !repo.branch)
    return formatReferencedRepoError(repo.id, '代码库配置无效')
  return formatReferencedRepoContext({
    repo: {
      id: repo.id,
      gitUrl: repo.gitUrl,
      branch: repo.branch,
      description: repo.description,
    },
  })
}

export async function materializeRepoUse(
  taskId: number,
  params: RepoUseParams,
  computerId: number | null,
): Promise<RepoUseResult> {
  if (params.repoType === 'empty') throw new RpcError('InvalidParams', '没有可读取的代码')
  if (params.repoType === 'local_path') {
    if (!params.localPath) throw new RpcError('InvalidParams', '代码库配置无效')
    if (computerId === null || params.computerId !== computerId)
      throw new RpcError('PermissionDenied', '该代码库绑定在其他电脑上，不能在本机取用')
    return { repoId: params.repoId, name: params.name, path: params.localPath }
  }
  if (!isGitLike(params.repoType) || !params.gitUrl || !params.branch)
    throw new RpcError('InvalidParams', '代码库配置无效')
  const target = taskReferencedRepoDir(taskId, params.repoId)
  mkdirSync(taskReferencedReposDir(taskId), { recursive: true })
  const error = await cloneRepo(target, {
    id: params.repoId,
    gitUrl: params.gitUrl,
    branch: params.branch,
    allowInitScript: false,
    workdirCacheJson: null,
  })
  if (error || !existsSync(target))
    // 用户要能据此行动：去掉 "failed with exit code N:" 这类原文前缀，只留原因。
    throw new RpcError(
      'RepoUseFailed',
      `代码库物化失败：${error ? cloneFailureReason(error) : '克隆后目录不存在'}`,
    )
  return { repoId: params.repoId, name: params.name, path: realpathSync(target) }
}
