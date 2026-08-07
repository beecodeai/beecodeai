import { renderGuardWrappers } from '../../services/real-bin'
import {
  buildSessionEnvironment,
  installSessionEnvironment,
} from '../../services/session-environment'
import { taskSessionWrappersDir } from '../../services/task-paths'
import { runWorkerInitialization } from '../../services/worker-initialization'
import type { IRuntimeSession } from '../interface'
import { isManagedRuntimeType, type ManagedRuntimeType } from '../managed-runtime-manifest'
import type { ResolvedWorkerConfig, WorkerStartConfig } from './worker-protocol'

interface WorkerAdapterDefinition {
  providerEnvLabel?: string
  load(config: ResolvedWorkerConfig): Promise<IRuntimeSession>
}

export interface WorkerLoadResult {
  runtime: IRuntimeSession
  warnings: string[]
}

const WORKER_ADAPTER_DEFINITIONS: Record<ManagedRuntimeType, WorkerAdapterDefinition> = {
  pi: {
    load: async (config) => {
      const { createPiWorkerSession } = await import('../pi/worker-adapter')
      return createPiWorkerSession(config)
    },
  },
  goose: {
    load: async (config) => {
      const { createGooseWorkerSession } = await import('../goose/worker-adapter')
      return createGooseWorkerSession(config)
    },
  },
  kimicode: {
    providerEnvLabel: 'Kimi',
    load: async (config) => {
      if (!config.providerEnv) throw new Error('Kimi Worker start config is missing providerEnv')
      const { createKimiWorkerSession } = await import('../kimicode/worker-adapter')
      return createKimiWorkerSession({ ...config, providerEnv: config.providerEnv })
    },
  },
  mimocode: {
    providerEnvLabel: 'MiMo',
    load: async (config) => {
      if (!config.providerEnv) throw new Error('MiMo Worker start config is missing providerEnv')
      const { createMimoWorkerSession } = await import('../mimo/worker-adapter')
      return createMimoWorkerSession(config)
    },
  },
  qwencode: {
    providerEnvLabel: 'Qwen',
    load: async (config) => {
      if (!config.providerEnv) throw new Error('Qwen Worker start config is missing providerEnv')
      const { createQwenWorkerSession } = await import('../qwencode/worker-adapter')
      return createQwenWorkerSession(config)
    },
  },
  codebuddy: {
    providerEnvLabel: 'CodeBuddy',
    load: async (config) => {
      if (!config.providerEnv)
        throw new Error('CodeBuddy Worker start config is missing providerEnv')
      const { createCodeBuddyWorkerSession } = await import('../codebuddy/worker-adapter')
      return createCodeBuddyWorkerSession(config)
    },
  },
  claude: {
    providerEnvLabel: 'Claude',
    load: async (config) => {
      if (!config.providerEnv) throw new Error('Claude Worker start config is missing providerEnv')
      const { createClaudeWorkerSession } = await import('../claude/worker-adapter')
      return createClaudeWorkerSession(config)
    },
  },
  codex: {
    providerEnvLabel: 'Codex',
    load: async (config) => {
      if (!config.providerEnv) throw new Error('Codex Worker start config is missing providerEnv')
      const { createCodexWorkerSession } = await import('../codex/worker-adapter')
      return createCodexWorkerSession(config)
    },
  },
  opencode: {
    providerEnvLabel: 'OpenCode',
    load: async (config) => {
      if (!config.providerEnv)
        throw new Error('OpenCode Worker start config is missing providerEnv')
      const { createOpenCodeWorkerSession } = await import('../opencode/worker-adapter')
      return createOpenCodeWorkerSession(config)
    },
  },
}

/** Dispatches startup after the Worker has received its bootstrap config. */
export async function loadWorkerSession(config: WorkerStartConfig): Promise<WorkerLoadResult> {
  const runtimeType: string = config.runtimeType
  if (!isManagedRuntimeType(runtimeType)) {
    throw new Error(`Unsupported managed Worker runtime type: "${runtimeType}"`)
  }
  const definition = WORKER_ADAPTER_DEFINITIONS[runtimeType]
  if (definition.providerEnvLabel && !config.providerEnv) {
    throw new Error(`${definition.providerEnvLabel} Worker start config is missing providerEnv`)
  }
  const port = process.env.BEECODEAI_PORT
  if (!port) throw new Error('Worker login environment is missing BEECODEAI_PORT')
  const wrappersDir = taskSessionWrappersDir(config.taskId, config.sessionId)
  renderGuardWrappers({ pathEnv: process.env.PATH, wrappersDir })
  const runtimeEnv = buildSessionEnvironment(process.env, {
    agentId: config.agentId,
    taskId: config.taskId,
    sessionId: config.sessionId,
    port,
  })
  installSessionEnvironment(process.env, runtimeEnv)
  const warnings: string[] = []
  if (config.initialization) {
    const warning = await runWorkerInitialization(config.initialization)
    if (warning) warnings.push(warning)
  }
  const runtime = await definition.load({ ...config, runtimeEnv })
  return { runtime, warnings }
}
