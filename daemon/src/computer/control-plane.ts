import type { Hono } from 'hono'
import {
  DaemonTunnelClient,
  type DaemonTunnelClosed,
  DaemonTunnelError,
} from '../transport/daemon-tunnel-client'
import { type ComputerConfig, type ComputerConfigRead, readComputerConfig } from './config'
import {
  type RegisterConnection,
  RegisterController,
  type RegisterResult,
  type RegisterSnapshot,
} from './register-controller'

export interface ComputerControlPlaneOptions {
  configPath: string
  instanceId: string
  /** 隧道请求复用同一份 Hono app；app 在构造后期才可用，故用 getter 延迟取。 */
  getApp?: () => Hono
  buildId?: string
  /** 测试注入：返回一次连接生命周期；生产默认用反向隧道客户端。 */
  connect?: (
    config: ComputerConfig,
    listenPort: number,
    signal: AbortSignal,
  ) => Promise<RegisterConnection>
  stopRuntimes: (
    reason: 'computer_deleted' | 'daemon_shutdown',
  ) => Promise<Array<{ id: number; message: string }>>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  random?: () => number
  onRegistered?(): void
}
export class ComputerControlPlane {
  private configuration: ComputerConfigRead = { valid: false, issues: ['not started'] }
  private readonly configPath: string
  private readonly options: ComputerControlPlaneOptions
  private readonly controller: RegisterController
  private activeConnection: { close(): void } | null = null
  constructor(options: ComputerControlPlaneOptions) {
    this.configPath = options.configPath
    this.options = options
    this.controller = new RegisterController({
      getConfig: () => this.configurationSnapshot(),
      connect: (config, listenPort, signal) =>
        (options.connect ?? this.connectTunnel.bind(this))(config, listenPort, signal),
      stopRuntimes: options.stopRuntimes,
      sleep: options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
      now: options.now ?? Date.now,
      random: options.random ?? Math.random,
      onRegistered: () => options.onRegistered?.(),
    })
  }
  async start() {
    this.configuration = await readComputerConfig(this.configPath)
  }
  listenerReady(port: number) {
    this.controller.listenerReady(port)
  }
  markSuperseded() {
    this.activeConnection?.close()
    this.controller.markSuperseded()
  }
  markDeleted() {
    this.activeConnection?.close()
    return this.controller.markDeleted()
  }
  async stop() {
    // 必须等 drain 写完 SessionTerminated/续跑事实后再关隧道：提前 close 会让
    // 挂起的响应写失败，进程在事实落盘前退出（见 tunnel-duplex 的关闭语义）。
    await this.controller.stop()
    this.activeConnection?.close()
  }
  configurationSnapshot(): ComputerConfigRead {
    return structuredClone(this.configuration)
  }
  snapshot() {
    return projectComputerControlStatus(this.configurationSnapshot(), this.controller.snapshot())
  }

  private async connectTunnel(
    config: ComputerConfig,
    _listenPort: number,
    signal: AbortSignal,
  ): Promise<RegisterConnection> {
    const getApp = this.options.getApp
    if (!getApp) throw new Error('Daemon app is not ready')
    const client = new DaemonTunnelClient({
      serverUrl: config.serverUrl,
      computerId: config.computerId,
      computerToken: config.computerToken,
      instanceId: this.options.instanceId,
      app: getApp(),
      ...(this.options.buildId === undefined ? {} : { buildId: this.options.buildId }),
    })
    let connection: Awaited<ReturnType<DaemonTunnelClient['connect']>>
    try {
      connection = await client.connect(signal)
    } catch (error) {
      const result = mapTunnelError(error)
      return {
        ready: Promise.resolve(result),
        closed: Promise.resolve(result),
        close: () => {
          /* 连接从未建立，无需关闭 */
        },
      }
    }
    this.activeConnection = connection
    return {
      ready: Promise.resolve({ kind: 'success', computerId: config.computerId }),
      closed: connection.closed.then((info) => {
        this.activeConnection = null
        return mapTunnelClosed(info)
      }),
      close: () => connection.close(),
    }
  }
}

export interface PublicComputerConfiguration {
  valid: boolean
  computerId: number | null
  serverUrl: string | null
  issues: string[]
}
export function projectComputerControlStatus(
  configuration: ComputerConfigRead,
  register: RegisterSnapshot,
): { configuration: PublicComputerConfiguration; register: RegisterSnapshot } {
  return {
    configuration: configuration.valid
      ? {
          valid: true,
          computerId: configuration.config.computerId,
          serverUrl: configuration.config.serverUrl,
          issues: [],
        }
      : {
          valid: false,
          computerId: null,
          serverUrl: null,
          issues: [...configuration.issues],
        },
    register: structuredClone(register),
  }
}

function mapTunnelClosed(info: DaemonTunnelClosed): RegisterResult {
  switch (info.kind) {
    case 'deleted':
      return {
        kind: 'deleted',
        code: 'ComputerDeleted',
        message: info.reason || 'Computer is deleted',
      }
    case 'superseded':
      return {
        kind: 'superseded',
        code: 'DaemonInstanceSuperseded',
        message: info.reason || 'Another Daemon instance is current',
      }
    case 'token_invalid':
      return {
        kind: 'blocked',
        code: 'ComputerTokenInvalid',
        message: info.reason || 'Computer token is invalid',
      }
    default:
      return {
        kind: 'transient',
        message: info.reason || `Daemon tunnel closed (${info.code})`,
      }
  }
}

function mapTunnelError(error: unknown): RegisterResult {
  if (error instanceof DaemonTunnelError)
    return mapTunnelClosed({ code: error.code ?? 0, reason: error.message, kind: error.kind })
  return { kind: 'transient', message: error instanceof Error ? error.message : String(error) }
}
