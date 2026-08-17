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
import { addPublicCommand } from '../public-command-metadata'
import { getAgentId, output, resolveDaemonPort } from '../shared'

function parsePositiveId(value: string): number {
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Computer ID 必须是正整数')
  return id
}

const BEECODEAI_DIR = getBeecodeaiDir()

export interface SetComputerConfigInput {
  computerId: number
  serverUrl: string
}

function computerConfigPath(): string {
  return join(getBeecodeaiDir(), 'daemon-config.json')
}

export function getComputerConfigData() {
  return readComputerConfig(computerConfigPath())
}

export async function setComputerConfig(input: SetComputerConfigInput): Promise<void> {
  await writeComputerConfigAtomic(computerConfigPath(), {
    computerId: input.computerId,
    serverUrl: input.serverUrl,
  })
}

export interface ConfigData {
  dataDir: string
  port: number
  agentId: number | string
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
  const config = addPublicCommand(program, 'config')

  config
    .command('set-computer')
    .description('原子写入 Computer 身份与 Server 连接配置')
    .requiredOption('--computer-id <id>', 'Computer ID', parsePositiveId)
    .requiredOption('--server-url <url>')
    .action(async (opts: { computerId: number; serverUrl: string }) => {
      await setComputerConfig({
        computerId: opts.computerId,
        serverUrl: opts.serverUrl,
      })
      output({ ok: true, path: computerConfigPath() }, () =>
        console.log(`Computer 配置已写入: ${computerConfigPath()}`),
      )
    })

  config
    .command('get')
    .description('获取配置')
    .action(() => {
      const data = getConfigData()
      output(data, () => formatConfigTable(data))
    })
}
