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
      // 每个验收环境使用独立 artifacts 根：宿主 /dl 只读该目录，避免与其它环境/生产共用。
      BEECODEAI_SERVER_ARTIFACTS_DIR:
        process.env.BEECODEAI_SERVER_ARTIFACTS_DIR ??
        (typeof layout === 'string' ? join(layout, 'artifacts') : layout.artifactsRoot),
      // /dl 首次下载要把 .zst 解压成原件后落盘，没有这个目录就没有「只解压一次」。
      BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR:
        process.env.BEECODEAI_SERVER_ARTIFACTS_CACHE_DIR ??
        (typeof layout === 'string' ? join(layout, 'artifacts-cache') : layout.artifactsCacheRoot),
      BEECODEAI_SERVER_BOOTSTRAP_CODE:
        process.env.BEECODEAI_SERVER_BOOTSTRAP_CODE ?? 'accept01',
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
      // 每个验收环境是同一 webapp 项目的独立实例（独立端口、数据目录），允许并发启动；
      // Vite 8.4.4 起同项目第二个 preview 会被 command lock 拒绝，这里显式绕过。
      '--bypass-lock',
    ],
  }
}

export function buildDaemonRuntimeConfiguration(network, layout, computerConfig) {
  const daemonDataRoot = typeof layout === 'string' ? join(layout, 'daemon') : layout.daemonDataRoot
  return {
    command: 'bun',
    config: computerConfig,
    entryArgs: ['dist/index.js'],
    env: {
      BEECODEAI_ENV: 'acceptance',
      BEECODEAI_DIR: daemonDataRoot,
      HOST: network.daemonBindHost,
      PORT: String(network.daemonPort),
      BEECODEAI_PORT: String(network.daemonPort),
      // 兜底：验收环境用 5 分钟 idle（共享环境人工操作间隔常 >2 分钟）；主修复是 verifier 的 runCase 在 finally 关闭 task。
      BEECODEAI_IDLE_TIMEOUT_MS: process.env.BEECODEAI_IDLE_TIMEOUT_MS ?? '300000',
      // 验收环境的数据根落在宿主机的工作盘上，而那块盘还背着同机其它任务的构建产物与镜像，
      // 常年贴着 85% 的告警线浮动：默认阈值下「运行正常」这条断言会随宿主机占用红，
      // 和验收环境自己要验的链路无关（2026-12-16 夜间 webapp:acceptance-env 就是这么红的）。
      // 这里只声明这个环境自己的灵敏度，block（95%）不动，仍然是产品信号。
      BEECODEAI_DISK_WARNING_PERCENT: process.env.BEECODEAI_DISK_WARNING_PERCENT ?? '90',
    },
  }
}

export function buildProductEnvironment() {
  return { ...process.env }
}

export function buildMarker(label, network, dataRoot, databaseName) {
  return `${label} ${JSON.stringify({
    serverUrl: network.serverUrl,
    daemonUrl: network.daemonUrl,
    webappUrl: network.webappUrl,
    serverPort: network.serverPort,
    daemonPort: network.daemonPort,
    webappPort: network.webappPort,
    dataRoot,
    databaseName,
  })}`
}

export function daemonConfigPath(layout) {
  return join(layout.daemonDataRoot, 'daemon-config.json')
}
