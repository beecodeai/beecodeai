// VM acceptance for the desktop rename + clean install (task 44668).
// Runs in the nightly CI (ci-host.yml, package-build 之后) and manually. Boots a systemd VM via libvirt, installs the packaged build,
// then asserts the new naming contract, the sync/upgrade path, idempotent re-install and uninstall.
// An optional second package drives the upgrade + interruption recovery leg.
//
// Prereqs: KVM + libvirt (qemu:///system), passwordless sudo, cloud-localds, /usr/bin/qemu-img,
// virt-install, ssh key; PG_DATABASE_URL + PG_APP_DATABASE_URL in the environment.
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { startLocalAcceptanceEnvironment } from '../environment/local-environment.mjs'
import { postRpc } from '../environment/readiness.mjs'
import { assertLocalBridge, createVm, destrovVmQuiet, fileSha256, scpTo, ssh, sshScript, waitForSsh } from './vm.mjs'
import { run } from './vm.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(here, '..', '..', '..')
const BACKING_IMAGE = '/home/ubuntu/libvirt-images/noble-server-cloudimg-amd64.img'

function parseArgs(argv) {
  const out = { bridge: '192.168.122.1', deployment: 'hu', keepVm: false, keepEnv: false }
  for (let i = 0; i < argv.length; i += 1) {
    const name = argv[i]
    if (name === '--keep-vm') { out.keepVm = true; continue }
    if (name === '--keep-env') { out.keepEnv = true; out.keepVm = true; continue }
    const value = argv[i + 1]
    if (value === undefined) throw new Error('missing value for ' + name)
    i += 1
    if (name === '--bridge') out.bridge = value
    else if (name === '--deployment') out.deployment = value
    else if (name === '--package-dir') out.packageDir = value
    else if (name === '--next-package-dir') out.nextPackageDir = value
    else if (name === '--sha') out.sha = value
    else if (name === '--evidence-dir') out.evidenceDir = value
    else throw new Error('unknown argument ' + name)
  }
  for (const required of ['packageDir', 'sha']) {
    if (!out[required]) throw new Error('--' + required.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()) + ' is required')
  }
  return out
}

function requireEnv(name) {
  if (!process.env[name]) throw new Error(name + ' is required (source the PostgreSQL credential env first)')
}

function hashText(text) {
  return createHash('sha256').update(text).digest('hex')
}

function between(text, start, end) {
  const i = text.indexOf(start)
  const j = text.indexOf(end, i + start.length)
  if (i < 0 || j < 0) throw new Error('marker not found: ' + start + ' / ' + end)
  return text.slice(i + start.length, j)
}

function assertContains(hay, needle, label) {
  if (!hay.includes(needle)) throw new Error('assertion failed [' + label + ']: missing ' + JSON.stringify(needle))
}

function assertNotContains(hay, needle, label) {
  if (hay.includes(needle)) throw new Error('assertion failed [' + label + ']: unexpectedly has ' + JSON.stringify(needle))
}

async function until(check, options) {
  const deadline = Date.now() + options.timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((done) => setTimeout(done, options.intervalMs || 3000))
  }
  throw new Error('timeout waiting for ' + options.label)
}

function trySsh(ip, command) {
  try { return ssh(ip, command) } catch { return '' }
}

/** 把一个发布包目录里的 daemon + desktop + metadata 读出来，并校验 gitSha 与本轮 --sha 一致。 */
function readPackage(dir, sha) {
  const metadata = JSON.parse(readFileSync(join(dir, 'metadata.json'), 'utf8'))
  if (!metadata.gitSha.startsWith(sha)) {
    throw new Error('metadata.gitSha ' + metadata.gitSha + ' does not match --sha ' + sha)
  }
  return { buildId: metadata.buildId, gitSha: metadata.gitSha, dir }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  requireEnv('PG_DATABASE_URL')
  requireEnv('PG_APP_DATABASE_URL')
  assertLocalBridge(args.bridge)
  const pkg = readPackage(args.packageDir, args.sha)
  const nextPkg = args.nextPackageDir ? readPackage(args.nextPackageDir, args.sha) : null
  const evidenceDir = args.evidenceDir
    ? resolve(args.evidenceDir)
    : join(repoRoot, 'tmp', 'vm-desktop-install-evidence', new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(evidenceDir, { recursive: true })
  const record = (name, content) => { writeFileSync(join(evidenceDir, name), content); console.log('[evidence] ' + name) }
  const log = (message) => console.log('[vm-desktop-install] ' + message)

  const dep = args.deployment
  const unitBase = 'beecodeai-desktop-' + dep
  const libexec = '/usr/local/libexec/' + unitBase + '/beecodeai-desktop'
  const dataRoot = '/home/ubuntu/.beecodeai-' + dep
  const sshKey = readFileSync(join(homedir(), '.ssh', 'id_ed25519.pub'), 'utf8').trim()
  const runSuffix = String(Date.now()).slice(-6)
  const vm = { domain: 'desktop-' + runSuffix, dir: '/home/ubuntu/libvirt-images/44668-vm-desktop-install/' + runSuffix }

  let environment
  // 临时下载的原始字节；cleanup 在 try 外，所以容器必须定义在这里。
  const downloaded = new Map()
  // 清理必须 best-effort：它抛错会盖掉真正的失败原因，还会把 VM 留在运行态。
  const cleanup = async () => {
    if (environment && !args.keepEnv) {
      try { await environment.cleanup() } catch (error) { log('env cleanup failed: ' + (error && error.message ? error.message : String(error))) }
    }
    if (!args.keepVm) {
      try { destrovVmQuiet(vm.domain, vm.dir) } catch { /* ignore */ }
    }
    // 临时下载的原始字节不能留在系统临时目录里。
    for (const path of downloaded.values()) {
      try { rmSync(path, { force: true }) } catch { /* ignore */ }
    }
  }
  try {
    log('starting local acceptance environment on ' + args.bridge)
    // 只有 --keep-env（手工排查/截图流程）才保留环境目录与临时库；否则每次都留一份库，夜间跑会天天堆。
    environment = await startLocalAcceptanceEnvironment({ host: args.bridge, keepData: args.keepEnv === true }, { build: true })
    const serverUrl = environment.network.serverUrl
    if (new URL(serverUrl).hostname !== args.bridge) throw new Error('acceptance serverUrl is not reachable from the VM: ' + serverUrl)
    const rpc = (method, params) => postRpc(serverUrl, method, params, environment.humanToken)
    const artifactsRoot = join(environment.root, 'artifacts')
    log('server=' + serverUrl + ' buildId=' + pkg.buildId)

    const created = await rpc('computer/create', { name: 'vm-desktop-install ' + Date.now() })
    const computerId = created.computerId
    const installConfig = await rpc('computer/installConfig', { id: computerId })
    const configCode = installConfig.installOptions[0].daemonInstallConfig

    // 构建目录里存的是 storedFile（.zst）；服务目录同样按 storedFile 放，再走真实 /dl 取原始字节。
    const pkgMetadata = JSON.parse(readFileSync(join(args.packageDir, 'metadata.json'), 'utf8'))
    const storedOf = (file) =>
      pkgMetadata.files.find((entry) => entry.file === file)?.storedFile ?? file
    const ensureDownloaded = async (file) => {
      const cached = downloaded.get(file)
      if (cached) return cached
      const target = join(tmpdir(), 'vm-desktop-' + pkg.buildId + '-' + file)
      const response = await fetch(serverUrl + '/dl/' + pkg.buildId + '/' + file)
      if (!response.ok) throw new Error('/dl ' + file + ' HTTP ' + response.status)
      writeFileSync(target, Buffer.from(await response.arrayBuffer()))
      downloaded.set(file, target)
      return target
    }
    mkdirSync(join(artifactsRoot, pkg.buildId), { recursive: true })
    for (const file of ['beecodeai-linux-x64', 'beecodeai-desktop-linux-x64']) {
      copyFileSync(
        join(args.packageDir, storedOf(file)),
        join(artifactsRoot, pkg.buildId, storedOf(file)),
      )
    }
    copyFileSync(join(args.packageDir, 'metadata.json'), join(artifactsRoot, pkg.buildId, 'metadata.json'))
    const dlStatus = await fetch(serverUrl + '/dl/' + pkg.buildId + '/metadata.json').then((r) => r.status)
    if (dlStatus !== 200) throw new Error('/dl preflight failed with ' + dlStatus)

    log('creating ' + vm.domain)
    createVm({ name: vm.domain, vmDir: vm.dir, backingImage: BACKING_IMAGE, sshKey, hostname: 'desktop-install' })
    const ip = await waitForSsh(vm.domain)
    log(vm.domain + ' ready at ' + ip)

    // ---- A 干净安装 ----
    scpTo(ip, await ensureDownloaded('beecodeai-linux-x64'), '/home/ubuntu/beecodeai')
    scpTo(ip, await ensureDownloaded('beecodeai-desktop-linux-x64'), '/home/ubuntu/beecodeai-desktop')
    ssh(ip, 'chmod +x /home/ubuntu/beecodeai /home/ubuntu/beecodeai-desktop && sudo /home/ubuntu/beecodeai daemon install --deployment ' + dep + ' --config ' + JSON.stringify(configCode))
    await until(async () => trySsh(ip, 'systemctl is-active ' + unitBase + '.timer').trim() === 'active', { label: 'desktop timer', timeoutMs: 120000 })
    const aRaw = ssh(ip, 'echo M UNIT; systemctl cat ' + unitBase + '.service; echo M EXEC; systemctl show -p ExecStart --value ' + unitBase + '.service; echo M VERSION; ' + dataRoot + '/bin/beecodeai --version; echo M SHA; sudo sha256sum ' + libexec + '; echo M UNITS; systemctl list-units --all "beecodeai-*" --no-pager; echo M END')
    record('A-install.txt', aRaw)
    const aUnit = between(aRaw, 'M UNIT', 'M EXEC')
    const aExec = between(aRaw, 'M EXEC', 'M VERSION')
    const aVersion = between(aRaw, 'M VERSION', 'M SHA').trim()
    const aSha = between(aRaw, 'M SHA', 'M UNITS').trim().split(/\s+/)[0]
    const aUnits = between(aRaw, 'M UNITS', 'M END')
    assertContains(aExec, libexec, 'A exec libexec path')
    assertContains(aExec, 'tick', 'A exec runs tick')
    assertContains(aExec, dataRoot, 'A exec dataRoot')
    assertContains(aUnit, 'ExecStart="' + libexec + '" "tick" "--data-root" "' + dataRoot + '"', 'A unit ExecStart')
    assertContains(aUnit, 'Description=BeeCodeAI Desktop (' + dep + ')', 'A unit description')
    assertNotContains(aUnits, 'beecodeai-host-', 'A no legacy host units')
    if (aVersion !== pkg.buildId) throw new Error('A daemon version ' + aVersion + ' != ' + pkg.buildId)
    if (aSha !== fileSha256(await ensureDownloaded('beecodeai-desktop-linux-x64'))) throw new Error('A libexec sha mismatch')
    log('A clean install OK; libexec=' + libexec)

    // ---- B sync 与 root-tick ----
    await until(async () => Number(trySsh(ip, 'sudo journalctl -u ' + unitBase + '.service --no-pager | grep -c "action=none installedBuildId=' + pkg.buildId + '" || true').trim()) > 0, { label: 'desktop sync tick', timeoutMs: 180000, intervalMs: 5000 })
    const bRaw = ssh(ip, 'echo M JOURNAL; sudo journalctl -u ' + unitBase + '.service --no-pager --since "-10min"; echo M END')
    record('B-sync.txt', bRaw)
    const bJournal = between(bRaw, 'M JOURNAL', 'M END')
    assertContains(bJournal, 'desktop/sync', 'B sync endpoint in log')
    assertContains(bJournal, 'action=none installedBuildId=' + pkg.buildId, 'B sync action none')
    assertContains(bJournal, 'root-tick completed', 'B root-tick completed')
    assertNotContains(bJournal, 'root-tick failed', 'B root-tick has no failure')
    assertNotContains(bJournal, 'unknown command', 'B no unknown command')
    log('B sync OK')

    // ---- C 对外接口 ----
    const cRaw = ssh(ip, 'echo M STATUS; ' + dataRoot + '/bin/beecodeai --json daemon status; echo M INSPECT; ' + dataRoot + '/bin/beecodeai --json daemon inspect --data-root ' + dataRoot + ' --desktop-executable ' + libexec + '; echo M END')
    record('C-interfaces.txt', cRaw)
    const status = JSON.parse(between(cRaw, 'M STATUS', 'M INSPECT').trim())
    const inspect = JSON.parse(between(cRaw, 'M INSPECT', 'M END').trim())
    if (!status.desktop) throw new Error('C1 status has no desktop section')
    if (status.desktop.unit !== unitBase + '.service') throw new Error('C1 desktop.unit ' + status.desktop.unit)
    if (status.desktop.timerActive !== true) throw new Error('C1 desktop.timerActive ' + status.desktop.timerActive)
    if (status.desktop.installedBuildId !== undefined) throw new Error('C1 desktop must not carry daemon fields')
    if (!status.desktop.binaryBuildId) throw new Error('C1 desktop.binaryBuildId must be non-empty (desktop build read via version)')
    if (status.daemonBinary.installedBuildId !== pkg.buildId) throw new Error('C2 daemonBinary.installedBuildId ' + status.daemonBinary.installedBuildId)
    if (inspect.buildId !== pkg.buildId) throw new Error('C3 inspect buildId ' + inspect.buildId)
    const daemonUnit = 'beecodeai-daemon-' + dep + '.service'
    if (inspect.service.path !== '/etc/systemd/system/' + daemonUnit) throw new Error('C3 inspect service.path ' + inspect.service.path)
    const c4 = sshScript(ip, [
      'set -e',
      'sudo cat /etc/systemd/system/' + daemonUnit + ' > /tmp/unit-content.txt',
      dataRoot + '/bin/beecodeai --json daemon inspect --data-root ' + dataRoot + ' --desktop-executable ' + libexec + ' > /tmp/inspect.json',
      "python3 - <<'PY'",
      'import json',
      "d = json.load(open('/tmp/inspect.json'))",
      "open('/tmp/inspect-content.txt', 'w').write(d['service']['content'])",
      'PY',
      'diff /tmp/unit-content.txt /tmp/inspect-content.txt && echo C4_UNIT_CONTENT_IDENTICAL',
    ].join('\n'))
    record('C4-unit-vs-inspect.txt', c4)
    assertContains(c4, 'C4_UNIT_CONTENT_IDENTICAL', 'C4 unit == inspect service.content')
    log('C interfaces OK')

    // ---- D 幂等重装（不带 --config：保留配置，不 Enroll）----
    const beforeD = ssh(ip, 'echo M SHA; sudo sha256sum ' + libexec + '; echo M CONFIG; sha256sum ' + dataRoot + '/daemon-config.json; echo M END')
    ssh(ip, 'sudo /home/ubuntu/beecodeai daemon install --deployment ' + dep)
    const afterD = ssh(ip, 'echo M SHA; sudo sha256sum ' + libexec + '; echo M CONFIG; sha256sum ' + dataRoot + '/daemon-config.json; echo M TIMER; systemctl is-active ' + unitBase + '.timer; echo M UNITS; systemctl list-timers "' + unitBase + '.timer" --no-pager; echo M END')
    record('D-reinstall.txt', 'BEFORE\n' + beforeD + '\nAFTER\n' + afterD)
    const dShaBefore = between(beforeD, 'M SHA', 'M CONFIG').trim().split(/\s+/)[0]
    const dConfigBefore = between(beforeD, 'M CONFIG', 'M END').trim().split(/\s+/)[0]
    const dShaAfter = between(afterD, 'M SHA', 'M CONFIG').trim().split(/\s+/)[0]
    const dConfigAfter = between(afterD, 'M CONFIG', 'M TIMER').trim().split(/\s+/)[0]
    const dTimer = between(afterD, 'M TIMER', 'M UNITS').trim()
    if (dShaBefore !== dShaAfter) throw new Error('D reinstall changed libexec sha')
    if (dConfigBefore !== dConfigAfter) throw new Error('D reinstall changed daemon-config.json')
    if (dTimer !== 'active') throw new Error('D timer not active after reinstall')
    log('D idempotent reinstall OK')

    // ---- D2 带 --config 重新配置：轮换 token、旧 token 401、旧隧道实例被替换 ----
    const beforeD2 = await rpc('computer/status', { id: computerId })
    if (beforeD2.online !== true) throw new Error('D2 computer must be online before reconfigure')
    const d2 = sshScript(ip, [
      'set -e',
      "python3 - <<'PY' > /tmp/old-token",
      'import json',
      "d = json.load(open('" + dataRoot + "/daemon-config.json'))",
      "print(d['computerToken'])",
      'PY',
      'chmod 600 /tmp/old-token',
      'sudo /home/ubuntu/beecodeai daemon install --deployment ' + dep + ' --config ' + JSON.stringify(configCode),
      'OLD=$(cat /tmp/old-token)',
      "STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X POST '" + serverUrl + "/api/daemon/computer/heartbeat' -H \"authorization: Computer $OLD\" -H 'content-type: application/json' -d '{\"computerId\":" + computerId + ",\"instanceId\":\"stale\"}')",
      'rm -f /tmp/old-token',
      'echo M TOKEN_STATUS=$STATUS',
      'echo M CONFIG; sha256sum ' + dataRoot + '/daemon-config.json',
      'echo M END',
    ].join('\n'))
    record('D2-reconfigure.txt', d2)
    const d2TokenStatus = between(d2, 'M TOKEN_STATUS=', 'M CONFIG').trim()
    if (d2TokenStatus !== '401') throw new Error('D2 old token status ' + d2TokenStatus)
    const d2Config = between(d2, 'M CONFIG', 'M END').trim().split(/\s+/)[0]
    if (d2Config === dConfigAfter) throw new Error('D2 reconfigure did not change daemon-config.json')
    await until(async () => {
      const status = await rpc('computer/status', { id: computerId })
      return status.online === true && status.instanceId !== beforeD2.instanceId
    }, { label: 'D2 daemon online with new instance', timeoutMs: 120000, intervalMs: 3000 })
    log('D2 reconfigure rotation OK (old token 401, instance replaced)')

    // ---- E 升级 + 中断恢复（可选，需要第二个包）----
    if (nextPkg) {
      if (nextPkg.buildId === pkg.buildId) throw new Error('--next-package-dir has the same buildId')
      // 下一版同样按自己的清单准备对象：盘上是 storedFile（.zst），服务目录也按它放。
      const nextMetadata = JSON.parse(readFileSync(join(args.nextPackageDir, 'metadata.json'), 'utf8'))
      const nextStoredOf = (file) =>
        nextMetadata.files.find((entry) => entry.file === file)?.storedFile ?? file
      mkdirSync(join(artifactsRoot, nextPkg.buildId), { recursive: true })
      copyFileSync(
        join(args.nextPackageDir, nextStoredOf('beecodeai-linux-x64')),
        join(artifactsRoot, nextPkg.buildId, nextStoredOf('beecodeai-linux-x64')),
      )
      copyFileSync(join(args.nextPackageDir, 'metadata.json'), join(artifactsRoot, nextPkg.buildId, 'metadata.json'))
      const accepted = await rpc('computer/upgradeDaemon', { id: computerId, buildId: nextPkg.buildId })
      if (!accepted.accepted) throw new Error('E upgradeDaemon not accepted')
      let killed = false
      let killDetail = ''
      await until(async () => {
        const hasBak = trySsh(ip, 'test -f ' + dataRoot + '/bin/beecodeai.bak && echo yes || echo no').trim() === 'yes'
        if (!hasBak) return false
        const pid = trySsh(ip, 'systemctl show -p MainPID --value ' + unitBase + '.service').trim()
        if (!/^[0-9]+$/.test(pid) || Number(pid) <= 0) return false
        const exe = trySsh(ip, 'sudo readlink /proc/' + pid + '/exe').trim()
        if (exe !== libexec) return false
        ssh(ip, 'sudo kill -9 ' + pid)
        killDetail = 'at=' + new Date().toISOString() + ' MainPID=' + pid + ' exe=' + exe
        killed = true
        return true
      }, { label: 'interrupt desktop run mid-apply', timeoutMs: 180000, intervalMs: 1000 })
      if (!killed) throw new Error('E failed to interrupt the desktop run')
      await until(async () => {
        const version = trySsh(ip, dataRoot + '/bin/beecodeai --version').trim()
        const bak = trySsh(ip, 'test -f ' + dataRoot + '/bin/beecodeai.bak && echo yes || echo no').trim()
        const timer = trySsh(ip, 'systemctl is-active ' + unitBase + '.timer').trim()
        return version === nextPkg.buildId && bak === 'no' && timer === 'active'
      }, { label: 'post-interrupt convergence', timeoutMs: 180000, intervalMs: 3000 })
      const eRaw = ssh(ip, 'echo M VERSION; ' + dataRoot + '/bin/beecodeai --version; echo M BAK; test -f ' + dataRoot + '/bin/beecodeai.bak && echo yes || echo no; echo M TIMER; systemctl is-active ' + unitBase + '.timer; echo M JOURNAL; sudo journalctl -u ' + unitBase + '.service --no-pager --since "-8min"; echo M END')
      record('E-upgrade-interrupt.txt', 'kill: ' + killDetail + '\n' + eRaw)
      const eVersion = between(eRaw, 'M VERSION', 'M BAK').trim()
      const eBak = between(eRaw, 'M BAK', 'M TIMER').trim()
      const eJournal = between(eRaw, 'M JOURNAL', 'M END')
      if (eVersion !== nextPkg.buildId) throw new Error('E final version ' + eVersion)
      if (eBak !== 'no') throw new Error('E .bak not cleaned')
      assertContains(eJournal, 'found uncommitted .bak', 'E recovery from .bak')
      assertContains(eJournal, 'action=none installedBuildId=' + nextPkg.buildId, 'E post-recovery tick')
      log('E upgrade + interruption OK')
    } else {
      log('E skipped (no --next-package-dir)')
    }

    // ---- G Heavy 执行环境（在 VM 内跑，验的是安装后的部署而不是工作区二进制）----
    // heavy 需要真实 session context：用本轮 install 的 computer token 造一个，
    // taskId/sessionId 只用于计算 session wrapper 目录（heavy 只在本地 daemon 侧执行）。
    const daemonRuntime = JSON.parse(ssh(ip, 'cat ' + dataRoot + '/daemon.runtime.json'))
    // 令牌从 VM 内 daemon 自己的配置读： enrollment 后 daemon 才持有可用 token。
    const computerConfig = JSON.parse(ssh(ip, 'cat ' + dataRoot + '/daemon-config.json'))
    const heavyContext = Buffer.from(
      JSON.stringify({
        serverUrl: computerConfig.serverUrl,
        daemonUrl: 'http://127.0.0.1:' + daemonRuntime.port,
        sessionId: 424242,
        agentId: 1,
        taskId: 45857,
        computerToken: computerConfig.computerToken,
      }),
    ).toString('base64url')
    const heavyRun = run(
      'bun',
      [
        'daemon/scripts/verify-heavy-environment.ts',
        '--ssh',
        'ubuntu@' + ip,
        '--binary',
        dataRoot + '/bin/beecodeai',
        '--session-context',
        heavyContext,
      ],
      { cwd: repoRoot },
    )
    record('G-heavy-environment.txt', heavyRun)
    const heavyReport = JSON.parse(heavyRun)
    if (heavyReport.ok !== true) throw new Error('G heavy verification did not pass')
    log('G heavy environment OK (buildId=' + heavyReport.buildId + ')')
    // ---- F 卸载 ----
    ssh(ip, 'sudo ' + dataRoot + '/bin/beecodeai daemon uninstall')
    const fRaw = ssh(ip, 'echo M UNITS; systemctl list-units --all "beecodeai-*" --no-pager; echo M FILES; sudo ls -la /etc/systemd/system/ | grep -c "' + unitBase + '" || true; echo M DATA; test -d ' + dataRoot + ' && echo present || echo missing; echo M END')
    record('F-uninstall.txt', fRaw)
    const fUnits = between(fRaw, 'M UNITS', 'M FILES')
    const fFiles = between(fRaw, 'M FILES', 'M DATA').trim()
    const fData = between(fRaw, 'M DATA', 'M END').trim()
    assertNotContains(fUnits, unitBase, 'F units removed')
    if (fFiles !== '0') throw new Error('F unit files left behind: ' + fFiles)
    if (fData !== 'present') throw new Error('F data root was removed')
    log('F uninstall OK')

    record('summary.json', JSON.stringify({
      productSha: pkg.gitSha,
      buildId: pkg.buildId,
      nextBuildId: nextPkg ? nextPkg.buildId : null,
      serverUrl,
      webappUrl: environment.network.webappUrl,
      computerId,
      deployment: dep,
      unitBase,
      evidenceDir,
    }, null, 2))
    log('all assertions passed; evidence at ' + evidenceDir)
  } finally {
    await cleanup()
  }
}

main().catch((error) => {
  console.error('[vm-desktop-install] FAILED: ' + (error && error.message ? error.message : String(error)))
  process.exit(1)
})
