export function daemonMethodRequiresComputer(method: string): boolean {
  return !(method.startsWith('daemon/runtimeWorker/') || method.startsWith('daemon/acceptance/'))
}
