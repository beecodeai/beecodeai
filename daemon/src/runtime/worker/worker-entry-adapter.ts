import type { IRuntimeSession } from '../interface'
import type { WorkerStartConfig } from './worker-protocol'

/** Dispatches a /start request after the Worker bootstrap has joined its cgroup. */
export async function loadWorkerSession(config: WorkerStartConfig): Promise<IRuntimeSession> {
  if (config.runtimeType === 'pi') {
    const { createPiWorkerSession } = await import('../pi/worker-adapter')
    return createPiWorkerSession(config)
  }
  if (config.runtimeType === 'goose') {
    const { createGooseWorkerSession } = await import('../goose/worker-adapter')
    return createGooseWorkerSession(config)
  }
  if (config.runtimeType === 'kimicode') {
    if (!config.providerEnv) throw new Error('Kimi Worker start config is missing providerEnv')
    const { createKimiWorkerSession } = await import('../kimicode/worker-adapter')
    return createKimiWorkerSession({ ...config, providerEnv: config.providerEnv })
  }
  if (config.runtimeType === 'mimocode') {
    if (!config.providerEnv) throw new Error('MiMo Worker start config is missing providerEnv')
    const { createMimoWorkerSession } = await import('../mimo/worker-adapter')
    return createMimoWorkerSession(config)
  }
  if (config.runtimeType === 'qwencode') {
    if (!config.providerEnv) throw new Error('Qwen Worker start config is missing providerEnv')
    const { createQwenWorkerSession } = await import('../qwencode/worker-adapter')
    return createQwenWorkerSession(config)
  }
  if (config.runtimeType === 'codebuddy') {
    if (!config.providerEnv) throw new Error('CodeBuddy Worker start config is missing providerEnv')
    const { createCodeBuddyWorkerSession } = await import('../codebuddy/worker-adapter')
    return createCodeBuddyWorkerSession(config)
  }
  if (config.runtimeType === 'claude') {
    if (!config.providerEnv) throw new Error('Claude Worker start config is missing providerEnv')
    const { createClaudeWorkerSession } = await import('../claude/worker-adapter')
    return createClaudeWorkerSession(config)
  }
  if (config.runtimeType === 'codex') {
    if (!config.providerEnv) throw new Error('Codex Worker start config is missing providerEnv')
    const { createCodexWorkerSession } = await import('../codex/worker-adapter')
    return createCodexWorkerSession(config)
  }
  if (!config.providerEnv) throw new Error('OpenCode Worker start config is missing providerEnv')
  const { createOpenCodeWorkerSession } = await import('../opencode/worker-adapter')
  return createOpenCodeWorkerSession(config)
}
