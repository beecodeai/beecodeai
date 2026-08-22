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
 * - 路径段位顺序只活在本文件的正向构造函数中，避免调用方自行拼接。
 * - 安全闸门：所有 id 经 assertSafeId 校验（非空、无路径分隔符、无 . / .. 段），
 *   拒绝任何可能逃逸出 tasks 根的输入。这是 TTL rm -rf 的第一道防线。
 */
import { join } from 'node:path'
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
/** 长期附件的 Task 级物化目录名 */
const UPLOADS_DIR = 'uploads'

/**
 * 校验 id 安全：非空、不含路径分隔符、不是 . 或 .. 段。
 *
 * 用于 taskId / agentId / credentialId，防止拼接后逃逸出预期目录。
 *
 * @throws {Error} id 非法时抛出
 */
function idSegment(id: number, kind: string): string {
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error(`${kind} 必须是正整数`)
  return String(id)
}

/** tasks 根目录：{beecodeaiDir}/tasks */
export function tasksRoot(): string {
  return join(getBeecodeaiDir(), TASKS_DIR)
}

/** 单个 task 的数据根：{beecodeaiDir}/tasks/{taskId} */
function taskSegment(taskId: number): string {
  if (!Number.isSafeInteger(taskId) || taskId <= 0) throw new Error('taskId 必须是正整数')
  return String(taskId)
}

export function taskRoot(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId))
}

/** task 的全部 clone workdir 目录。 */
export function taskWorkdirsDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), WORKDIRS_DIR)
}

/** agent 的 clone workdir：{beecodeaiDir}/tasks/{taskId}/workdirs/{agentId} */
export function taskWorkdir(taskId: number, agentId: number): string {
  return join(taskWorkdirsDir(taskId), idSegment(agentId, 'agentId'))
}

/** task 的 session store 目录：{beecodeaiDir}/tasks/{taskId}/sessions */
export function taskSessionsDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), SESSIONS_DIR)
}

/** task 的长期附件物化目录：{beecodeaiDir}/tasks/{taskId}/uploads */
export function taskUploadsDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), UPLOADS_DIR)
}

/** Session 私有 guard wrapper 目录。随 task 数据统一清理。 */
export function taskSessionWrappersDir(taskId: number, sessionId: number): string {
  return join(taskSessionsDir(taskId), idSegment(sessionId, 'sessionId'), 'wrappers')
}

/** task 的凭证目录：{beecodeaiDir}/tasks/{taskId}/credentials */
export function taskCredentialsDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), CREDENTIALS_DIR)
}

/** 单个凭证 env 文件：{beecodeaiDir}/tasks/{taskId}/credentials/{id}.env */
export function taskCredentialEnv(taskId: number, credentialId: number): string {
  return join(taskCredentialsDir(taskId), `${idSegment(credentialId, 'credentialId')}.env`)
}

/** 单个凭证文件集合目录：{beecodeaiDir}/tasks/{taskId}/credentials/{id} */
export function taskCredentialDir(taskId: number, credentialId: number): string {
  return join(taskCredentialsDir(taskId), idSegment(credentialId, 'credentialId'))
}

/** 单个凭证文件：{beecodeaiDir}/tasks/{taskId}/credentials/{id}/{filename} */
export function taskCredentialFile(taskId: number, credentialId: number, filename: string): string {
  return join(taskCredentialDir(taskId, credentialId), filename)
}

/** 引用代码库目录：{beecodeaiDir}/tasks/{taskId}/referenced-repos */
export function taskReferencedReposDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), REFERENCED_REPOS_DIR)
}

/** 单个引用代码库目录：{beecodeaiDir}/tasks/{taskId}/referenced-repos/{repoId} */
export function taskReferencedRepoDir(taskId: number, repoId: number): string {
  return join(taskReferencedReposDir(taskId), idSegment(repoId, 'repoId'))
}
