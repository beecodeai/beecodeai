import { join } from 'node:path'
import process from 'node:process'

export function buildServerRuntimeConfiguration(network, layout, databaseUrl) {
  const attachmentRoot =
    typeof layout === 'string' ? join(layout, 'attachments') : layout.attachmentRoot
  return {
    env: {
      BEECODEAI_SERVER_ENV: 'acceptance',
      BEECODEAI_SERVER_HOST: network.serverBindHost,
      BEECODEAI_SERVER_PORT: String(network.serverPort),
      BEECODEAI_SERVER_PUBLIC_URL: network.serverUrl,
      BEECODEAI_SERVER_DATABASE_URL: databaseUrl,
      BEECODEAI_SERVER_DATABASE_POOL_MAX: '2',
      BEECODEAI_SERVER_ATTACHMENT_DIR: attachmentRoot,
    },
    viteEnv: { BEECODEAI_ACCEPTANCE_SERVER_URL: network.daemonServerUrl },
    viteArgs: [
      'preview',
      '--config',
      'tests/e2e/system/vite-preview.config.mjs',
      '--host',
      network.publicHost,
      '--port',
      String(network.webappPort),
      '--strictPort',
    ],
  }
}

export function buildDaemonRuntimeConfiguration(network, layout, computerId) {
  const daemonDataRoot = typeof layout === 'string' ? join(layout, 'daemon') : layout.daemonDataRoot
  const homeRoot = typeof layout === 'string' ? join(layout, 'home') : layout.homeRoot
  return {
    command: 'bun',
    config: { computerId, serverUrl: network.daemonServerUrl },
    entryArgs: ['dist/index.js'],
    env: {
      BEECODEAI_ENV: 'acceptance',
      BEECODEAI_DIR: daemonDataRoot,
      HOME: homeRoot,
      HOST: network.daemonBindHost,
      PORT: String(network.daemonPort),
      BEECODEAI_PORT: String(network.daemonPort),
    },
  }
}

export function buildAcceptanceLoginProfile(path) {
  return `export PATH="$PATH":'${path.replaceAll("'", `'"'"'`)}'\n`
}

export function buildProductEnvironment() {
  return { ...process.env }
}

export function buildMarker(label, network, dataRoot) {
  return `${label} ${JSON.stringify({
    serverUrl: network.serverUrl,
    daemonUrl: network.daemonUrl,
    webappUrl: network.webappUrl,
    serverPort: network.serverPort,
    daemonPort: network.daemonPort,
    webappPort: network.webappPort,
    dataRoot,
  })}`
}

export function daemonConfigPath(layout) {
  return join(layout.daemonDataRoot, 'daemon-config.json')
}
