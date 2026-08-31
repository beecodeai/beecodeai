import { mkdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { join, win32 } from 'node:path'

/** Resolves the official native/npm install into the SDK's expected launch shape. */
export function resolveCodeBuddyLaunch(
  executable: string,
  sessionDir: string,
): { path: string; executable?: string } {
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
      executable: 'node',
    }
  }
  if (!executable.startsWith('/')) throw new Error('CodeBuddy executable must be absolute')
  mkdirSync(sessionDir, { recursive: true, mode: 0o700 })
  const alias = join(sessionDir, 'codebuddy.exe')
  try {
    unlinkSync(alias)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(executable, alias)
  return { path: alias }
}
