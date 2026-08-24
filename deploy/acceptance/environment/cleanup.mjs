import { rm } from 'node:fs/promises'
import { basename, dirname, relative, resolve, sep } from 'node:path'

function isDirectChild(parent, candidate) {
  const path = relative(parent, candidate)
  return path.length > 0 && path !== '..' && !path.startsWith(`..${sep}`) && dirname(path) === '.'
}

export async function cleanupOwnedEnvironment({ repositoryTmpRoot, environmentRoot, reportRoot }) {
  const ownedRoot = resolve(repositoryTmpRoot)
  const environmentsRoot = resolve(ownedRoot, 'environments')
  const reportsRoot = resolve(ownedRoot, 'reports')
  const environment = resolve(environmentRoot)
  const report = resolve(reportRoot)

  if (!isDirectChild(environmentsRoot, environment)) {
    throw new Error('Refusing cleanup outside an owned environment path')
  }
  if (!isDirectChild(reportsRoot, report) || basename(report) !== basename(environment)) {
    throw new Error('Report root must remain outside the environment root under owned reports')
  }
  await rm(environment, { recursive: true, force: true })
}
