/**
 * config 子命令组 — 配置管理
 *
 * beecodeai config get
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Command } from 'commander'
import { readComputerConfig, writeComputerConfigAtomic } from '../../computer/config'
import { getBeecodeaiDir, getEnv, getEnvSuffix } from '../../env-config'
import { getAgentId, output, resolveDaemonPort } from '../shared'

const BEECODEAI_DIR = getBeecodeaiDir()

export interface SetComputerConfigInput {
  computerId: string
  serverUrl: string
  listenPort: number
  advertiseEndpoint?: string
}

function computerConfigPath(): string {
  return join(getBeecodeaiDir(), 'computer.json')
}

export function getComputerConfigData() {
  return readComputerConfig(computerConfigPath())
}

export function setComputerConfig(input: SetComputerConfigInput): Promise<void> {
  return writeComputerConfigAtomic(computerConfigPath(), {
    computer_id: input.computerId,
    server_url: input.serverUrl,
    listen_port: input.listenPort,
    ...(input.advertiseEndpoint ? { advertise_endpoint: input.advertiseEndpoint } : {}),
  })
}

export interface ConfigData {
  dataDir: string
  port: number
  agentId: string
  host: string
  database: string
  uploads: string
  tasks: string
  env: string
}

export function getConfigData(): ConfigData {
  const dbName = `beecodeai${getEnvSuffix()}.db`
  const dbPath = join(BEECODEAI_DIR, dbName)
  const uploadsDir = join(BEECODEAI_DIR, 'uploads')
  const tasksDir = join(BEECODEAI_DIR, 'tasks')

  return {
    dataDir: BEECODEAI_DIR,
    port: resolveDaemonPort(),
    agentId: getAgentId() ?? '未设置',
    host: process.env.HOST ?? '0.0.0.0',
    database: existsSync(dbPath) ? dbPath : '未创建',
    uploads: existsSync(uploadsDir) ? uploadsDir : '未创建',
    tasks: existsSync(tasksDir) ? tasksDir : '未创建',
    env: getEnv(),
  }
}

function formatConfigTable(data: unknown): void {
  const d = data as ConfigData
  console.log(`环境: ${d.env}`)
  console.log(`数据目录: ${d.dataDir}`)
  console.log(`端口: ${d.port}`)
  console.log(`Agent ID: ${d.agentId}`)
  console.log(`Host: ${d.host}`)
  console.log(`数据库: ${d.database}`)
  console.log(`上传目录: ${d.uploads}`)
  console.log(`任务数据根: ${d.tasks}`)
}

export function registerConfigCommands(program: Command): void {
  const config = program.command('config').description('配置管理')

  config
    .command('set-computer')
    .description('原子写入 Computer 身份与 Server 连接配置')
    .requiredOption('--computer-id <id>')
    .requiredOption('--server-url <url>')
    .requiredOption('--listen-port <port>')
    .option('--advertise-endpoint <url>')
    .action(
      async (opts: {
        computerId: string
        serverUrl: string
        listenPort: string
        advertiseEndpoint?: string
      }) => {
        await setComputerConfig({
          computerId: opts.computerId,
          serverUrl: opts.serverUrl,
          listenPort: Number(opts.listenPort),
          ...(opts.advertiseEndpoint ? { advertiseEndpoint: opts.advertiseEndpoint } : {}),
        })
        output({ ok: true, path: computerConfigPath() }, () =>
          console.log(`Computer 配置已写入: ${computerConfigPath()}`),
        )
      },
    )

  config
    .command('get')
    .description('获取配置')
    .action(() => {
      const data = getConfigData()
      output(data, () => formatConfigTable(data))
    })
}
