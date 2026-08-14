import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import { CLAUDE_API_KEY_HELPER_ENV } from './options-constants'

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: {
    cwd?: string
    env: NodeJS.ProcessEnv
    signal: AbortSignal
    stdio: ['pipe', 'pipe', 'pipe']
    windowsHide: true
  },
) => ChildProcessWithoutNullStreams

export function createClaudeCodeSpawner(
  stderr: (data: string) => void,
  helperPath: string,
  spawnProcess: SpawnProcess = spawn,
): (options: SpawnOptions) => SpawnedProcess {
  return ({ command, args, cwd, env, signal }) => {
    const secret = env[CLAUDE_API_KEY_HELPER_ENV]
    if (secret) {
      if (args.some((argument) => argument.includes(secret))) {
        throw new Error('Claude Code spawn arguments contain daemon-owned authentication data')
      }
      const settingsIndexes = args.flatMap((argument, index) =>
        argument === '--settings' ? [index] : [],
      )
      if (settingsIndexes.length !== 1) {
        throw new Error('Claude Code spawn arguments contain an invalid settings boundary')
      }
      const rawSettings = args[settingsIndexes[0] + 1]
      let settings: Record<string, unknown>
      try {
        const parsed = JSON.parse(rawSettings ?? '')
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
        settings = parsed as Record<string, unknown>
      } catch {
        throw new Error('Claude Code spawn arguments contain invalid settings JSON')
      }
      const settingsEnv = settings.env
      if (
        settings.apiKeyHelper !== helperPath ||
        !settingsEnv ||
        typeof settingsEnv !== 'object' ||
        Array.isArray(settingsEnv) ||
        (settingsEnv as Record<string, unknown>).ANTHROPIC_AUTH_TOKEN !== '' ||
        (settingsEnv as Record<string, unknown>).ANTHROPIC_API_KEY !== ''
      ) {
        throw new Error('Claude Code spawn settings do not contain the daemon-owned auth boundary')
      }
    }
    const child = spawnProcess(command, args, {
      cwd,
      env,
      signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    child.stderr.on('data', (data: Buffer | string) => stderr(data.toString()))
    return child
  }
}
