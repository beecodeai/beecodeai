import { packageDaemonArtifacts, DAEMON_TARGETS } from '../deploy/daemon-artifacts.mjs'
import { join } from 'node:path'
const root = 'tmp/verify'
const targets = Object.keys(DAEMON_TARGETS)
const desktopByTarget = {}
for (const target of targets) {
  const d = DAEMON_TARGETS[target]
  if (d.platform === 'windows') continue
  desktopByTarget[target] = { binaryPath: join(root, 'desktop', 'beecodeai-desktop-' + d.platform + '-' + d.architecture) }
}
const metadata = packageDaemonArtifacts({
  buildId: '20261215074938-ed920b76b6b6',
  gitSha: 'ed920b76b6b6',
  rawDir: join(root, 'raw'),
  outputDir: join(root, 'out'),
  targets,
  desktopByTarget,
  windowsDesktop: { setupPath: join(root, 'win', 'beecodeai-setup-windows-x64.exe'), feedDir: join(root, 'win') },
  appPath: join(root, 'src', 'beecodeai-app-android.apk'),
})
console.log('files', metadata.files.length)
for (const f of metadata.files) console.log([f.file, f.kind, f.storedFile, f.sha256.slice(0,8), f.size, f.storedSize, f.storedSha256.slice(0,8)].join(' '))