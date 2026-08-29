import { cleanupOwnedEnvironment } from './cleanup.mjs'
import { assertPortAvailable } from './network.mjs'
import { stopOwnedProcess } from './process-tree.mjs'

export async function cleanupEnvironment({
  server,
  webapp,
  daemonSupervisor,
  repositoryTmpRoot,
  environmentRoot,
  reportRoot,
  keepData,
  ports,
  portHosts,
  cleanupDatabase,
}) {
  const errors = []
  for (const operation of [
    () => daemonSupervisor?.stop(),
    () => webapp && stopOwnedProcess(webapp),
    () => server && stopOwnedProcess(server),
  ]) {
    try {
      await operation()
    } catch (error) {
      errors.push(error)
    }
  }
  for (const [index, port] of (ports ?? []).entries()) {
    try {
      await assertPortAvailable(port, portHosts?.[index] ?? '127.0.0.1')
    } catch (error) {
      errors.push(error)
    }
  }
  if (!keepData && cleanupDatabase) {
    try {
      await cleanupDatabase()
    } catch (error) {
      errors.push(error)
    }
  }
  if (!keepData && environmentRoot) {
    try {
      await cleanupOwnedEnvironment({ repositoryTmpRoot, environmentRoot, reportRoot })
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length > 0) throw new AggregateError(errors, 'Runtime test environment cleanup failed')
}
