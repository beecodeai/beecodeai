import { win32 } from 'node:path'
import { resolveNodeScriptEntry } from '../external-product'

/**
 * Resolves the official native/npm install into the SDK's expected launch shape.
 *
 * The SDK decides how to start the CLI from `path`: a `.exe` path is executed
 * directly (which would go through the CLI's `#!/usr/bin/env node` shebang and
 * pick up the task workdir's Node), while a non-`.exe` path plus an explicit
 * `executable` is run as `executable <path>`. We always hand it the resolved
 * Node entry and the engine Node, so the task workdir's Node cannot hijack it.
 */
export function resolveCodeBuddyLaunch(
  executable: string,
  nodeExecutable: string,
): { path: string; executable: string } {
  if (win32.isAbsolute(executable) && win32.extname(executable).toLowerCase() === '.cmd') {
    return {
      path: win32.join(
        win32.dirname(executable),
        'node_modules',
        '@tencent-ai',
        'codebuddy-code',
        'bin',
        'codebuddy',
      ),
      executable: nodeExecutable,
    }
  }
  if (!executable.startsWith('/')) throw new Error('CodeBuddy executable must be absolute')
  const entry = resolveNodeScriptEntry(executable)
  if (!entry) throw new Error('CodeBuddy CLI is not a Node script and cannot be launched')
  return { path: entry, executable: nodeExecutable }
}
