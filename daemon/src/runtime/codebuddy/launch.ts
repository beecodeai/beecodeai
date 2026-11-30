import { randomUUID } from 'node:crypto'
import {
  accessSync,
  constants,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  symlinkSync,
} from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { getBeecodeaiDir } from '../../env-config'
import { resolveNodeScriptEntry } from '../external-product'

export interface CodeBuddyLaunch {
  path: string
  executable?: string
  /** npm package root; present only for Node-script installs (used to read the bundled catalogs). */
  packageRoot?: string
}

/**
 * Resolves the official native/npm install into the SDK's expected launch shape.
 *
 * The SDK decides how to start the CLI from `path`:
 * - a `.exe` path is executed directly (directExecute);
 * - a non-`.exe` path plus an explicit `executable` is run as `executable <path>`;
 * - otherwise the SDK's Node/default runtime is used.
 *
 * npm installs are Node scripts and must run with the engine Node (the task
 * workdir's Node must not hijack them). Native CodeBuddy installs are real
 * executables; on Windows the `.exe` itself is the launch path, and on POSIX we
 * expose the native binary through a stable `.exe` symlink so the SDK takes its
 * direct-execute branch instead of trying to run it with Node.
 */
export function resolveCodeBuddyLaunch(
  executable: string,
  nodeExecutable?: string,
): CodeBuddyLaunch {
  if (win32.isAbsolute(executable)) {
    const extension = win32.extname(executable).toLowerCase()
    if (extension === '.cmd') {
      const packageRoot = win32.join(
        win32.dirname(executable),
        'node_modules',
        '@tencent-ai',
        'codebuddy-code',
      )
      return {
        path: win32.join(packageRoot, 'bin', 'codebuddy'),
        executable: requireNodeExecutable(nodeExecutable),
        packageRoot,
      }
    }
    if (extension === '.exe') return { path: executable }
  }
  if (!executable.startsWith('/')) throw new Error('CodeBuddy executable must be absolute')
  const entry = resolveNodeScriptEntry(executable)
  if (entry) {
    return {
      path: entry,
      executable: requireNodeExecutable(nodeExecutable),
      packageRoot: dirname(dirname(entry)),
    }
  }
  return { path: ensureNativeLauncher(executable) }
}

function requireNodeExecutable(nodeExecutable: string | undefined): string {
  if (!nodeExecutable) {
    throw new Error('CodeBuddy CLI is a Node script but no Node executable was found')
  }
  return nodeExecutable
}

/**
 * The SDK only direct-executes paths ending in `.exe`. On POSIX we keep a
 * stable `.exe` symlink in the daemon data dir; it is retargeted atomically
 * when CodeBuddy updates itself, so running sessions keep their inode.
 */
function ensureNativeLauncher(executable: string): string {
  let target: string
  try {
    target = realpathSync(executable)
  } catch (error) {
    throw new Error(`CodeBuddy executable does not exist: ${executable}`, { cause: error })
  }
  let stats: Stats
  try {
    stats = statSync(target)
  } catch (error) {
    throw new Error(`CodeBuddy executable is not readable: ${target}`, { cause: error })
  }
  if (!stats.isFile()) throw new Error(`CodeBuddy CLI is not a regular file: ${target}`)
  try {
    accessSync(target, constants.X_OK)
  } catch (error) {
    throw new Error(`CodeBuddy CLI is not executable: ${target}`, { cause: error })
  }

  const dir = join(getBeecodeaiDir(), 'runtime', 'codebuddy')
  mkdirSync(dir, { recursive: true })
  const link = join(dir, 'codebuddy-native.exe')
  try {
    if (readlinkSync(link) === target) return link
  } catch {
    // Missing or not a symlink: replace it below.
  }
  const temporary = join(dir, `.codebuddy-native.${process.pid}.${randomUUID()}.exe`)
  try {
    symlinkSync(target, temporary)
    renameSync(temporary, link)
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // best effort
    }
    throw new Error(`Unable to prepare the CodeBuddy native launcher at ${link}`, {
      cause: error,
    })
  }
  return link
}
