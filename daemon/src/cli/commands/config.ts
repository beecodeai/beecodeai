/**
 * config 子命令组 — 配置管理
 *
 * beecodeai config get
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Command } from 'commander'
import { getBeecodeaiDir, getEnv, getEnvSuffix } from '../../env-config.js'
import { output, resolveDaemonPort } from '../shared'

const BEECODEAI_DIR = getBeecodeaiDir()

export interface ConfigData {
  dataDir: string
  port: number
  agentId: string
  host: string
  database: string
  uploads: string
  workdirs: string
  env: string
}

export function getConfigData(): ConfigData {
  const dbName = `beecodeai${getEnvSuffix()}.db`
  const dbPath = join(BEECODEAI_DIR, dbName)
  const uploadsDir = join(BEECODEAI_DIR, 'uploads')
  const workdirsDir = join(BEECODEAI_DIR, 'workdirs')

  return {
    dataDir: BEECODEAI_DIR,
    port: resolveDaemonPort(),
    agentId: process.env.BEECODEAI_AGENT_ID ?? '未设置',
    host: process.env.HOST ?? '0.0.0.0',
    database: existsSync(dbPath) ? dbPath : '未创建',
    uploads: existsSync(uploadsDir) ? uploadsDir : '未创建',
    workdirs: existsSync(workdirsDir) ? workdirsDir : '未创建',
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
  console.log(`工作目录: ${d.workdirs}`)
}

export function registerConfigCommands(program: Command): void {
  const config = program.command('config').description('配置管理')

  config
    .command('get')
    .description('获取配置')
    .action(() => {
      const data = getConfigData()
      output(data, () => formatConfigTable(data))
    })
}
