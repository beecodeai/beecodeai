// libvirt + SSH helpers for the host-upgrade VM acceptance test.
// Manual acceptance only; requires KVM, libvirt (qemu:///system) and passwordless sudo.
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=8']

export function run(command, args, options = {}) {
  const { input, stdio, ...rest } = options
  return execFileSync(command, args, {
    encoding: 'utf8',
    stdio: input === undefined ? (stdio ?? ['ignore', 'pipe', 'pipe']) : ['pipe', 'pipe', 'pipe'],
    ...(input === undefined ? {} : { input }),
    ...rest,
  })
}

export function sudoRun(command, args, options = {}) {
  return run('sudo', [command, ...args], options)
}

export function ssh(ip, command) {
  return run('ssh', [...SSH_OPTS, 'ubuntu@' + ip, command])
}

export function sshScript(ip, script) {
  return run('ssh', [...SSH_OPTS, 'ubuntu@' + ip, 'bash -s'], { input: script })
}

export function scpTo(ip, localPath, remotePath) {
  run('scp', ['-q', ...SSH_OPTS, localPath, 'ubuntu@' + ip + ':' + remotePath])
}

export function assertLocalBridge(ip) {
  const out = run('ip', ['-4', 'addr', 'show', 'virbr0'])
  if (!out.includes(ip + '/')) {
    throw new Error('bridge ' + ip + ' is not on virbr0 (default libvirt network); refusing to continue')
  }
}

export function createVm(options) {
  const { name, vmDir, backingImage, sshKey, diskSize = '20G', memoryMb = 4096, vcpus = 2, hostname } = options
  sudoRun('mkdir', ['-p', vmDir])
  sudoRun('chown', ['ubuntu:kvm', vmDir])
  sudoRun('chmod', ['2775', vmDir])
  const seedDir = join(vmDir, 'seed')
  mkdirSync(seedDir, { recursive: true })
  const userData = [
    '#cloud-config',
    'hostname: ' + hostname,
    'manage_etc_hosts: true',
    'users:',
    '  - name: ubuntu',
    '    groups: [sudo]',
    '    shell: /bin/bash',
    '    sudo: "ALL=(ALL) NOPASSWD:ALL"',
    '    lock_passwd: true',
    '    ssh_authorized_keys:',
    '      - ' + sshKey,
    'ssh_pwauth: false',
    'package_update: false',
    'package_upgrade: false',
    '',
  ].join('\n')
  writeFileSync(join(seedDir, 'user-data'), userData)
  writeFileSync(join(seedDir, 'meta-data'), 'instance-id: ' + name + '-44220\nlocal-hostname: ' + hostname + '\n')
  run('cloud-localds', [join(vmDir, 'seed.img'), join(seedDir, 'user-data'), join(seedDir, 'meta-data')])
  sudoRun('/usr/bin/qemu-img', ['create', '-f', 'qcow2', '-b', backingImage, '-F', 'qcow2', join(vmDir, 'disk.qcow2'), diskSize])
  sudoRun('chown', ['libvirt-qemu:kvm', join(vmDir, 'disk.qcow2'), join(vmDir, 'seed.img')])
  sudoRun('virt-install', ['--name', name, '--memory', String(memoryMb), '--vcpus', String(vcpus), '--os-variant', 'ubuntu24.04', '--import', '--disk', 'path=' + join(vmDir, 'disk.qcow2') + ',format=qcow2', '--disk', 'path=' + join(vmDir, 'seed.img') + ',device=cdrom', '--network', 'network=default', '--graphics', 'none', '--noautoconsole'])
}

export async function waitForSsh(domain, timeoutMs = 240000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    let ip = ''
    // lease 优先：arp 依赖宿主机与 VM 已有过通信，刚开机时常常是空的。
    for (const source of ['lease', 'arp']) {
      try {
        const out = sudoRun('virsh', ['domifaddr', domain, '--source', source])
        const match = /ipv4\s+([0-9.]+)\//.exec(out)
        if (match) { ip = match[1]; break }
      } catch { /* try next source */ }
    }
    if (ip) {
      try {
        const probe = ssh(ip, 'echo SSH_OK; systemctl is-system-running')
        if (probe.includes('SSH_OK')) return ip
      } catch { /* not ready yet */ }
    }
    await new Promise((resolve) => setTimeout(resolve, 4000))
  }
  throw new Error('VM ' + domain + ' did not become SSH-reachable in time')
}

export function destrovVmQuiet(domain, vmDir) {
  try { sudoRun('virsh', ['destroy', domain]) } catch { /* may already be off */ }
  try { sudoRun('virsh', ['undefine', domain, '--remove-all-storage']) } catch { /* may not exist */ }
  try { sudoRun('rm', ['-rf', vmDir]) } catch { /* ignore */ }
}

export function fileSha256(path) {
  return run('sha256sum', [path]).trim().split(/\s+/)[0]
}
