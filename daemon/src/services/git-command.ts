import { getRepoLoginEnvironment, runLoginShellProcess } from './login-shell'

const GIT_MAX_OUTPUT_BYTES = 50 * 1024 * 1024

interface GitCommandOptions {
  cwd: string
  timeoutMs: number
  repoId?: number
  env?: NodeJS.ProcessEnv
}

/** Run daemon-managed Git operations in the same user login environment as an interactive shell. */
export async function runGitCommand(args: string[], options: GitCommandOptions): Promise<void> {
  await executeGitCommand(args, options, false)
}

/** Read machine-consumable Git stdout without login profile output contaminating it. */
export async function readGitCommand(args: string[], options: GitCommandOptions): Promise<string> {
  return executeGitCommand(args, options, true)
}

async function executeGitCommand(
  args: string[],
  options: GitCommandOptions,
  captureStdout: boolean,
): Promise<string> {
  try {
    const resolvedEnv =
      options.repoId === undefined
        ? undefined
        : await getRepoLoginEnvironment(options.repoId, options.cwd)
    const stdout = await runLoginShellProcess({
      cwd: options.cwd,
      executable: 'git',
      args,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
      captureStdout,
      env: options.env,
      resolvedEnv,
      label: `git ${args[0] ?? 'command'}`,
    })
    return stdout.toString('utf8')
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.endsWith('exit code 127') ||
        error.message.includes('Executable not found in $PATH') ||
        error.message.includes('spawn git ENOENT'))
    ) {
      throw new Error('git was not found in the user login PATH', { cause: error })
    }
    throw error
  }
}
