/**
 * CLI 共享工具 — apiCall 和 daemon 连接配置
 */

import { execSync } from 'node:child_process'

import { DEPLOY_ENV, DEV_PORT, getEnvSuffixFor } from '../env-config'
import { parseTaskWorkdirCwd } from '../services/task-paths'

const SERVICE_NAME = `beecodeai-daemon${getEnvSuffixFor(DEPLOY_ENV)}`
const DEFAULT_PORT = DEV_PORT

/**
 * 从 ExecStart 字符串解析 --port 参数
 *
 * 接受 `systemctl show -p ExecStart --value <service>` 的输出，形如：
 *   { path=/usr/bin/node ; argv[]=/usr/bin/node --import tsx /cli.ts daemon run --port 9687 ; ... }
 *
 * 支持 `--port 9687`（空格）和 `--port=9687`（等号）两种格式。
 */
export function parsePortFromExecStart(execStart: string): number | null {
  if (!execStart) return null
  const match = execStart.match(/--port[=\s]+(\d+)/)
  return match ? parseInt(match[1], 10) : null
}

/**
 * Resolve the configured port of this deployment's systemd service.
 *
 * Unlike resolveDaemonPort, this intentionally ignores BEECODEAI_PORT because
 * service inspection must describe the service itself, not the calling CLI's
 * client routing override. Returns null when the service is unavailable or its
 * ExecStart does not declare a port.
 */
export function resolveServicePort(): number | null {
  try {
    const execStart = execSync(`systemctl show -p ExecStart --value ${SERVICE_NAME}`, {
      encoding: 'utf-8',
    }).trim()
    return parsePortFromExecStart(execStart)
  } catch {
    return null
  }
}

/**
 * 解析 daemon 端口 — 三级 fallback
 *
 * 优先级：
 * 1. BEECODEAI_PORT 环境变量（用户显式覆盖，跨机器/多实例场景）
 * 2. systemd ExecStart 解析（生产环境自动发现）
 * 3. 默认 9628（开发场景 fallback）
 */
export function resolveDaemonPort(): number {
  if (process.env.BEECODEAI_PORT) {
    return parseInt(process.env.BEECODEAI_PORT, 10)
  }
  return resolveServicePort() ?? DEFAULT_PORT
}

/**
 * 从 CWD 路径解析 agent id。
 *
 * workdir 路径格式：<beecodeaiDir>/tasks/<taskId>/workdirs/<agentId>/...
 * 复用 task-paths 的 parseTaskWorkdirCwd，确保段位顺序与 prepareWorkdir 写入端一致。
 *
 * @param _cwd 可注入 CWD（测试用），默认 process.cwd()
 */
export function resolveAgentIdFromCwd(_cwd?: string): string | null {
  return parseTaskWorkdirCwd(_cwd ?? process.cwd())?.agentId ?? null
}

/**
 * 读取当前调用者的 agent id（尽力获取，不抛异常）
 *
 * 优先级：
 * 1. BEECODEAI_AGENT_ID 环境变量（Claude SDK / Codex app-server env 注入）
 * 2. CWD 路径解析（所有 runtime 通用兜底，OpenCode 等无法注入 env 的场景）
 *
 * @returns agent id，无法确定时返回 null
 */
export function getAgentId(): string | null {
  const id = process.env.BEECODEAI_AGENT_ID
  if (id) return id

  return resolveAgentIdFromCwd()
}

/**
 * 必须获取 agent id，取不到抛异常
 *
 * 适用场景：task create/close/update...、comment create 等写命令。
 * 异常由 withErrorHandling 捕获 → 打印错误信息 → exit(1)。
 */
export function requireAgentId(): string {
  const id = getAgentId()
  if (!id) {
    throw new Error('无法确定 Agent 身份：BEECODEAI_AGENT_ID 未设置')
  }
  return id
}

/**
 * 从 CWD 路径解析 task id。
 *
 * workdir 路径格式：<beecodeaiDir>/tasks/<taskId>/workdirs/<agentId>/...
 * 复用 task-paths 的 parseTaskWorkdirCwd，确保段位顺序与 prepareWorkdir 写入端一致。
 */
export function resolveTaskIdFromCwd(_cwd?: string): string | null {
  return parseTaskWorkdirCwd(_cwd ?? process.cwd())?.taskId ?? null
}

/**
 * 读取当前调用者的 task id
 *
 * 优先级：
 * 1. BEECODEAI_TASK_ID 环境变量（Claude/Codex daemon env 注入）
 * 2. CWD 路径解析（OpenCode 等无法注入 env 的 runtime 兜底）
 *
 * 返回 null 表示无法确定 task 上下文（CLI 调用方应 fail-fast）。
 */
export function getAuthorTaskId(): string | null {
  const id = process.env.BEECODEAI_TASK_ID
  if (id) return id

  const fromCwd = resolveTaskIdFromCwd()
  if (fromCwd) return fromCwd

  return null
}

/**
 * 必须获取 task id，取不到抛异常
 *
 * 适用场景：task create/close/update...、comment create 等写命令。
 * 异常由 withErrorHandling 捕获 → 打印错误信息 → exit(1)。
 */
export function requireTaskId(): string {
  const id = getAuthorTaskId()
  if (!id) {
    throw new Error('无法确定 Task 上下文：BEECODEAI_TASK_ID 未设置')
  }
  return id
}

/**
 * 调用 daemon API
 *
 * 所有 RPC 走 POST /api/{method}，请求体即参数对象，响应体即裸结果。
 */
export async function apiCall(
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const port = resolveDaemonPort()
  const response = await fetch(`http://localhost:${port}/api/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  })

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: `HTTP ${response.status}` }))
    throw new Error(error.message ?? `API call failed: ${response.status}`)
  }

  return response.json()
}

/**
 * 输出结果：--json 模式输出原始 JSON，否则输出格式化内容
 *
 * @param result API 返回结果
 * @param humanize 格式化函数，接收结果并打印人类友好的输出
 */
export function output(result: unknown, humanize: (data: unknown) => void): void {
  const opts = getGlobalOpts()
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    humanize(result)
  }
}

/**
 * 获取全局选项（延迟初始化，避免循环依赖）
 */
let _globalOpts: Record<string, unknown> | null = null

export function setGlobalOpts(opts: Record<string, unknown>): void {
  _globalOpts = opts
}

function getGlobalOpts(): Record<string, unknown> {
  return _globalOpts ?? {}
}

/**
 * 处理 CLI action 的通用错误处理包装
 */
export function withErrorHandling<T extends (...args: never[]) => Promise<void>>(
  action: T,
): (...args: Parameters<T>) => Promise<void> {
  return async (...args: Parameters<T>) => {
    try {
      await action(...args)
    } catch (err) {
      if (getGlobalOpts().json) {
        const detail = err as {
          message?: string
          code?: string
          status?: number
          max_bytes?: number
        }
        console.error(
          JSON.stringify({
            code: detail.code ?? 'InternalError',
            message: detail.message ?? String(err),
            status: detail.status,
            max_bytes: detail.max_bytes,
          }),
        )
      } else {
        console.error('错误:', err instanceof Error ? err.message : err)
      }
      process.exit(1)
    }
  }
}

/**
 * 执行系统命令（带 sudo），stdio 继承以支持交互式密码输入
 */
export function execSudo(cmd: string): void {
  const { execSync } = require('node:child_process') as typeof import('node:child_process')
  execSync(cmd, { stdio: 'inherit' })
}
