/**
 * Shared, repo-level derivation for the human-side computer/* RPC input contract.
 *
 * 单一实现：仓库级消费端扫描器（deploy/check-rpc-contract.mjs）与 Server 侧 lock 测试
 * （server/tests/computer-rpc-input-contract.test.ts，经 `--json` 子进程调用）都从这里取派生结果。
 * 本文件属 deploy 工具，只读 server/src 与 server/tests/fixtures/computer-rpc-inputs.contract.json。
 *
 * 解析目标是 handler 内真实的内联 zod schema：parse(z.object({ ... })[.strict()], raw)。
 * 任何派生失败都 fail-loud（缺方法、找不到 schema、出现不支持的形态都抛错），不静默返回空。
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const FIXTURE_RELATIVE = 'server/tests/fixtures/computer-rpc-inputs.contract.json'
const BACKTICK = '\x60'

export function skipString(text, index) {
  const quote = text[index]
  if (quote === BACKTICK) {
    let i = index + 1
    while (i < text.length) {
      const ch = text[i]
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === BACKTICK) return i + 1
      if (ch === '$' && text[i + 1] === '{') {
        i = findMatchingDelimiter(text, i + 1, '{', '}') + 1
        continue
      }
      i += 1
    }
    throw new Error('Unterminated template literal')
  }
  let i = index + 1
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) return i + 1
    i += 1
  }
  throw new Error('Unterminated string')
}

export function findMatchingDelimiter(text, openIndex, open, close) {
  let depth = 0
  let i = openIndex
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === BACKTICK) {
      i = skipString(text, i)
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl + 1
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
      continue
    }
    if (ch === open) depth += 1
    else if (ch === close) {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  throw new Error("Unbalanced '" + open + close + "' starting at offset " + openIndex)
}

function skipToTopLevelComma(text, start) {
  let depth = 0
  let i = start
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === BACKTICK) {
      i = skipString(text, i)
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i)
      i = nl === -1 ? text.length : nl + 1
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end === -1 ? text.length : end + 2
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1
      i += 1
      continue
    }
    if (ch === '}' || ch === ']' || ch === ')') {
      if (depth === 0) return i
      depth -= 1
      i += 1
      continue
    }
    if (ch === ',' && depth === 0) return i
    i += 1
  }
  return text.length
}

/** 返回对象字面量 {...} 的顶层属性 [{key, rawValue}]，兼容 shorthand / 引号 key / 展开。 */
export function extractObjectEntries(text, openIndex) {
  const closeIndex = findMatchingDelimiter(text, openIndex, '{', '}')
  const body = text.slice(openIndex + 1, closeIndex)
  const entries = []
  let hasSpread = false
  let i = 0
  while (i < body.length) {
    while (i < body.length && (body[i] === ',' || /\s/.test(body[i]))) i += 1
    if (i >= body.length) break
    if (body.startsWith('...', i)) {
      hasSpread = true
      i = skipToTopLevelComma(body, i + 3)
      continue
    }
    let key
    if (body[i] === '"' || body[i] === "'" || body[i] === BACKTICK) {
      const end = skipString(body, i)
      key = body.slice(i + 1, end - 1)
      i = end
    } else if (/[A-Za-z_$]/.test(body[i])) {
      let j = i
      while (j < body.length && /[\w$]/.test(body[j])) j += 1
      key = body.slice(i, j)
      i = j
    } else {
      i = skipToTopLevelComma(body, i)
      continue
    }
    let after = i
    while (after < body.length && /\s/.test(body[after])) after += 1
    if (body[after] === ':') {
      const valueStart = after + 1
      const valueEnd = skipToTopLevelComma(body, valueStart)
      entries.push({ key, rawValue: body.slice(valueStart, valueEnd).trim() })
      i = valueEnd
    } else {
      entries.push({ key, rawValue: '' })
      i = after
    }
  }
  return { entries, hasSpread }
}

export function lineOf(text, index) {
  let line = 1
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1
  return line
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^()|[\]\\]/g, '\\$&')
}

/** 从 methods.ts 提取 SERVER_METHODS 全部方法名（顺序即定义顺序）。 */
export function extractServerMethods(text) {
  const start = text.indexOf('export const SERVER_METHODS = [')
  if (start === -1) throw new Error('SERVER_METHODS not found in server/src/methods.ts')
  const end = text.indexOf('] as const', start)
  if (end === -1) throw new Error("SERVER_METHODS '] as const' terminator not found")
  const methods = []
  const re = /'([^']+)'/g
  let match
  const body = text.slice(start, end)
  while ((match = re.exec(body))) methods.push(match[1])
  if (methods.length === 0) throw new Error('SERVER_METHODS parsed to zero methods')
  return methods
}

function extractRegisterEntries(text) {
  const entries = []
  const re = /'([a-z][^']*\/[^']*)'\s*:\s*([A-Za-z_$][\w$]*)/g
  let match
  while ((match = re.exec(text))) entries.push({ method: match[1], handler: match[2] })
  return entries
}

/** 解析单个 handler 的内联输入 schema；形态不支持则抛错（fail-loud）。 */
export function parseHandlerInput(text, handler) {
  const declRe = new RegExp('const\\s+' + escapeRegExp(handler) + '\\s*:\\s*RpcHandler\\s*=')
  const decl = declRe.exec(text)
  if (!decl) throw new Error('handler ' + handler + ' not found')
  const parseRe = /\bparse\s*\(/g
  parseRe.lastIndex = decl.index
  const parseMatch = parseRe.exec(text)
  if (!parseMatch) throw new Error('parse() not found in handler ' + handler)
  const zObjectRe = /z\s*\.\s*object\s*\(/g
  zObjectRe.lastIndex = parseMatch.index
  const zObjectMatch = zObjectRe.exec(text)
  if (!zObjectMatch) throw new Error('inline z.object() input schema not found in handler ' + handler)
  const parenIndex = zObjectMatch.index + zObjectMatch[0].length - 1
  const openIndex = text.indexOf('{', parenIndex)
  if (openIndex === -1) throw new Error('z.object() has no object literal in handler ' + handler)
  const extracted = extractObjectEntries(text, openIndex)
  if (extracted.hasSpread) throw new Error('input schema spread is not supported in handler ' + handler)
  const closeIndex = findMatchingDelimiter(text, openIndex, '{', '}')
  const strict = /^\}\s*\)\s*\.strict\s*\(/.test(text.slice(closeIndex))
  const required = []
  const optional = []
  for (const entry of extracted.entries) {
    if (/\.optional\(\)|\.default\(/.test(entry.rawValue)) optional.push(entry.key)
    else required.push(entry.key)
  }
  // 零入参 handler（parse(z.object({}), raw)）是合法形态，解析为空 required/optional；
  // 缺 parse()、缺 z.object()、spread 仍在上方 fail-loud。
  return { strict, required, optional }
}

/**
 * 从 Server handler 源码派生人侧 computer/* 入参契约。
 * 冲突/缺失均抛错；只读 server/src。
 */
export function deriveServerContract(repoRoot = DEFAULT_REPO_ROOT) {
  const serverSrc = join(repoRoot, 'server', 'src')
  const methodsText = readFileSync(join(serverSrc, 'methods.ts'), 'utf8')
  const computerMethods = extractServerMethods(methodsText).filter((m) => m.startsWith('computer/'))
  if (computerMethods.length === 0) throw new Error('no human-side computer/* method found in SERVER_METHODS')
  const routeFiles = ['computer-routes.ts', 'transient-routes.ts', 'gitea-routes.ts']
  const handlerByMethod = new Map()
  for (const file of routeFiles) {
    const text = readFileSync(join(serverSrc, file), 'utf8')
    for (const entry of extractRegisterEntries(text)) {
      if (!computerMethods.includes(entry.method)) continue
      handlerByMethod.set(entry.method, { handler: entry.handler, file })
    }
  }
  const methods = []
  for (const method of computerMethods) {
    const found = handlerByMethod.get(method)
    if (!found) throw new Error('no route registration found for ' + method)
    const text = readFileSync(join(serverSrc, found.file), 'utf8')
    const input = parseHandlerInput(text, found.handler)
    methods.push({ method, strict: input.strict, required: input.required, optional: input.optional })
  }
  methods.sort((a, b) => (a.method < b.method ? -1 : a.method > b.method ? 1 : 0))
  return { schemaVersion: 1, methods }
}

export function loadContractFixture(repoRoot = DEFAULT_REPO_ROOT) {
  return JSON.parse(readFileSync(join(repoRoot, FIXTURE_RELATIVE), 'utf8'))
}

/** 校验 fixture 结构完备（fail-loud），并转成 method -> {allowed, required, optional} 映射。 */
export function contractMapFrom(methods) {
  if (!Array.isArray(methods) || methods.length === 0) throw new Error('contract methods must be a non-empty array')
  const map = new Map()
  for (const entry of methods) {
    if (!entry || typeof entry.method !== 'string') throw new Error('contract entry missing method')
    if (!Array.isArray(entry.required) || !Array.isArray(entry.optional)) {
      throw new Error('contract entry ' + entry.method + ' missing required/optional arrays')
    }
    if (map.has(entry.method)) throw new Error('duplicate contract method ' + entry.method)
    map.set(entry.method, {
      strict: entry.strict === true,
      required: new Set(entry.required),
      optional: new Set(entry.optional),
      allowed: new Set([...entry.required, ...entry.optional]),
    })
  }
  return map
}
