import { renderGuardWrappers } from '../../services/real-bin'
import {
  buildSessionEnvironment,
  installSessionEnvironment,
  withAgentShellPrefix,
  withLoopbackNoProxy,
} from '../../services/session-environment'
import { runWorkerInitialization } from '../../services/worker-initialization'
import { encodeSessionContext } from '../../session-context'
import type { IRuntimeSession } from '../interface'
import { isManagedRuntimeType } from '../managed-runtime-manifest'
import { getManagedRuntimeWorkerDefinition } from './runtime-worker-definition'
import type { WorkerStartConfig } from './worker-protocol'

export interface WorkerLoadResult {
  runtime: IRuntimeSession
  warnings: string[]
}

/** Dispatches startup after the Worker has received its bootstrap config. */
export async function loadWorkerSession(
  config: WorkerStartConfig,
  _context: { daemonBaseUrl: string },
): Promise<WorkerLoadResult> {
  const runtimeType: string = config.runtimeType
  if (!isManagedRuntimeType(runtimeType)) {
    throw new Error(`Unsupported managed Worker runtime type: "${runtimeType}"`)
  }
  const definition = getManagedRuntimeWorkerDefinition(runtimeType)
  if (definition.providerEnvLabel && !config.providerEnv) {
    throw new Error(`${definition.providerEnvLabel} Worker start config is missing providerEnv`)
  }
  for (const key of Object.keys(config.providerEnv ?? {})) {
    if (key.startsWith('BEECODEAI_')) {
      throw new Error(`providerEnv contains reserved Worker environment key: ${key}`)
    }
  }
  renderGuardWrappers({ wrappersDir: config.wrappersDir, pathEnv: process.env.PATH })
  const runtimeEnv = withLoopbackNoProxy(
    buildSessionEnvironment(process.env, {
      wrappersDir: config.wrappersDir,
      cliBinDir: config.cliBinDir,
      sessionContext: encodeSessionContext({
        serverUrl: config.serverUrl,
        daemonUrl: config.daemonUrl,
        sessionId: config.sessionId,
        agentId: config.agentId,
        taskId: config.taskId,
        computerToken: config.computerToken,
      }),
    }),
  )
  installSessionEnvironment(process.env, runtimeEnv)
  // 引擎进程 env：Agent 的 shell 由引擎派生，$PREFIX 必须是用户前缀；Worker 自身仍用核心前缀。
  const engineEnv = withAgentShellPrefix(runtimeEnv)
  const warnings: string[] = []
  if (config.initialization) {
    const warning = await runWorkerInitialization(config.initialization)
    if (warning) warnings.push(warning)
  }
  const runtime = await definition.load({ ...config, runtimeEnv: engineEnv })
  return { runtime, warnings }
}
