#!/usr/bin/env node
/**
 * 对运行中的本地验收环境跑一次 CLI 端点路由校验。
 *
 * 用法：
 *   node deploy/acceptance/bin/check-cli-routing.mjs --manifest <environment.json>
 *
 * 只读 daemon-config.json 取 computerToken，不打印任何 token；证据写入
 * <reportRoot>/cli-routing.json。
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ProductClient } from '../verifier/product-client.mjs'
import { runCliRoutingCheck } from '../verifier/cli-routing-check.mjs'

const repositoryRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)))

function optionValue(argv, name) {
  const index = argv.indexOf(name)
  if (index < 0 || index === argv.length - 1) throw new Error(`missing ${name}`)
  return argv[index + 1]
}

const manifestPath = optionValue(process.argv.slice(2), '--manifest')
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const daemonConfig = JSON.parse(
  readFileSync(join(manifest.environmentRoot, 'daemon', 'daemon-config.json'), 'utf8'),
)

const client = new ProductClient({ serverUrl: manifest.serverUrl, token: '' })
const login = await client.login({
  email: process.env.BEECODEAI_ACCEPTANCE_HUMAN_EMAIL ?? 'acceptance-admin@example.test',
  password: process.env.BEECODEAI_ACCEPTANCE_HUMAN_PASSWORD ?? 'acceptance-password',
})

const evidence = await runCliRoutingCheck({
  serverUrl: manifest.serverUrl,
  daemonUrl: manifest.daemonUrl,
  humanToken: login.token,
  computerToken: daemonConfig.computerToken,
  reportRoot: manifest.reportRoot,
  cliEntry: join(repositoryRoot, 'daemon', 'dist', 'cli', 'index.js'),
  cwd: repositoryRoot,
})

console.log(JSON.stringify(evidence))
