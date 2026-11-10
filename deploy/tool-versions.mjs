#!/usr/bin/env node
/**
 * Bun 版本的唯一来源是仓库根的 .mise.toml。
 *
 * Dockerfile 用 ARG BUN_VERSION 由构建脚本传入；package.json / provision 默认值
 * 没有 include/变量语法，只能由这里同步。新增消费方时加到 FILES，别再手写版本。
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

/** @param {string} repoRoot */
export function readBunVersion(repoRoot = REPO_ROOT) {
  const text = readFileSync(join(repoRoot, '.mise.toml'), 'utf8')
  const match = /^bun\s*=\s*"([^"]+)"/m.exec(text)
  if (!match?.[1]) throw new Error('无法从 .mise.toml 读取 bun 版本')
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

function main(argv) {
  const write = argv.includes('--write')
  const check = argv.includes('--check')
  if (write === check) throw new Error('需要且只能指定 --check 或 --write')
  if (write) {
    const version = writeBunVersion()
    console.log(`已同步 Bun ${version}`)
    return
  }
  const problems = checkBunVersion()
  if (problems.length > 0) throw new Error(problems.join('\n'))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
}
