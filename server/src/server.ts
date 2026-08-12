import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import { buildApp } from './app-builder.js'
import { openDatabase, type ServerDatabase } from './db/database.js'
import { createServerDependencies, type ServerDependencies } from './dependencies.js'
import { toNodeHandler } from './http-bridge.js'
import { createRouter } from './router-setup.js'
import { attachStreamWebSocket } from './ws-stream.js'

const require = createRequire(import.meta.url)
const pkg = require('../package.json') as { version: string }
export interface ServerConfig {
  host?: string
  port?: number
  databasePath?: string
}
export class BeeCodeAIServer {
  private database: ServerDatabase | null = null
  private httpServer: Server | null = null
  private dependencies: ServerDependencies | null = null
  private closeWebSocket: (() => Promise<void>) | null = null
  constructor(private readonly config: ServerConfig = {}) {}
  async start(): Promise<{ host: string; port: number }> {
    if (this.httpServer) throw new Error('ServerAlreadyStarted')
    this.database = openDatabase(this.config.databasePath)
    const dependencies = createServerDependencies(this.database, {
      publicUrl:
        process.env.BEECODEAI_SERVER_PUBLIC_URL ??
        `http://${this.config.host ?? process.env.BEECODEAI_SERVER_HOST ?? '127.0.0.1'}:${this.config.port ?? Number.parseInt(process.env.BEECODEAI_SERVER_PORT ?? '9630', 10)}`,
    })
    this.dependencies = dependencies
    const app = buildApp({
      deps: dependencies,
      router: createRouter(),
      version: pkg.version,
    })
    const httpServer = createServer(toNodeHandler(app))
    this.httpServer = httpServer
    this.closeWebSocket = attachStreamWebSocket(httpServer, dependencies).close
    const host = this.config.host ?? process.env.BEECODEAI_SERVER_HOST ?? '0.0.0.0'
    const port =
      this.config.port ?? Number.parseInt(process.env.BEECODEAI_SERVER_PORT ?? '9630', 10)
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject)
      httpServer.listen(port, host, () => {
        httpServer.off('error', reject)
        resolve()
      })
    })
    const address = httpServer.address()
    if (!address || typeof address === 'string') throw new Error('ServerAddressUnavailable')
    dependencies.coordinator.startup()
    console.log(`BeeCodeAI Server listening on http://${host}:${address.port}`)
    return { host, port: address.port }
  }
  async stop(): Promise<void> {
    const server = this.httpServer
    this.httpServer = null
    await this.closeWebSocket?.()
    this.closeWebSocket = null
    if (server)
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    await this.dependencies?.coordinator.stop()
    this.dependencies = null
    this.database?.close()
    this.database = null
  }
}
