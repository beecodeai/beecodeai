import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const forbiddenTokens = [
  'BEECODEAI_DAEMON_URL',
  'PLAYWRIGHT_DAEMON_HOST',
  'QA_DAEMON_PORT',
  'daemon_host',
  'daemon_port',
  'getDaemonUrl',
  'setDaemonUrl',
  'clearDaemonUrl',
  'client.daemon',
  'useDaemonStore',
  'DaemonModule',
  'daemon-store',
  '/api/upload',
  '/uploads/',
  '/devices/system-info',
  '/devices/security',
  '?daemon=',
]

const forbiddenPatterns = [
  { label: 'legacy WebSocket path /ws/stream', pattern: /(?<!\/api)\/ws\/stream/ },
  {
    label: 'legacy /daemon product route',
    pattern: /(?:path\s*=\s*["']\/daemon(?:\/|["'])|(?:navigate|href)\s*\(\s*["']\/daemon)/,
  },
  {
    label: 'hard-coded Daemon business URL',
    pattern: /https?:\/\/(?:daemon|localhost:\d+|127\.0\.0\.1:\d+)\/api\//,
  },
]

const transportPattern =
  /\b(?:fetch\s*\(|new\s+WebSocket\s*\(|new\s+EventSource\s*\(|new\s+XMLHttpRequest\s*\()/
const transportAllow = new Set([
  'src/lib/sdk/http-transport.ts',
  'src/lib/sdk/ws-transport.ts',
  // 本机画面流（fMP4）：取的是 App 插件给的一次性流地址，不是 Server RPC / daemon 通道。
  'src/lib/sdk/local-stream.ts',
  // PDF 导出把 <img> 资源 fetch 成 blob 再降采样：canvas 直绘远程图会污染画布，toDataURL 抛 SecurityError。
  // URL 可能是 Server 签名文件地址，也可能是 Markdown 里的外部图片；这是资源取回，不是 Server RPC / daemon transport。
  'src/components/attachment-preview/export-markdown-pdf.ts',
  // 系统分享把 content:// 读成 File：读的是本机提供方的内容，不是 Server RPC / daemon transport。
  'src/services/share-target-native.ts',
  // 一次性 vendor 工具：从官方 PDF.js release 下载 zip 重建归档，不是 Webapp 运行时传输。
  'scripts/vendor-pdfjs-viewer.mjs',
  // Android acceptance runner uses Node HTTP(S) only for the local fake Server evidence endpoint, not product transport.
  // ST-9 real-device runner talks to the explicit LAN Server and its loopback scripted provider.
  'scripts/playwright-android/st9-real-device-ui.mjs',
  'scripts/playwright-android/st9-real-device-ui.test.mjs',
  'tests/e2e/run-computer-e2e.mjs',
  // webapp 真实 E2E 的本地会话事件观察器（测试专用，镜像 deploy verifier 行为）。
  'tests/e2e/real/session-observer.mjs',
  // Real E2E uses route.fetch/fulfill only for a pre-registered waiter on the page's original RPC,
  // so the Webapp consumes the exact real Server response while the test captures its body.
  'tests/e2e/real/04-agent-crud.spec.ts',
  'tests/e2e/real/06-comment-workflow-collection.spec.ts',
  // Human protocol acceptance opens explicit independent Sessions and authenticated sockets.
  'tests/e2e/real/07-human-session-comments.spec.ts',
  // Strict fake evidence replays the page's exact signed image response after asserting its bytes.
  'tests/e2e/task-session.spec.ts',
  // Strict protocol evidence directly probes anonymous and independent authenticated WebSocket handshakes.
  'tests/e2e/strict-human-protocol.spec.ts',
  'tests/helpers/fake-relay-ws.ts',
  'tests/unit/lib/sdk/computer.test.ts',
  'tests/unit/lib/sdk/http-transport-upload.test.ts',
  // Acceptance fake Server contract test probes only its local test process.
  'tests/unit/scripts/fake-computer-server.test.ts',
  'tests/unit/lib/sdk/ws-transport.test.ts',
  'tests/unit/services/session-relay-ws.acceptance.test.ts',
  // These strings are user-authored Agent delivery scripts executed by Server, not Webapp transport.
  'src/components/agents/message-delivery-script-field.tsx',
  'tests/unit/components/recurring-settings.test.ts',
  'tests/unit/components/tasks/task-agent-sheet.test.tsx',
  'tests/unit/lib/sdk/agent.test.ts',
  'tests/unit/services/agent-store.test.ts',
  // Negative assertions prove Attachment preview never falls back to direct fetch.
  'tests/unit/components/use-text-attachment.test.tsx',
])

const tokenAllow = new Map([
  ['tests/unit/services/server-url.test.ts', new Set(['BEECODEAI_DAEMON_URL', '?daemon='])],
])

const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
  encoding: 'utf8',
}).trim()
const trackedFiles = execFileSync(
  'git',
  [
    '-C',
    repoRoot,
    'ls-files',
    'webapp/src',
    'webapp/tests',
    'webapp/scripts',
    'webapp/README.md',
    'README.md',
  ],
  { encoding: 'utf8' },
)
  .trim()
  .split('\n')
  .filter(Boolean)
  .filter((file) => file !== 'webapp/scripts/check-server-only.mjs')

const files = trackedFiles.map((repoPath) => ({
  repoPath,
  file: repoPath.startsWith('webapp/') ? repoPath.slice('webapp/'.length) : `../${repoPath}`,
}))

const violations = []
for (const { file, repoPath } of files) {
  let text
  try {
    text = readFileSync(join(repoRoot, repoPath), 'utf8')
  } catch {
    continue
  }
  for (const token of forbiddenTokens) {
    if (text.includes(token) && !tokenAllow.get(file)?.has(token)) {
      violations.push(`${file}: ${token}`)
    }
  }
  for (const { label, pattern } of forbiddenPatterns) {
    if (pattern.test(text)) violations.push(`${file}: ${label}`)
  }
  if (transportPattern.test(text) && !transportAllow.has(file)) {
    violations.push(
      `${file}: direct fetch/WebSocket/EventSource/XMLHttpRequest outside SDK transport`,
    )
  }
}

if (violations.length > 0) {
  console.error(`Server-only boundary violations:\n${violations.join('\n')}`)
  process.exit(1)
}
console.log(`Server-only boundary passed across ${files.length} tracked Webapp files.`)
