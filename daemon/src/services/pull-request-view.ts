import {
  type PullRequestCommand as AdapterCommand,
  createPullRequestAdapterRegistry,
  PullRequestCliUnavailableError,
  type PullRequestSnapshot,
  runPullRequestCommand,
} from './pull-request-adapters'

export type {
  PullRequestCheckStatus,
  PullRequestMergeState,
  PullRequestSnapshot,
} from './pull-request-adapters'

/** Backward-compatible injection seam used by focused view tests. */
export type PullRequestCommand = (
  binary: string,
  args: string[],
  options?: { env?: NodeJS.ProcessEnv },
) => Promise<string>

/** Resolves one explicit URL through the platform registry and returns current platform truth. */
export class PullRequestViewService {
  private readonly registry

  constructor(command?: PullRequestCommand) {
    const adapterCommand: AdapterCommand = command
      ? async (tool, args, options) => ({
          succeeded: true,
          exit_code: 0,
          stdout: await command(tool, args, options),
          stderr: '',
          diagnostic: null,
        })
      : runPullRequestCommand
    this.registry = createPullRequestAdapterRegistry({ command: adapterCommand })
  }

  async view(url: string): Promise<PullRequestSnapshot> {
    const resolved = this.registry.resolve(url)
    if (!resolved) throw new UnsupportedPullRequestUrlError()
    return resolved.adapter.view(resolved.ref)
  }
}

export class UnsupportedPullRequestUrlError extends Error {}
export { PullRequestCliUnavailableError }
