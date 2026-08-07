import { delimiter } from 'node:path'
import { BIN_DIR } from './exec-utils'
import { taskRoot, taskSessionWrappersDir } from './task-paths'

export interface SessionEnvironmentContext {
  agentId: string
  taskId: string
  sessionId: string
  port: string
}

export function buildSessionEnvironment(
  loginEnv: NodeJS.ProcessEnv,
  context: SessionEnvironmentContext,
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(loginEnv)) {
    if (value !== undefined) env[key] = value
  }

  const wrappersDir = taskSessionWrappersDir(context.taskId, context.sessionId)
  const loginPath = (loginEnv.PATH ?? '')
    .split(delimiter)
    .filter((entry) => entry && entry !== wrappersDir && entry !== BIN_DIR)
  env.PATH = [wrappersDir, BIN_DIR, ...loginPath].join(delimiter)
  env.BEECODEAI_AGENT_ID = context.agentId
  env.BEECODEAI_TASK_ID = context.taskId
  env.BEECODEAI_TASK_DIR = taskRoot(context.taskId)
  env.BEECODEAI_PORT = context.port
  return env
}

export function installSessionEnvironment(
  target: NodeJS.ProcessEnv,
  sessionEnv: Readonly<Record<string, string>>,
): void {
  for (const key of Object.keys(target)) delete target[key]
  Object.assign(target, sessionEnv)
}
