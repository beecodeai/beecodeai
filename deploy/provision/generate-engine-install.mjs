#!/usr/bin/env node
/**
 * 从 daemon 的引擎安装 catalog 生成 provision 用的 shell 安装命令。
 *
 * 唯一来源是 daemon/src/runtime/engine-install-catalog.js；这里不手写命令。
 * 用法：
 *   node deploy/provision/generate-engine-install.mjs --check
 *   node deploy/provision/generate-engine-install.mjs --write
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '../..')
const RUNTIME_CATALOG_CLI = join(REPO_ROOT, 'daemon/scripts/print-runtime-catalog.mjs')

/**
 * 引擎安装目录与运行时清单的属主是 daemon；跨模块只走子进程 CLI（不 import）。
 * 每次调用都重新取一次，保证生成结果与 daemon 源码同源。
 */
function readRuntimeCatalog() {
  const raw = execFileSync(process.execPath, [RUNTIME_CATALOG_CLI], {
    encoding: 'utf8',
    cwd: REPO_ROOT,
  })
  return JSON.parse(raw)
}

const runtimeCatalog = readRuntimeCatalog()
const ENGINE_INSTALL_CATALOG = runtimeCatalog.catalog
const MANAGED_RUNTIME_MANIFEST = runtimeCatalog.manifest

/** 与 daemon 的 installCommandFor('linux', toolId) 同源。 */
function installCommandFor(platform, toolId) {
  const command = runtimeCatalog.commands[toolId]?.[platform]
  if (!command) throw new Error(`catalog 缺少安装命令：${toolId}/${platform}`)
  return command
}
export const GENERATED_PATH = join(REPO_ROOT, 'deploy/provision/lib/engine-install.generated.sh')

/**
 * 开发装机的脚本命令保留原来的 60s 下载上限；产品命令本身不变。
 * @param {string} toolId
 */
function provisionCommand(toolId) {
  const command = installCommandFor('linux', toolId)
  if (ENGINE_INSTALL_CATALOG[toolId].kind !== 'script') return command
  const marker = 'curl -fsSL '
  const index = command.indexOf(marker)
  if (index < 0) throw new Error(`脚本安装命令缺少 curl --max-time 注入点: ${toolId}`)
  return (
    command.slice(0, index) +
    'curl -fsSL --max-time 60 ' +
    command.slice(index + marker.length)
  )
}

/** @param {string} value */
function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'"
}

/** 生成完整的 shell 文本；测试与 --write 共用这一份。 */
export function renderEngineInstallShell() {
  const kinds = []
  const commands = []
  const executable = []
  for (const [toolId, entry] of Object.entries(ENGINE_INSTALL_CATALOG)) {
    const command =
      toolId === 'ccusage' ? entry.command : MANAGED_RUNTIME_MANIFEST[toolId]?.command
    if (!command) throw new Error(`catalog 缺少可执行文件名: ${toolId}`)
    kinds.push(`  [${toolId}]=${entry.kind}`)
    commands.push(`  [${toolId}]=${shellQuote(provisionCommand(toolId))}`)
    executable.push(`  [${toolId}]=${shellQuote(command)}`)
  }
  return [
    '# 本文件由 deploy/provision/generate-engine-install.mjs 生成，不要手改。',
    '# 命令来源：daemon/src/runtime/engine-install-catalog.js。',
    '# shellcheck shell=bash',
    '# shellcheck disable=SC2016,SC2034  # $HOME 故意留到 bash -c 展开；数组由 50-toolchain.sh source 使用',
    'declare -A ENGINE_INSTALL_KIND=(',
    ...kinds,
    ')',
    'declare -A ENGINE_INSTALL_COMMAND=(',
    ...commands,
    ')',
    'declare -A ENGINE_COMMAND=(',
    ...executable,
    ')',
    '',
  ].join('\n')
}

function main(argv) {
  const write = argv.includes('--write')
  const check = argv.includes('--check')
  if (write === check) throw new Error('需要且只能指定 --check 或 --write')
  const expected = renderEngineInstallShell()
  if (write) {
    writeFileSync(GENERATED_PATH, expected)
    console.log(`已生成 ${GENERATED_PATH}`)
    return
  }
  let actual = ''
  try {
    actual = readFileSync(GENERATED_PATH, 'utf8')
  } catch {
    throw new Error(`缺少生成物：${GENERATED_PATH}；运行 --write`)
  }
  if (actual !== expected) {
    throw new Error(`生成物已过期：${GENERATED_PATH}；运行 --write 并提交`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
