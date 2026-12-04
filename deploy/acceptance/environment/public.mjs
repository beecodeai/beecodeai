import { buildMarker } from './product-config.mjs'

export { buildProducts } from './commands.mjs'
export {
  enrollComputerForAcceptance,
  parseDaemonInstallConfig,
  prepareComputerIdentity,
  readDeferredComputerId,
} from './computer-identity.mjs'
export { startLocalAcceptanceEnvironment } from './local-environment.mjs'
export { acceptanceLoginLine, buildAcceptanceLoginUrl } from './local-environment.mjs'
export {
  assertPortAvailable,
  detectReachableHost,
  parseEnvironmentArguments as parseArguments,
  resolveAcceptanceNetwork,
} from './network.mjs'
export {
  buildDaemonRuntimeConfiguration,
  buildProductEnvironment,
  buildServerRuntimeConfiguration,
} from './product-config.mjs'
export {
  assertDaemonStatus,
  assertServerHealth,
  waitForWebSocketReady,
} from './readiness.mjs'

export function buildNetworkMarker(network, dataRoot, databaseName) {
  return buildMarker('LOCAL_ACCEPTANCE_NETWORK', network, dataRoot, databaseName)
}

export function buildReadyMarker(network, dataRoot, databaseName) {
  return buildMarker('LOCAL_ACCEPTANCE_READY', network, dataRoot, databaseName)
}
