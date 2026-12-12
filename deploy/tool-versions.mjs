#!/usr/bin/env node
/**
 * Node 与 Bun 版本的唯一来源都是仓库根的 .mise.toml。
 *
 * Dockerfile 用 ARG BUN_VERSION 由构建脚本传入；package.json / provision / 安装器常量
 * 没有 include/变量语法，只能由这里同步。新增消费方时加进对应列表，别再手写版本。
 *
 * 能自动改的走 --write；engines、验收门槛与文档只做 --check，措辞由人确认。
 *
 *   node deploy/tool-versions.mjs --check
 *   node deploy/tool-versions.mjs --write
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** 会被同步的文本文件；键只用于错误信息。 */
const TEXT_FILES = [
  ['server/package.json', 'package-json'],
  ['daemon/package.json', 'package-json'],
  ['deploy/provision/lib/config.py', 'bun-list'],
  ['deploy/provision/provision.example.yaml', 'bun-list'],
]

/** 写死 Node 版本、由 --write 同步的文件。 */
const NODE_CONST_FILES = [
  ['daemon/src/services/tool-installer.ts', 'node-const'],
  ['deploy/provision/lib/config.py', 'node-json'],
  ['deploy/provision/provision.example.yaml', 'node-yaml'],
]

/** --check 校验的 Node engines：文件与期望的约束写法。这些只报错，不改写。 */
const NODE_ENGINE_FILES = [
  ['webapp/package.json', (major) => `>=${major} <${major + 1}`],
  ['deploy/acceptance/package.json', (major) => `>=${major}`],
]
const NODE_ACCEPTANCE_CLI = 'deploy/acceptance/cli/commands.mjs'
const NODE_DOCS = [
  'README.md',
  'CONTRIBUTING.md',
  'server/README.md',
  'deploy/acceptance/README.md',
  'webapp/scripts/appium-ios/README.md',
]

/** @param {string} repoRoot */
export function readBunVersion(repoRoot = REPO_ROOT) {
  const text = readFileSync(join(repoRoot, '.mise.toml'), 'utf8')
  const match = /^bun\s*=\s*"([^"]+)"/m.exec(text)
  if (!match?.[1]) throw new Error('无法从 .mise.toml 读取 bun 版本')
  return match[1]
}

/** @param {string} repoRoot */
export function readNodeVersion(repoRoot = REPO_ROOT) {
  const text = readFileSync(join(repoRoot, '.mise.toml'), 'utf8')
  const match = /^node\s*=\s*"([^"]+)"/m.exec(text)
  if (!match?.[1]) throw new Error('无法从 .mise.toml 读取 node 版本')
  return match[1]
}

/** @param {string} file @param {string} kind @param {string} version */
function rewrite(file, kind, version) {
  const text = readFileSync(file, 'utf8')
  if (kind === 'package-json') {
    if (!/"@types\/bun"\s*:/.test(text) || !/"packageManager"\s*:/.test(text)) {
      throw new Error(`${file} 缺少 packageManager/@types/bun`)
    }
    const next = text
      .replace(/("@types\/bun"\s*:\s*")(\^?)[^"]+(")/, `$1$2${version}$3`)
      .replace(/("packageManager"\s*:\s*"bun@)[^"]+(")/, `$1${version}$2`)
    if (next === text && !text.includes(`"packageManager": "bun@${version}"`)) {
      throw new Error(`${file} 缺少 packageManager/@types/bun`)
    }
    return { text, next }
  }
  const next = text.replace(/bun@\d+\.\d+\.\d+/g, `bun@${version}`)
  if (next === text && !text.includes(`bun@${version}`)) {
    throw new Error(`${file} 里找不到 bun@x.y.z`)
  }
  return { text, next }
}

/** @param {string} file @param {string} kind @param {string} version */
function rewriteNodeConst(file, kind, version) {
  const text = readFileSync(file, 'utf8')
  const pattern = {
    'node-const': /(export const NODE_VERSION = ')[^']+(')/,
    'node-json': /("node":\s*")[^"]+(")/,
    'node-yaml': /(^\s*node:\s*")[^"]+(")/m,
  }[kind]
  if (!pattern) throw new Error(`未知的 Node 同步类型：${kind}`)
  const next = text.replace(pattern, `$1${version}$2`)
  if (next === text && !text.includes(version)) {
    throw new Error(`${file} 里找不到 Node 版本声明`)
  }
  return { text, next }
}

/**
 * 检查所有生成物是否与 .mise.toml 一致；返回问题列表，不改文件。
 * @param {string} [repoRoot]
 */
export function checkBunVersion(repoRoot = REPO_ROOT) {
  const version = readBunVersion(repoRoot)
  const problems = []
  for (const [relative, kind] of TEXT_FILES) {
    const file = join(repoRoot, relative)
    try {
      const { text, next } = rewrite(file, kind, version)
      if (next !== text) problems.push(`${relative} 不是 .mise.toml 的 bun@${version}`)
    } catch (error) {
      problems.push(`${relative}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return problems
}

/**
 * 检查 --write 负责同步的 Node 常量。
 * @param {string} [repoRoot]
 */
export function checkNodeSynced(repoRoot = REPO_ROOT) {
  const version = readNodeVersion(repoRoot)
  const problems = []
  for (const [relative, kind] of NODE_CONST_FILES) {
    try {
      const { text, next } = rewriteNodeConst(join(repoRoot, relative), kind, version)
      if (next !== text) problems.push(`${relative} 不是 .mise.toml 的 node ${version}`)
    } catch (error) {
      problems.push(`${relative}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return problems
}

/**
 * 检查 engines、验收门槛与文档里的 Node 版本表述。
 * @param {string} [repoRoot]
 */
export function checkNodePins(repoRoot = REPO_ROOT) {
  const version = readNodeVersion(repoRoot)
  const major = Number(version.split('.')[0])
  const problems = []
  for (const [relative, expectedFor] of NODE_ENGINE_FILES) {
    const expected = expectedFor(major)
    try {
      const pkg = JSON.parse(readFileSync(join(repoRoot, relative), 'utf8'))
      if (pkg.engines?.node !== expected) problems.push(`${relative} engines.node 应为 ${expected}`)
    } catch (error) {
      problems.push(`${relative}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    const text = readFileSync(join(repoRoot, NODE_ACCEPTANCE_CLI), 'utf8')
    const expected = `< ${major}) throw new Error('Node.js ${major} is required')`
    if (!text.includes(expected)) problems.push(`${NODE_ACCEPTANCE_CLI} 的版本门槛应为 ${major}`)
  } catch (error) {
    problems.push(`${NODE_ACCEPTANCE_CLI}: ${error instanceof Error ? error.message : String(error)}`)
  }
  for (const relative of NODE_DOCS) {
    try {
      const text = readFileSync(join(repoRoot, relative), 'utf8')
      if (!text.includes(`Node.js ${major}`)) problems.push(`${relative} 未写 Node.js ${major}`)
    } catch (error) {
      problems.push(`${relative}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  try {
    const readme = readFileSync(join(repoRoot, 'README.md'), 'utf8')
    const bunVersion = readBunVersion(repoRoot)
    if (!readme.includes(`Bun ${bunVersion}`)) problems.push(`README.md 未写 Bun ${bunVersion}`)
  } catch (error) {
    problems.push(`README.md: ${error instanceof Error ? error.message : String(error)}`)
  }
  return problems
}

/** @param {string} [repoRoot] */
export function checkNodeVersion(repoRoot = REPO_ROOT) {
  return [...checkNodeSynced(repoRoot), ...checkNodePins(repoRoot)]
}

/** @param {string} [repoRoot] */
export function writeBunVersion(repoRoot = REPO_ROOT) {
  const version = readBunVersion(repoRoot)
  for (const [relative, kind] of TEXT_FILES) {
    const file = join(repoRoot, relative)
    const { text, next } = rewrite(file, kind, version)
    if (next !== text) writeFileSync(file, next)
  }
  return version
}

/** @param {string} [repoRoot] */
export function writeNodeVersion(repoRoot = REPO_ROOT) {
  const version = readNodeVersion(repoRoot)
  for (const [relative, kind] of NODE_CONST_FILES) {
    const file = join(repoRoot, relative)
    const { text, next } = rewriteNodeConst(file, kind, version)
    if (next !== text) writeFileSync(file, next)
  }
  return version
}

function main(argv) {
  // --print <bun|node>：给其它模块的构建脚本当只读 CLI 用（跨模块只走子进程，不 import）。
  const printIndex = argv.indexOf('--print')
  if (printIndex >= 0) {
    const what = argv[printIndex + 1]
    const repoRootIndex = argv.indexOf('--repo-root')
    const repoRoot = repoRootIndex >= 0 ? argv[repoRootIndex + 1] : REPO_ROOT
    if (!repoRoot) throw new Error('--repo-root 需要一个路径')
    if (what === 'bun') console.log(readBunVersion(repoRoot))
    else if (what === 'node') console.log(readNodeVersion(repoRoot))
    else throw new Error('--print 只支持 bun 或 node')
    return
  }
  const write = argv.includes('--write')
  const check = argv.includes('--check')
  if (write === check) throw new Error('需要且只能指定 --check、--write 或 --print')
  if (write) {
    const bunVersion = writeBunVersion()
    const nodeVersion = writeNodeVersion()
    console.log(`已同步 Bun ${bunVersion} / Node ${nodeVersion}`)
    return
  }
  const problems = [...checkBunVersion(), ...checkNodeVersion()]
  if (problems.length > 0) throw new Error(problems.join('\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
