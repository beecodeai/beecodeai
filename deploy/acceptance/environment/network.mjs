import { isAbsolute } from 'node:path'
import { createServer } from 'node:net'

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
    const option = {
      '--host': ['host', 'Host'],
      '--server-port': ['serverPort', 'server port'],
      '--daemon-port': ['daemonPort', 'daemon port'],
      '--webapp-port': ['webappPort', 'webapp port'],
    }[name]
    if (!option) throw new Error(`Unknown argument: ${argument}`)
    const [key, label] = option
    if (seen.has(key)) throw new Error(`${label} may be specified only once`)
    const value = takeValue(name)
    seen.add(key)
    if (key === 'host') result.host = value
    else {
      const port = Number(value)
      if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error(`${label} must be an integer from 1 to 65535`)
      }
      result[key] = port
    }
  }
  const ports = [result.serverPort, result.daemonPort, result.webappPort].filter(Boolean)
  if (new Set(ports).size !== ports.length) throw new Error('Service ports must be distinct')
  return result
}

export async function resolveAcceptanceNetwork(options, reservePort = reserveLoopbackPort) {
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
  const loopback = options.host === '127.0.0.1'
  return {
    publicHost: options.host,
    serverBindHost: loopback ? '127.0.0.1' : '0.0.0.0',
    daemonBindHost: loopback ? '127.0.0.1' : '0.0.0.0',
    serverPort,
    daemonPort,
    webappPort,
    serverUrl: `http://${options.host}:${serverPort}`,
    daemonServerUrl: `http://127.0.0.1:${serverPort}`,
    daemonUrl: `http://127.0.0.1:${daemonPort}`,
    webappUrl: `http://${options.host}:${webappPort}`,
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
