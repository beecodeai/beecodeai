/**
 * task-paths — task 数据根路径的单一真相源
 *
 * 目录结构：
 *   {beecodeaiDir}/tasks/{taskId}/
 *     workdirs/{agentId}/               daemon 管的 git/test clone workdir
 *     sessions/                         session 消息 store（Part 2 实现，本模块仅给路径）
 *     credentials/{credentialId}.env   task 共享凭证 env
 *
 * 设计要点：
 * - 「段位顺序」只活在本文件：正向构造（taskWorkdir 等）与反向解析（parseTaskWorkdirCwd）
 *   共用同一套常量，杜绝写入端 / CLI 读取端漂移。
 * - 安全闸门：所有 id 经 assertSafeId 校验（非空、无路径分隔符、无 . / .. 段），
 *   拒绝任何可能逃逸出 tasks 根的输入。这是 TTL rm -rf 的第一道防线。
 */
import { join, sep } from 'node:path'
import { getBeecodeaiDir } from '../env-config'

/** tasks 根目录名（集合用复数） */
const TASKS_DIR = 'tasks'
/** workdir 集合目录名 */
const WORKDIRS_DIR = 'workdirs'
/** session store 目录名 */
const SESSIONS_DIR = 'sessions'
/** 凭证目录名（集合用复数） */
const CREDENTIALS_DIR = 'credentials'
/** 引用代码库目录名 */
const REFERENCED_REPOS_DIR = 'referenced-repos'

/**
 * 校验 id 安全：非空、不含路径分隔符、不是 . 或 .. 段。
 *
 * 用于 taskId / agentId / credentialId，防止拼接后逃逸出预期目录。
 *
 * @throws {Error} id 非法时抛出
 */
function assertSafeId(id: string, kind: string): void {
  if (!id || id.trim() === '') {
    throw new Error(`${kind} 不能为空`)
  }
  if (id.includes('/') || id.includes('\\')) {
    throw new Error(`${kind} 不能包含路径分隔符: ${id}`)
  }
  if (id === '.' || id === '..') {
    throw new Error(`${kind} 不能是 "." 或 ".."：${id}`)
  }
}

/** tasks 根目录：{beecodeaiDir}/tasks */
export function tasksRoot(): string {
  return join(getBeecodeaiDir(), TASKS_DIR)
}

/** 单个 task 的数据根：{beecodeaiDir}/tasks/{taskId} */
export function taskRoot(taskId: string): string {
  assertSafeId(taskId, 'taskId')
  return join(tasksRoot(), taskId)
}

/** agent 的 clone workdir：{beecodeaiDir}/tasks/{taskId}/workdirs/{agentId} */
export function taskWorkdir(taskId: string, agentId: string): string {
  assertSafeId(taskId, 'taskId')
  assertSafeId(agentId, 'agentId')
  return join(tasksRoot(), taskId, WORKDIRS_DIR, agentId)
}

/** task 的 session store 目录：{beecodeaiDir}/tasks/{taskId}/sessions */
export function taskSessionsDir(taskId: string): string {
  assertSafeId(taskId, 'taskId')
  return join(tasksRoot(), taskId, SESSIONS_DIR)
}

/** Session 私有 guard wrapper 目录。随 task 数据统一清理。 */
export function taskSessionWrappersDir(taskId: string, sessionId: string): string {
  assertSafeId(sessionId, 'sessionId')
  return join(taskSessionsDir(taskId), sessionId, 'wrappers')
}

/** task 的凭证目录：{beecodeaiDir}/tasks/{taskId}/credentials */
export function taskCredentialsDir(taskId: string): string {
  assertSafeId(taskId, 'taskId')
  return join(tasksRoot(), taskId, CREDENTIALS_DIR)
}

/** 单个凭证 env 文件：{beecodeaiDir}/tasks/{taskId}/credentials/{id}.env */
export function taskCredentialEnv(taskId: string, credentialId: string): string {
  assertSafeId(taskId, 'taskId')
  assertSafeId(credentialId, 'credentialId')
  return join(taskCredentialsDir(taskId), `${credentialId}.env`)
}

/** 单个凭证文件集合目录：{beecodeaiDir}/tasks/{taskId}/credentials/{id} */
export function taskCredentialDir(taskId: string, credentialId: string): string {
  assertSafeId(taskId, 'taskId')
  assertSafeId(credentialId, 'credentialId')
  return join(taskCredentialsDir(taskId), credentialId)
}

/** 单个凭证文件：{beecodeaiDir}/tasks/{taskId}/credentials/{id}/{filename} */
export function taskCredentialFile(taskId: string, credentialId: string, filename: string): string {
  return join(taskCredentialDir(taskId, credentialId), filename)
}

/** 引用代码库目录：{beecodeaiDir}/tasks/{taskId}/referenced-repos */
export function taskReferencedReposDir(taskId: string): string {
  assertSafeId(taskId, 'taskId')
  return join(tasksRoot(), taskId, REFERENCED_REPOS_DIR)
}

/** 单个引用代码库目录：{beecodeaiDir}/tasks/{taskId}/referenced-repos/{repoId} */
export function taskReferencedRepoDir(taskId: string, repoId: string): string {
  assertSafeId(taskId, 'taskId')
  assertSafeId(repoId, 'repoId')
  return join(taskReferencedReposDir(taskId), repoId)
}

/**
 * 从 CWD 反向解析 task/agent 身份。
 *
 * 只认完整的 workdir 形态 `{beecodeaiDir}/tasks/{taskId}/workdirs/{agentId}[/...]`；
 * credentials / sessions 等其他子路径返回 null，不会被误判为 agent workdir。
 *
 * @param cwd 待解析的绝对路径
 * @returns {taskId, agentId}，不匹配时返回 null
 */
export function parseTaskWorkdirCwd(cwd: string): { taskId: string; agentId: string } | null {
  const root = tasksRoot()
  if (!cwd.startsWith(root + sep)) return null

  const parts = cwd.slice(root.length + 1).split(sep)
  // 期望：[taskId, 'workdirs', agentId, ...]
  if (parts.length < 3) return null
  const [taskId, workdirsSeg, agentId] = parts
  if (workdirsSeg !== WORKDIRS_DIR) return null
  if (!taskId || !agentId) return null

  return { taskId, agentId }
}
