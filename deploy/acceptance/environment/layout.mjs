import { execFile } from 'node:child_process'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export function repositoryRuntimeTestRoot(repositoryRoot) {
  return resolve(repositoryRoot, 'tmp', 'runtime-test')
}

async function initializeFixtureRepo(fixtureRepoRoot) {
  await writeFile(resolve(fixtureRepoRoot, 'README.md'), '# Runtime test fixture\n', {
    mode: 0o600,
    flag: 'wx',
  })
  await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: fixtureRepoRoot })
  await execFileAsync('git', ['add', 'README.md'], { cwd: fixtureRepoRoot })
  await execFileAsync(
    'git',
    [
      '-c',
      'user.name=BeeCodeAI Runtime Test',
      '-c',
      'user.email=runtime-test@localhost',
      'commit',
      '-m',
      'chore: initialize runtime test fixture',
    ],
    { cwd: fixtureRepoRoot },
  )
}

export async function createEnvironmentLayout({ repositoryRoot, environmentId }) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(environmentId)) {
    throw new Error('environmentId must contain only lowercase letters, digits, and hyphens')
  }
  const runtimeTestRoot = repositoryRuntimeTestRoot(repositoryRoot)
  const environmentRoot = resolve(runtimeTestRoot, 'environments', environmentId)
  const reportRoot = resolve(runtimeTestRoot, 'reports', environmentId)
  const layout = {
    runtimeTestRoot,
    environmentRoot,
    reportRoot,
    daemonDataRoot: resolve(environmentRoot, 'daemon'),
    attachmentRoot: resolve(environmentRoot, 'attachments'),
    artifactsRoot: resolve(environmentRoot, 'artifacts'),
    artifactsCacheRoot: resolve(environmentRoot, 'artifacts-cache'),
    fixtureRepoRoot: resolve(environmentRoot, 'fixture-repo'),
  }
  await mkdir(environmentRoot, { recursive: true, mode: 0o700 })
  await chmod(environmentRoot, 0o700)
  await Promise.all(
    [
      layout.reportRoot,
      layout.daemonDataRoot,
      layout.attachmentRoot,
      layout.artifactsRoot,
      layout.artifactsCacheRoot,
      layout.fixtureRepoRoot,
    ].map((path) => mkdir(path, { recursive: true, mode: 0o700 })),
  )
  await initializeFixtureRepo(layout.fixtureRepoRoot)
  return layout
}
