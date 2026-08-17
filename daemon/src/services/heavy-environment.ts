import { delimiter } from 'node:path'
import { parseSessionContext, SESSION_CONTEXT_ENV } from '../session-context'
import { taskSessionWrappersDir } from './task-paths'

export function buildHeavyEnvironment(
  source: Readonly<Record<string, string>>,
): Record<string, string> {
  const encodedContext = source[SESSION_CONTEXT_ENV]
  if (encodedContext === undefined) {
    throw new Error(`缺少 ${SESSION_CONTEXT_ENV}，无法隔离 Heavy Session 环境`)
  }
  const context = parseSessionContext(encodedContext)
  const wrappersDir = taskSessionWrappersDir(context.taskId, context.sessionId)
  const env = { ...source }
  delete env[SESSION_CONTEXT_ENV]
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(delimiter)
      .filter((entry) => entry !== wrappersDir)
      .join(delimiter)
  }
  return env
}
