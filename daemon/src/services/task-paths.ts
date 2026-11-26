/**
 * task-paths — task 数据根路径的单一真相源
 *
 * 目录结构：
 *   {beecodeaiDir}/tasks/{taskId}/
 *     workdirs/{agentId}/               daemon 管的 git/test clone workdir
 *     agents/{agentId}/credentials/     任务 Agent 的凭证文件（任务关闭即删）
 *     sessions/                         session 运行期文件（wrappers / PI 配置 overlay 等临时数据）
 *   {beecodeaiDir}/session-stores/{taskId}/
 *     {sessionId}.sqlite                会话消息库，跨任务关闭保留（Server 判定过期）
 *     pi/                               PI 原生会话文件，随该任务会话存储一起过期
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
/** session 运行期文件目录名（wrappers / PI 目录等一次性数据） */
const SESSIONS_DIR = 'sessions'
/** 会话消息库根目录名：在任务根之外，删任务根不影响消息 */
const SESSION_STORES_DIR = 'session-stores'
/** 引用代码库目录名 */
const REFERENCED_REPOS_DIR = 'referenced-repos'
/** 任务 Agent 数据目录名 */
const AGENTS_DIR = 'agents'
/** 用户上传的大文件目录名（随任务目录一起回收） */
const FILES_DIR = 'files'
/** Agent 凭证目录名 */
const CREDENTIALS_DIR = 'credentials'

/**
 * 校验 id 安全：非空、不含路径分隔符、不是 . 或 .. 段。
 *
 * 用于 taskId / agentId / sessionId / repoId，防止拼接后逃逸出预期目录。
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

/** task 的用户上传文件目录：{beecodeaiDir}/tasks/{taskId}/files */
export function taskFilesDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), FILES_DIR)
}

/** task 的 session store 目录：{beecodeaiDir}/tasks/{taskId}/sessions */
export function taskSessionsDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), SESSIONS_DIR)
}

/**
 * 会话消息库根目录：{beecodeaiDir}/session-stores
 *
 * 放在 tasks 根之外：任务关闭只删可重建的工作目录，消息库按 Server 判定单独过期。
 */
export function sessionStoresRoot(): string {
  return join(getBeecodeaiDir(), SESSION_STORES_DIR)
}

/** task 的消息库目录：{beecodeaiDir}/session-stores/{taskId} */
export function taskSessionStoreDir(taskId: number): string {
  return join(sessionStoresRoot(), taskSegment(taskId))
}

/**
 * PI 原生会话根目录：{beecodeaiDir}/session-stores/{taskId}/pi
 *
 * 放在 session-stores 而不是任务根：任务关闭只回收任务目录，会话文件要跟消息库
 * 一起跨任务关闭保留；关闭满保留期时随整个任务会话存储一起删除。每个 PI 会话在
 * 其下用 runtimeSessionId 建独立目录。
 */
export function taskPiSessionsDir(taskId: number): string {
  return join(taskSessionStoreDir(taskId), 'pi')
}

/** 会话消息库：{beecodeaiDir}/session-stores/{taskId}/{sessionId}.sqlite */
export function sessionStorePath(taskId: number, sessionId: number): string {
  return join(taskSessionStoreDir(taskId), `${idSegment(sessionId, 'sessionId')}.sqlite`)
}

/** task 的 Agent 数据根：{beecodeaiDir}/tasks/{taskId}/agents */
export function taskAgentsDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), AGENTS_DIR)
}

/** 单个 Task Agent 的数据根：{beecodeaiDir}/tasks/{taskId}/agents/{agentId} */
export function taskAgentDir(taskId: number, agentId: number): string {
  return join(taskAgentsDir(taskId), idSegment(agentId, 'agentId'))
}

/**
 * Task Agent 的凭证目录：{beecodeaiDir}/tasks/{taskId}/agents/{agentId}/credentials
 *
 * 凭证归 Task Agent（一个 Agent 有多个会话，同一时刻只有一个活的），不绑会话生命周期；
 * 任务关闭 / 删任务根时清掉。
 */
export function taskAgentCredentialsDir(taskId: number, agentId: number): string {
  return join(taskAgentDir(taskId, agentId), CREDENTIALS_DIR)
}

/** Session 私有 guard wrapper 目录。随 task 数据统一清理。 */
export function taskSessionWrappersDir(taskId: number, sessionId: number): string {
  return join(taskSessionsDir(taskId), idSegment(sessionId, 'sessionId'), 'wrappers')
}

/** 引用代码库目录：{beecodeaiDir}/tasks/{taskId}/referenced-repos */
export function taskReferencedReposDir(taskId: number): string {
  return join(tasksRoot(), taskSegment(taskId), REFERENCED_REPOS_DIR)
}

/** 单个引用代码库目录：{beecodeaiDir}/tasks/{taskId}/referenced-repos/{repoId} */
export function taskReferencedRepoDir(taskId: number, repoId: number): string {
  return join(taskReferencedReposDir(taskId), idSegment(repoId, 'repoId'))
}
