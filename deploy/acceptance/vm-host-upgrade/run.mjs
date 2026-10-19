// VM acceptance for the host-upgrade compatibility scenario (task 44220).
// Manual run only; NOT part of CI. Starts a local acceptance Server, boots two systemd VMs via
// libvirt, installs the main build, drives a real hostSync upgrade to the target build, then runs
// the installer path and an interruption test. Every A-E claim is asserted in this script.
//
// Prereqs: KVM + libvirt (qemu:///system), passwordless sudo, cloud-localds, /usr/bin/qemu-img,
// virt-install, ssh key; PG17_DATABASE_URL + PG17_APP_DATABASE_URL in the environment.
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { startLocalAcceptanceEnvironment } from '../environment/local-environment.mjs'
import { postRpc } from '../environment/readiness.mjs'
import { assertLocalBridge, createVm, destrovVmQuiet, fileSha256, run, scpTo, ssh, sshScript, waitForSsh } from './vm.mjs'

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
    else if (name === '--main-binary') out.mainBinary = value
    else if (name === '--main-sha') out.mainSha = value
    else if (name === '--new-package-dir') out.newPackageDir = value
    else if (name === '--sha') out.sha = value
    else if (name === '--evidence-dir') out.evidenceDir = value
    else throw new Error('unknown argument ' + name)
  }
  for (const required of ['mainBinary', 'mainSha', 'newPackageDir', 'sha']) {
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
    await new Promise((resolvePromise) => setTimeout(resolvePromise, options.intervalMs || 3000))
  }
  throw new Error('timeout waiting for ' + options.label)
}

function trySsh(ip, command) {
  try { return ssh(ip, command) } catch { return '' }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  requireEnv('PG17_DATABASE_URL')
  requireEnv('PG17_APP_DATABASE_URL')
  assertLocalBridge(args.bridge)
  const mainVersion = run(args.mainBinary, ['--version']).trim()
  if (!mainVersion.endsWith(args.mainSha.slice(0, 12))) {
    throw new Error('main binary --version ' + mainVersion + ' does not match --main-sha suffix ' + args.mainSha.slice(0, 12))
  }
  const mainBinarySha = fileSha256(args.mainBinary)
  const metadata = JSON.parse(readFileSync(join(args.newPackageDir, 'metadata.json'), 'utf8'))
  const newBuildId = metadata.buildId
  if (!metadata.gitSha.startsWith(args.sha)) throw new Error('metadata.gitSha ' + metadata.gitSha + ' does not match --sha ' + args.sha)
  const evidenceDir = args.evidenceDir ? resolve(args.evidenceDir) : join(repoRoot, 'tmp', 'vm-host-upgrade-evidence', new Date().toISOString().replace(/[:.]/g, '-'))
  mkdirSync(evidenceDir, { recursive: true })
  const record = (name, content) => { writeFileSync(join(evidenceDir, name), content); console.log('[evidence] ' + name) }
  const log = (message) => console.log('[vm-host-upgrade] ' + message)
  log('main version=' + mainVersion + ' mainBinarySha=' + mainBinarySha + ' target buildId=' + newBuildId)

  const sshKey = readFileSync(join(homedir(), '.ssh', 'id_ed25519.pub'), 'utf8').trim()
  const vmRoot = '/home/ubuntu/libvirt-images/44220-vm-host-upgrade'
  const runSuffix = String(Date.now()).slice(-6)
  const vm1 = { domain: 'hu-main-' + runSuffix, dir: join(vmRoot, 'main-' + runSuffix), dep: args.deployment }
  const vm2 = { domain: 'hu-int-' + runSuffix, dir: join(vmRoot, 'int-' + runSuffix), dep: args.deployment }
  const hostUnit = 'beecodeai-host-' + vm1.dep
  const hostUnit2 = 'beecodeai-host-' + vm2.dep
  const dataRoot = '/home/ubuntu/.beecodeai-' + vm1.dep
  const dataRoot2 = '/home/ubuntu/.beecodeai-' + vm2.dep

  let environment
  const cleanup = async () => {
    if (environment && !args.keepEnv) await environment.cleanup()
    if (!args.keepVm) {
      destrovVmQuiet(vm1.domain, vm1.dir)
      destrovVmQuiet(vm2.domain, vm2.dir)
    }
  }
  try {
    log('starting local acceptance environment on ' + args.bridge)
    environment = await startLocalAcceptanceEnvironment({ host: args.bridge, keepData: true }, { build: true })
    const serverUrl = environment.network.serverUrl
    if (new URL(serverUrl).hostname !== args.bridge) throw new Error('acceptance serverUrl is not reachable from the VM: ' + serverUrl)
    const rpc = (method, params) => postRpc(serverUrl, method, params, environment.humanToken)
    const artifactsRoot = join(environment.root, 'artifacts')
    log('server=' + serverUrl + ' webapp=' + environment.network.webappUrl + ' environmentRoot=' + environment.root)

    const created = await rpc('computer/create', { name: 'vm-host-upgrade-main ' + Date.now() })
    const computerId = created.computerId
    const installConfig = await rpc('computer/installConfig', { id: computerId })
    if (new URL(installConfig.serverUrl).hostname !== args.bridge) throw new Error('installConfig serverUrl not reachable from VM: ' + installConfig.serverUrl)
    const configCode = installConfig.daemonInstallConfig

    mkdirSync(join(artifactsRoot, newBuildId), { recursive: true })
    copyFileSync(join(args.newPackageDir, 'beecodeai-linux-x64.tar.gz'), join(artifactsRoot, newBuildId, 'beecodeai-linux-x64.tar.gz'))
    copyFileSync(join(args.newPackageDir, 'metadata.json'), join(artifactsRoot, newBuildId, 'metadata.json'))
    const dlStatus = await fetch(serverUrl + '/dl/' + newBuildId + '/metadata.json').then((response) => response.status)
    if (dlStatus !== 200) throw new Error('/dl preflight failed with ' + dlStatus)

    log('creating ' + vm1.domain)
    createVm({ name: vm1.domain, vmDir: vm1.dir, backingImage: BACKING_IMAGE, sshKey, hostname: 'hu-main' })
    const ip1 = await waitForSsh(vm1.domain)
    log(vm1.domain + ' ready at ' + ip1)

    // ---- A baseline ----
    scpTo(ip1, args.mainBinary, '/home/ubuntu/beecodeai-main')
    ssh(ip1, 'chmod +x /home/ubuntu/beecodeai-main && sudo /home/ubuntu/beecodeai-main daemon install --deployment ' + vm1.dep + " --config '" + configCode + "'")
    await until(async () => trySsh(ip1, 'systemctl is-active ' + hostUnit + '.timer').trim() === 'active', { label: 'host timer', timeoutMs: 90000 })
    const aRaw = ssh(ip1, 'echo M UNIT; systemctl cat ' + hostUnit + '.service; echo M EXEC; systemctl show -p ExecStart --value ' + hostUnit + '.service; echo M VERSION; ' + dataRoot + '/bin/beecodeai --version; echo M SHA; sudo sha256sum /usr/local/libexec/' + hostUnit + '/beecodeai; echo M TIMERS; systemctl list-timers ' + hostUnit + '.timer --no-pager; echo M JOURNAL; sudo journalctl -u ' + hostUnit + '.service --no-pager -n 12; echo M END')
    record('A-baseline.txt', aRaw)
    const aUnit = between(aRaw, 'M UNIT', 'M EXEC')
    const aExec = between(aRaw, 'M EXEC', 'M VERSION')
    const aVersion = between(aRaw, 'M VERSION', 'M SHA').trim()
    const aSha = between(aRaw, 'M SHA', 'M TIMERS').trim().split(/\s+/)[0]
    assertContains(aExec, '/usr/local/libexec/' + hostUnit + '/beecodeai', 'A exec libexec path')
    assertContains(aExec, 'daemon host --data-root', 'A exec daemon host')
    assertContains(aExec, dataRoot, 'A exec dataRoot')
    assertNotContains(aExec, '--daemon-host', 'A exec must not use --daemon-host')
    assertContains(aUnit, 'ExecStart="/usr/local/libexec/' + hostUnit + '/beecodeai" "daemon" "host" "--data-root" "' + dataRoot + '"', 'A unit ExecStart')
    if (aVersion !== mainVersion) throw new Error('A daemon version ' + aVersion + ' != main ' + mainVersion)
    if (aSha !== mainBinarySha) throw new Error('A libexec sha ' + aSha + ' != main binary sha ' + mainBinarySha)
    const aUnitHash = hashText(aUnit)
    log('A baseline OK; libexec sha=' + aSha)

    // ---- B hostSync upgrade ----
    const accepted = await rpc('computer/upgradeDaemon', { id: computerId, buildId: newBuildId })
    if (!accepted.accepted) throw new Error('upgradeDaemon was not accepted')
    record('B-target.txt', JSON.stringify(accepted, null, 2))
    await until(async () => trySsh(ip1, dataRoot + '/bin/beecodeai --version').trim() === newBuildId, { label: 'daemon upgrade', timeoutMs: 240000 })
    await until(async () => Number(trySsh(ip1, 'sudo journalctl -u ' + hostUnit + '.service --no-pager --since "-10min" | grep -c "health gate passed" || true').trim()) > 0, { label: 'health gate pass', timeoutMs: 240000, intervalMs: 5000 })
    await until(async () => Number(trySsh(ip1, 'sudo journalctl -u ' + hostUnit + '.service --no-pager --since "-10min" | grep -c "action=none installedBuildId=' + newBuildId + '" || true').trim()) > 0, { label: 'post-upgrade tick', timeoutMs: 120000, intervalMs: 5000 })
    const bRaw = ssh(ip1, 'echo M VERSION; ' + dataRoot + '/bin/beecodeai --version; echo M SHA; sudo sha256sum /usr/local/libexec/' + hostUnit + '/beecodeai; echo M UNIT; systemctl cat ' + hostUnit + '.service; echo M JOURNAL; sudo journalctl -u ' + hostUnit + '.service --no-pager --since "-10min"; echo M END')
    record('B-upgrade.txt', bRaw)
    const bVersion = between(bRaw, 'M VERSION', 'M SHA').trim()
    const bSha = between(bRaw, 'M SHA', 'M UNIT').trim().split(/\s+/)[0]
    const bUnit = between(bRaw, 'M UNIT', 'M JOURNAL')
    const bJournal = between(bRaw, 'M JOURNAL', 'M END')
    if (bVersion !== newBuildId) throw new Error('B daemon version ' + bVersion + ' != ' + newBuildId)
    if (bSha !== aSha) throw new Error('B assertion: libexec sha changed ' + aSha + ' -> ' + bSha)
    if (hashText(bUnit) !== aUnitHash) throw new Error('B assertion: host unit changed')
    assertContains(bJournal, 'action=install buildId=' + newBuildId, 'B install action')
    assertContains(bJournal, 'download checksum verified', 'B checksum verified')
    assertContains(bJournal, 'candidate --version ' + newBuildId, 'B candidate version')
    assertContains(bJournal, 'replaced daemon binary', 'B replaced binary')
    assertContains(bJournal, 'health gate passed (buildId=' + newBuildId + ')', 'B health gate')
    assertContains(bJournal, 'action=none installedBuildId=' + newBuildId, 'B post-upgrade tick')
    assertNotContains(bJournal, 'unknown command', 'B no unknown command')
    if ((bJournal.match(/action=install/g) || []).length !== 1) throw new Error('B assertion: install action repeated')
    log('B upgrade OK; libexec unchanged=' + aSha + '; host unit unchanged=' + aUnitHash)

    // ---- C four interfaces ----
    const cRaw = ssh(ip1, 'echo M RUNTIME; cat ' + dataRoot + '/daemon.runtime.json; echo M STATUS; PORT=$(grep -o "port[^0-9]*[0-9]*" ' + dataRoot + '/daemon.runtime.json | cut -d: -f2); curl -sS http://127.0.0.1:$PORT/api/daemon/status; echo M INSPECT; ' + dataRoot + '/bin/beecodeai daemon inspect --data-root ' + dataRoot + ' --json; echo M ROOTTICK; sudo journalctl -u ' + hostUnit + '.service --no-pager | grep -c "root-tick completed" || true; echo M ROOTTICKFAIL; sudo journalctl -u ' + hostUnit + '.service --no-pager | grep -c "root-tick failed" || true; echo M END')
    record('C-interfaces.txt', cRaw)
    const runtime = JSON.parse(between(cRaw, 'M RUNTIME', 'M STATUS').trim())
    const status = JSON.parse(between(cRaw, 'M STATUS', 'M INSPECT').trim())
    const inspect = JSON.parse(between(cRaw, 'M INSPECT', 'M ROOTTICK').trim())
    const rootTickCount = Number(between(cRaw, 'M ROOTTICK', 'M ROOTTICKFAIL').trim())
    const rootTickFail = Number(between(cRaw, 'M ROOTTICKFAIL', 'M END').trim())
    if (status.status !== 'ok') throw new Error('C1 status != ok: ' + status.status)
    if (status.instanceId !== runtime.instanceId) throw new Error('C1 instanceId mismatch')
    if (status.buildId !== newBuildId) throw new Error('C1 buildId mismatch')
    const registerState = status.computerControl && status.computerControl.register && status.computerControl.register.state
    if (registerState !== 'registered') throw new Error('C1 register state ' + registerState)
    if (!(rootTickCount > 0)) throw new Error('C2 root-tick completed count is 0')
    if (rootTickFail !== 0) throw new Error('C2 root-tick failed count ' + rootTickFail)
    if (inspect.buildId !== newBuildId) throw new Error('C3 inspect buildId ' + inspect.buildId)
    if (inspect.service.path !== '/etc/systemd/system/beecodeai-daemon-' + vm1.dep + '.service') throw new Error('C3 inspect service.path ' + inspect.service.path)
    const c4 = sshScript(ip1, [
      'set -e',
      'sudo cat /etc/systemd/system/beecodeai-daemon-' + vm1.dep + '.service > /tmp/unit-content.txt',
      dataRoot + '/bin/beecodeai daemon inspect --data-root ' + dataRoot + ' --json > /tmp/inspect.json',
      "python3 - <<'PY'",
      'import json',
      "d = json.load(open('/tmp/inspect.json'))",
      "open('/tmp/inspect-content.txt', 'w').write(d['service']['content'])",
      'PY',
      'diff /tmp/unit-content.txt /tmp/inspect-content.txt && echo C4_UNIT_CONTENT_IDENTICAL',
    ].join('\n'))
    record('C4-unit-vs-inspect.txt', c4)
    assertContains(c4, 'C4_UNIT_CONTENT_IDENTICAL', 'C4 unit == inspect service.content')
    log('C four-interface OK (incl. in-script C4 diff)')

    // ---- D installer path ----
    scpTo(ip1, join(args.newPackageDir, 'beecodeai-linux-x64.tar.gz'), '/home/ubuntu/newpkg.tar.gz')
    const beforeD = ssh(ip1, 'echo M SHA; sudo sha256sum /usr/local/libexec/' + hostUnit + '/beecodeai; echo M CONFIG; sha256sum ' + dataRoot + '/daemon-config.json; echo M END')
    const dLibexecBefore = between(beforeD, 'M SHA', 'M CONFIG').trim().split(/\s+/)[0]
    const dConfigBefore = between(beforeD, 'M CONFIG', 'M END').trim().split(/\s+/)[0]
    ssh(ip1, 'rm -rf ~/newpkg && mkdir -p ~/newpkg && tar -xzf /home/ubuntu/newpkg.tar.gz -C ~/newpkg && sudo ~/newpkg/beecodeai daemon install --deployment ' + vm1.dep)
    const afterD = ssh(ip1, 'echo M SHA; sudo sha256sum /usr/local/libexec/' + hostUnit + '/beecodeai; echo M BUILDID; sudo /usr/local/libexec/' + hostUnit + '/beecodeai --build-id; echo M CONFIG; sha256sum ' + dataRoot + '/daemon-config.json; echo M UNIT; systemctl cat ' + hostUnit + '.service; echo M TIMER; systemctl is-active ' + hostUnit + '.timer; echo M END')
    record('D-installer.txt', 'BEFORE\n' + beforeD + '\nAFTER\n' + afterD)
    const dLibexecAfter = between(afterD, 'M SHA', 'M BUILDID').trim().split(/\s+/)[0]
    const dBuildId = between(afterD, 'M BUILDID', 'M CONFIG').trim()
    const dConfigAfter = between(afterD, 'M CONFIG', 'M UNIT').trim().split(/\s+/)[0]
    const dUnit = between(afterD, 'M UNIT', 'M TIMER')
    const dTimer = between(afterD, 'M TIMER', 'M END').trim()
    if (dLibexecAfter === dLibexecBefore) throw new Error('D assertion: libexec sha did not change')
    if (dBuildId !== newBuildId) throw new Error('D assertion: new host --build-id ' + dBuildId + ' != ' + newBuildId)
    if (dConfigAfter !== dConfigBefore) throw new Error('D assertion: daemon-config.json changed')
    assertContains(dUnit, '--daemon-host', 'D unit rewritten to --daemon-host')
    if (dTimer !== 'active') throw new Error('D assertion: timer not active after install')
    log('D installer path OK; libexec ' + dLibexecBefore + ' -> ' + dLibexecAfter)

    // ---- E interruption on a second VM ----
    const created2 = await rpc('computer/create', { name: 'vm-host-upgrade-int ' + Date.now() })
    const computerId2 = created2.computerId
    const installConfig2 = await rpc('computer/installConfig', { id: computerId2 })
    createVm({ name: vm2.domain, vmDir: vm2.dir, backingImage: BACKING_IMAGE, sshKey, hostname: 'hu-int' })
    const ip2 = await waitForSsh(vm2.domain)
    scpTo(ip2, args.mainBinary, '/home/ubuntu/beecodeai-main')
    ssh(ip2, 'chmod +x /home/ubuntu/beecodeai-main && sudo /home/ubuntu/beecodeai-main daemon install --deployment ' + vm2.dep + " --config '" + installConfig2.daemonInstallConfig + "'")
    await until(async () => trySsh(ip2, 'systemctl is-active ' + hostUnit2 + '.timer').trim() === 'active', { label: 'host timer 2', timeoutMs: 90000 })
    const accepted2 = await rpc('computer/upgradeDaemon', { id: computerId2, buildId: newBuildId })
    if (!accepted2.accepted) throw new Error('E upgradeDaemon not accepted')
    let killed = false
    let killDetail = ''
    await until(async () => {
      const hasBak = trySsh(ip2, 'test -f ' + dataRoot2 + '/bin/beecodeai.bak && echo yes || echo no').trim() === 'yes'
      if (!hasBak) return false
      const pid = trySsh(ip2, 'systemctl show -p MainPID --value ' + hostUnit2 + '.service').trim()
      if (!/^[0-9]+$/.test(pid) || Number(pid) <= 0) return false
      const exe = trySsh(ip2, 'sudo readlink /proc/' + pid + '/exe').trim()
      if (exe !== '/usr/local/libexec/' + hostUnit2 + '/beecodeai') return false
      const at = new Date().toISOString()
      ssh(ip2, 'sudo kill -9 ' + pid)
      killDetail = 'at=' + at + ' MainPID=' + pid + ' exe=' + exe
      killed = true
      return true
    }, { label: 'interrupt host run mid-apply', timeoutMs: 180000, intervalMs: 1000 })
    if (!killed) throw new Error('E failed to interrupt the host run')
    const ticks = []
    await until(async () => {
      const version = trySsh(ip2, dataRoot2 + '/bin/beecodeai --version').trim()
      const bak = trySsh(ip2, 'test -f ' + dataRoot2 + '/bin/beecodeai.bak && echo yes || echo no').trim()
      const timer = trySsh(ip2, 'systemctl is-active ' + hostUnit2 + '.timer').trim()
      ticks.push(new Date().toISOString() + ' version=' + version + ' bak=' + bak + ' timer=' + timer)
      return version === newBuildId && bak === 'no' && timer === 'active'
    }, { label: 'post-interrupt convergence', timeoutMs: 180000, intervalMs: 3000 })
    const eRaw = ssh(ip2, 'echo M VERSION; ' + dataRoot2 + '/bin/beecodeai --version; echo M BAK; test -f ' + dataRoot2 + '/bin/beecodeai.bak && echo yes || echo no; echo M TIMER; systemctl is-active ' + hostUnit2 + '.timer; echo M JOURNAL; sudo journalctl -u ' + hostUnit2 + '.service --no-pager --since "-8min"; echo M END')
    record('E-interrupt.txt', 'ip=' + ip2 + '\nkill: ' + killDetail + '\nticks:\n' + ticks.join('\n') + '\n' + eRaw)
    const eVersion = between(eRaw, 'M VERSION', 'M BAK').trim()
    const eBak = between(eRaw, 'M BAK', 'M TIMER').trim()
    const eTimer = between(eRaw, 'M TIMER', 'M JOURNAL').trim()
    const eJournal = between(eRaw, 'M JOURNAL', 'M END')
    if (eVersion !== newBuildId) throw new Error('E final version ' + eVersion)
    if (eBak !== 'no') throw new Error('E .bak not cleaned')
    if (eTimer !== 'active') throw new Error('E timer not active')
    assertContains(eJournal, 'found uncommitted .bak', 'E recovery from .bak')
    assertContains(eJournal, 'action=none installedBuildId=' + newBuildId, 'E post-recovery healthy tick')
    assertNotContains(eJournal, 'unknown command', 'E no unknown command')
    log('E interruption OK; host loop converged')

    const summary = {
      productSha: metadata.gitSha,
      newBuildId,
      mainGitSha: args.mainSha,
      mainBinarySha,
      mainVersion,
      serverUrl,
      webappUrl: environment.network.webappUrl,
      computerId,
      computerId2,
      evidenceDir,
    }
    record('summary.json', JSON.stringify(summary, null, 2))
    log('all assertions passed; evidence at ' + evidenceDir)
  } finally {
    await cleanup()
  }
}

main().catch((error) => {
  console.error('[vm-host-upgrade] FAILED: ' + (error && error.message ? error.message : String(error)))
  process.exit(1)
})
