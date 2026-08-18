import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export interface OpenCodeProjectCurrent {
  id: string
  worktree: string
  vcs: 'git'
}

export async function verifyOpenCodeProjectCurrent(
  value: unknown,
  workdir: string,
): Promise<OpenCodeProjectCurrent> {
  const project = parseOpenCodeProjectCurrent(value, workdir)
  const [realWorkdir, realWorktree] = await Promise.all([
    realpath(workdir),
    realpath(project.worktree),
  ])
  return parseOpenCodeProjectCurrent({ ...project, worktree: realWorktree }, realWorkdir)
}

export function parseOpenCodeProjectCurrent(
  value: unknown,
  workdir: string,
): OpenCodeProjectCurrent {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('OpenCode project isolation is unavailable: invalid project/current response')
  const project = value as Record<string, unknown>
  if (
    typeof project.id !== 'string' ||
    project.id.length === 0 ||
    project.id === 'global' ||
    project.vcs !== 'git' ||
    typeof project.worktree !== 'string' ||
    !isPathWithin(project.worktree, workdir)
  ) {
    throw new Error(
      'OpenCode project isolation is unavailable: configure a Git remote or create an initial commit',
    )
  }
  const id = project.id as string
  const worktree = project.worktree as string
  return {
    id,
    worktree,
    vcs: 'git',
  }
}

function isPathWithin(root: string, candidate: string): boolean {
  const relativePath = relative(resolve(root), resolve(candidate))
  return (
    relativePath === '' ||
    (!isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${sep}`))
  )
}
