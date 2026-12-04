import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isAbsolute } from 'node:path'
import { createServer } from 'node:net'
import { platform } from 'node:os'
import { promisify } from 'node:util'

const COMMAND_TIMEOUT_MS = 1000
// tailscale status --json 会带上所有 peer，大的 tailnet 上输出可能到几百 KB，留足余量。
const COMMAND_MAX_BUFFER = 8 * 1024 * 1024
const TAILSCALE_MACOS_BINARY = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
const execFileAsync = promisify(execFile)

async function runCommand(command, args) {
  const { stdout } = await execFileAsync(command, args, {
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: COMMAND_MAX_BUFFER,
  })
  return stdout
}

async function resolvesLocally(hostname) {
  try {
    await lookup(hostname, { family: 4 })
    return true
  } catch {
    return false
  }
}

async function tailscaleHost(run, resolves) {
  const binaries = ['tailscale']
  if (platform() === 'darwin') binaries.push(TAILSCALE_MACOS_BINARY)
  for (const binary of binaries) {
    if (binary !== 'tailscale' && !existsSync(binary)) continue
    let status
    try {
      status = JSON.parse(await run(binary, ['status', '--json']))
    } catch {
      // 没安装、没登录或没启动都会走到这里：按探测不到处理，不能让启动失败。
      continue
    }
    const dnsName =
      typeof status?.Self?.DNSName === 'string' ? status.Self.DNSName.replace(/\.$/, '') : ''
    if (!dnsName) continue
    // MagicDNS 关闭（Tailscale --accept-dns=false）时域名解析不了，Webapp 绑定会启动失败，
    // 所以解析失败就改用 Tailscale IPv4，仍然可达。
    if (await resolves(dnsName)) return dnsName
    const ipv4 = (Array.isArray(status?.Self?.TailscaleIPs) ? status.Self.TailscaleIPs : []).find(
      (address) => /^\d+\.\d+\.\d+\.\d+$/.test(address),
    )
    if (ipv4) return ipv4
  }
  return undefined
}

async function defaultRouteHost(run) {
  try {
    if (platform() === 'linux') {
      const output = await run('ip', ['-4', 'route', 'get', '1.1.1.1'])
      return /(?:^|\s)src\s+(\S+)/.exec(output)?.[1]
    }
    if (platform() === 'darwin') {
      const route = await run('route', ['-n', 'get', 'default'])
      const iface = /interface:\s*(\S+)/.exec(route)?.[1]
      if (!iface) return undefined
      return (await run('ipconfig', ['getifaddr', iface])).trim() || undefined
    }
  } catch {
    return undefined
  }
  return undefined
}

/**
 * 自动探测别人能打开的地址：Tailscale MagicDNS 域名 → 默认路由本机地址 → 回环。
 * 探测失败不报错，一路兜底。run / resolves 可注入，便于单测。
 */
export async function detectReachableHost({ run = runCommand, resolves = resolvesLocally } = {}) {
  const tailscale = await tailscaleHost(run, resolves)
  if (tailscale) return tailscale
  const route = await defaultRouteHost(run)
  if (route) return route
  return '127.0.0.1'
}

export async function reserveLoopbackPort() {
  return await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Loopback port reservation returned no TCP port')))
        return
      }
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}

export function parseEnvironmentArguments(argv) {
  const result = {
    keepData: false,
    host: '127.0.0.1',
    serverPort: undefined,
    daemonPort: undefined,
    webappPort: undefined,
    deferComputer: false,
    seed: true,
    acceptanceEnvFile: undefined,
  }
  const seen = new Set()
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    const separator = argument.indexOf('=')
    const name = separator >= 0 ? argument.slice(0, separator) : argument
    const inlineValue = separator >= 0 ? argument.slice(separator + 1) : undefined
    // 同时接受 `--name value` 与 `--name=value`，避免不同入口的参数格式不一致。
    const takeValue = (label) => {
      if (inlineValue !== undefined) {
        if (!inlineValue) throw new Error(`${label} requires a value`)
        return inlineValue
      }
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${label} requires a value`)
      }
      index += 1
      return value
    }
    if (name === '--keep-data' || name === '--defer-computer' || name === '--no-seed') {
      if (inlineValue !== undefined) throw new Error(`${name} does not take a value`)
      if (name === '--keep-data') result.keepData = true
      else if (name === '--defer-computer') result.deferComputer = true
      else result.seed = false
      continue
    }
    if (name === '--acceptance-env-file') {
      if (seen.has('acceptanceEnvFile'))
        throw new Error('acceptance env file may be specified only once')
      const value = takeValue(name)
      seen.add('acceptanceEnvFile')
      if (!isAbsolute(value)) throw new Error('--acceptance-env-file must be an absolute path')
      result.acceptanceEnvFile = value
      continue
    }
    if (name === '--host') {
      if (seen.has('host')) throw new Error('Host may be specified only once')
      seen.add('host')
      // 不带值（`--host` / `--host=`）表示自动探测可达地址；带值仍按显式地址处理。
      if (inlineValue !== undefined) result.host = inlineValue || undefined
      else {
        const value = argv[index + 1]
        if (value === undefined || value.startsWith('--')) result.host = undefined
        else {
          index += 1
          result.host = value
        }
      }
      continue
    }
    const option = {
      '--server-port': ['serverPort', 'server port'],
      '--daemon-port': ['daemonPort', 'daemon port'],
      '--webapp-port': ['webappPort', 'webapp port'],
    }[name]
    if (!option) throw new Error(`Unknown argument: ${argument}`)
    const [key, label] = option
    if (seen.has(key)) throw new Error(`${label} may be specified only once`)
    const value = takeValue(name)
    seen.add(key)
    const port = Number(value)
    if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`${label} must be an integer from 1 to 65535`)
    }
    result[key] = port
  }
  const ports = [result.serverPort, result.daemonPort, result.webappPort].filter(Boolean)
  if (new Set(ports).size !== ports.length) throw new Error('Service ports must be distinct')
  return result
}

export async function resolveAcceptanceNetwork(
  options,
  reservePort = reserveLoopbackPort,
  detectHost = detectReachableHost,
) {
  // host 未指定（--host 不带值）表示自动探测可达地址。
  const host = options.host ?? (await detectHost())
  const usedPorts = new Set(
    [options.serverPort, options.daemonPort, options.webappPort].filter(Boolean),
  )
  const selectPort = async (explicitPort) => {
    if (explicitPort !== undefined) return explicitPort
    for (;;) {
      const port = await reservePort()
      if (usedPorts.has(port)) continue
      usedPorts.add(port)
      return port
    }
  }
  const serverPort = await selectPort(options.serverPort)
  const daemonPort = await selectPort(options.daemonPort)
  const webappPort = await selectPort(options.webappPort)
  const loopback = host === '127.0.0.1'
  return {
    publicHost: host,
    serverBindHost: loopback ? '127.0.0.1' : '0.0.0.0',
    daemonBindHost: loopback ? '127.0.0.1' : '0.0.0.0',
    serverPort,
    daemonPort,
    webappPort,
    serverUrl: `http://${host}:${serverPort}`,
    daemonServerUrl: `http://127.0.0.1:${serverPort}`,
    daemonUrl: `http://127.0.0.1:${daemonPort}`,
    webappUrl: `http://${host}:${webappPort}`,
    webSocketUrl: `ws://127.0.0.1:${serverPort}/api/ws/stream`,
  }
}

export async function assertPortAvailable(port, host = '127.0.0.1') {
  await new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(port, host, () => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
  })
}
