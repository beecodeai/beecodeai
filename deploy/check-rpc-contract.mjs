#!/usr/bin/env node
/**
 * 仓库级消费端扫描器：人侧 computer/* RPC 入参合同（D20）。
 *
 * 单一来源：server/tests/fixtures/computer-rpc-inputs.contract.json（Server 定义契约），由
 * deploy/rpc-contract-lib.mjs 从 Server handler 真实 schema 机械派生并锁定；
 * server/tests/computer-rpc-input-contract.test.ts 经 `--json` 子进程复核该一致性。
 *
 * 本文件扫描 webapp（src / tests / scripts）与 deploy 的请求体构造与 body 断言：
 *   - webapp SDK 模块 http.post('computer/x', params) 的 params 类型注解键集合
 *   - webapp 调用点 .computer.<m>({ ... })
 *   - 字面量请求体/断言：'computer/x', {...} 与 '/api/computer/x', { data: {...} }
 *   - e2e/fake server 的 req.url === '/api/computer/<m>' 分支里 params.<key> 读取
 * 非字面量请求体显式失败，不静默跳过；响应模型/设备侧 daemon/computer/* 等不在扫描域（见输出）。
 *
 * 另做运行期自覆盖断言，防「扫描根手列漏目录」：
 *   - A 枚举式：全仓可扫描文件里出现的人侧 computer/* 字面量命中，必须落在某个 SCAN_ROOT 下，
 *     或在 COVERAGE_EXCLUDES 显式排除清单里；否则失败并列出文件。
 *   - B 根贡献式：每个声明的 SCAN_ROOT 至少贡献一个消费点，否则失败。
 * 两条都只保证字面量命中覆盖；动态构造的方法名/别名枚举不到，由 unresolved（非字面量 body
 * 失败）+ 显式排除清单兜底，不把「枚举全仓」当成「覆盖完整」。
 *
 * 用法：
 *   node deploy/check-rpc-contract.mjs            # 人读输出；违规/未解析调用/契约漂移 -> exit 1
 *   node deploy/check-rpc-contract.mjs --json     # 机器输出
 *   node deploy/check-rpc-contract.mjs --points   # 额外打印每个已分析消费点（file:line method keys）
 *   node deploy/check-rpc-contract.mjs --repo-root <path>
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_REPO_ROOT,
  FIXTURE_RELATIVE,
  contractMapFrom,
  deriveServerContract,
  extractObjectEntries,
  findMatchingDelimiter,
  lineOf,
  loadContractFixture,
  skipString,
} from './rpc-contract-lib.mjs'

const SCAN_ROOTS = ['webapp/src', 'webapp/tests', 'webapp/scripts', 'deploy']
const IGNORE_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'tmp',
  '.git',
  'coverage',
  '.vite',
  'reports',
  'playwright-report',
  'test-results',
])
const SOURCE_EXT = /\.(?:mjs|cjs|js|jsx|ts|tsx)$/
// 自覆盖断言的显式排除清单：命中人侧 computer/* 字面量但属于「非消费端」的路径。
// 每条必须带理由，且会在输出里打印，新增排除要能被 review 看到。
const COVERAGE_EXCLUDES = [
  {
    path: 'server/',
    kind: 'prefix',
    skipScan: false,
    reason:
      '契约定义侧（methods.ts 定义方法名、computer-routes.ts / transient-routes.ts / gitea-routes.ts 注册 handler）与 Server 侧自测；人侧 computer/* 契约由 Server handler schema 派生，不是跨端消费端',
  },
  {
    path: 'webapp/android/',
    kind: 'prefix',
    skipScan: false,
    reason:
      '生成的 Android 工程：app/src/**/assets 下的 Web 打包产物与运行时资产是已扫描源码（webapp/src、deploy）的副本，不是独立的 RPC 消费端；不排除的话门禁结果会取决于「最近有没有构建过」',
  },
  {
    path: 'deploy/check-rpc-contract.mjs',
    kind: 'exact',
    skipScan: true,
    reason: 'tooling：检查器自身（内嵌方法名字面量与自覆盖规则）',
  },
  {
    path: 'deploy/acceptance/tests/rpc-contract.test.mjs',
    kind: 'exact',
    skipScan: true,
    reason: 'tooling：对抗测试夹具（内嵌坏样例片段，不是消费端）',
  },
]
// 本工具自身与其对抗测试：内部以字符串形式内嵌了「坏样例」片段，扫描消费点时要跳过。
const SELF_TOOLING_PATHS = new Set(
  COVERAGE_EXCLUDES.filter((entry) => entry.skipScan).map((entry) => entry.path),
)

function walkSourceFiles(dir, out) {
  let directoryEntries
  try {
    directoryEntries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of directoryEntries) {
    if (entry.isDirectory()) {
      if (!IGNORE_DIRS.has(entry.name)) walkSourceFiles(join(dir, entry.name), out)
    } else if (entry.isFile() && SOURCE_EXT.test(entry.name)) {
      out.push(join(dir, entry.name))
    }
  }
}

export function collectSourceFiles(repoRoot) {
  const out = []
  for (const root of SCAN_ROOTS) walkSourceFiles(join(repoRoot, root), out)
  out.sort()
  return out
}

/** 全仓可扫描文件（SOURCE_EXT，跳过 IGNORE_DIRS），供自覆盖断言枚举命中。 */
export function collectRepoScannableFiles(repoRoot) {
  const out = []
  walkSourceFiles(repoRoot, out)
  out.sort()
  return out
}

function inspectBody(state, { file, line, method, keys, source, hasSpread = false, checkRequired = true }) {
  const contract = state.contract.get(method)
  if (!contract) return
  const forbidden = keys.filter((key) => !contract.allowed.has(key))
  const missing =
    checkRequired && !hasSpread ? [...contract.required].filter((key) => !keys.includes(key)) : []
  state.points.push({ file, line, method, keys, source })
  if (forbidden.length > 0 || missing.length > 0) {
    state.violations.push({ file, line, method, forbidden, missing, source, keys })
  }
}

/** 精确到 computer/* 方法名（避免误匹配 daemon/computer/enroll 等）。 */
function computerMethodOfString(content, contract) {
  const index = content.lastIndexOf('computer/')
  if (index === -1) return null
  const method = content.slice(index)
  return contract.has(method) ? method : null
}

function enclosingAsyncMethod(text, matchIndex) {
  const re = /async\s+([A-Za-z_$][\w$]*)\s*\(/g
  let last = null
  let match
  while ((match = re.exec(text))) {
    if (match.index > matchIndex) break
    last = match
  }
  return last
}

function isTransportCall(text, stringStart) {
  const before = text.slice(Math.max(0, stringStart - 48), stringStart)
  return /\.(?:post|postBinary|request)\s*(?:<[^<>]*>)?\s*\(\s*$/.test(before)
}

/** TS 类型字面量 {...} 的顶层键（属性分隔符是 ';' 或换行，不是逗号）。 */
function extractTypeLiteralKeys(text, openIndex) {
  const closeIndex = findMatchingDelimiter(text, openIndex, '{', '}')
  const body = text.slice(openIndex + 1, closeIndex)
  const keys = []
  let depth = 0
  let i = 0
  while (i < body.length) {
    const ch = body[i]
    if (ch === '"' || ch === "'" || ch === '\x60') {
      i = skipString(body, i)
      continue
    }
    if (ch === '/' && body[i + 1] === '/') {
      const nl = body.indexOf('\n', i)
      i = nl === -1 ? body.length : nl + 1
      continue
    }
    if (ch === '/' && body[i + 1] === '*') {
      const end = body.indexOf('*/', i + 2)
      i = end === -1 ? body.length : end + 2
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(' || ch === '<') {
      depth += 1
      i += 1
      continue
    }
    if (ch === '}' || ch === ']' || ch === ')' || ch === '>') {
      if (depth > 0) depth -= 1
      i += 1
      continue
    }
    if (depth === 0 && /[A-Za-z_$]/.test(ch)) {
      let j = i
      while (j < body.length && /[\w$]/.test(body[j])) j += 1
      const name = body.slice(i, j)
      let k = j
      while (k < body.length && /\s/.test(body[k])) k += 1
      if (body[k] === '?') {
        k += 1
        while (k < body.length && /\s/.test(body[k])) k += 1
      }
      if (body[k] === ':') {
        keys.push(name)
        i = k + 1
        continue
      }
      i = j
      continue
    }
    i += 1
  }
  return [...new Set(keys)]
}

/** webapp SDK 模块：http.post('computer/x', params) 的 params 类型注解键集合。 */
function scanSdkParamTypes(state, file, text) {
  const callRe = /\.(?:post|postBinary|request)\s*(?:<[^<>]*>)?\s*\(\s*(['"\x60])([^'"\x60]*computer\/[a-z][\w-]*)\1/g
  let match
  while ((match = callRe.exec(text))) {
    const method = computerMethodOfString(match[2], state.contract)
    if (!method) continue
    const decl = enclosingAsyncMethod(text, match.index)
    if (!decl) throw new Error('cannot locate enclosing method for ' + method + ' in ' + file)
    const openParen = decl.index + decl[0].length - 1
    const closeParen = findMatchingDelimiter(text, openParen, '(', ')')
    const paramsText = text.slice(openParen, closeParen + 1)
    const objectMarker = paramsText.search(/:\s*\{/)
    let keys = []
    if (objectMarker !== -1) {
      const openBrace = openParen + paramsText.indexOf('{', objectMarker)
      keys = extractTypeLiteralKeys(text, openBrace)
    }
    inspectBody(state, {
      file,
      line: lineOf(text, match.index),
      method,
      keys,
      source: 'sdk-param-type',
      checkRequired: true,
    })
  }
}

/** webapp 调用点：.computer.<m>({ ... }) */
function scanSdkCallSites(state, file, text) {
  const re = /\.computer\.([A-Za-z_$][\w$]*)\s*\(\s*\{/g
  let match
  while ((match = re.exec(text))) {
    const method = 'computer/' + match[1]
    if (!state.contract.has(method)) continue
    const openBrace = match.index + match[0].length - 1
    const extracted = extractObjectEntries(text, openBrace)
    inspectBody(state, {
      file,
      line: lineOf(text, match.index),
      method,
      keys: extracted.entries.map((entry) => entry.key),
      source: 'call-site',
      hasSpread: extracted.hasSpread,
    })
  }
}

/** 字面量请求体 / body 断言：'computer/x', {...} 或 '/api/computer/x', { data: {...} } */
function scanLiteralBodies(state, file, text) {
  const stringRe = /(['"\x60])([^'"\x60\n]*computer\/[a-z][\w-]*)\1/g
  let match
  while ((match = stringRe.exec(text))) {
    const method = computerMethodOfString(match[2], state.contract)
    if (!method) continue
    if (file.startsWith('webapp/src/') && isTransportCall(text, match.index)) continue
    const line = lineOf(text, match.index)
    const after = text.slice(stringRe.lastIndex)
    const isUrl = match[2].length !== method.length
    const commaObject = /^\s*,\s*\{/.exec(after)
    if (commaObject) {
      const openBrace = stringRe.lastIndex + commaObject[0].length - 1
      if (isUrl) {
        const optionsEnd = findMatchingDelimiter(text, openBrace, '{', '}')
        const optionsText = text.slice(openBrace, optionsEnd)
        const dataMatch = /\b(data|body)\s*:\s*\{/.exec(optionsText)
        if (!dataMatch) {
          state.skipped.push({ file, line, method, reason: 'url options without inline data/body object' })
          continue
        }
        const openData = openBrace + dataMatch.index + dataMatch[0].length - 1
        const extracted = extractObjectEntries(text, openData)
        inspectBody(state, {
          file,
          line,
          method,
          keys: extracted.entries.map((entry) => entry.key),
          source: 'url-body',
          hasSpread: extracted.hasSpread,
        })
      } else {
        const extracted = extractObjectEntries(text, openBrace)
        inspectBody(state, {
          file,
          line,
          method,
          keys: extracted.entries.map((entry) => entry.key),
          source: 'literal-body',
          hasSpread: extracted.hasSpread,
        })
      }
      continue
    }
    if (!isUrl && isArgumentPosition(text, match.index)) {
      const comma = /^\s*,/.exec(after)
      const rest = comma ? after.slice(comma[0].length).replace(/^\s+/, '') : ''
      const first = rest[0]
      const dynamic =
        rest.length > 0 && first !== '{' && first !== ')' && first !== ']' && first !== "'" && first !== '"' && first !== '\x60'
      const callee = enclosingCallee(text, match.index)
      const isRawTransport = file.startsWith('webapp/') && callee !== null && callee.endsWith('.request')
      if (isRawTransport && dynamic) {
        state.skipped.push({ file, line, method, reason: 'raw SDK transport call HttpClient.request (not a product request body)' })
      } else if (dynamic) {
        state.unresolved.push({ file, line, method, reason: 'non-literal request body' })
      }
    }
  }
}

function isArgumentPosition(text, index) {
  let i = index - 1
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  return i >= 0 && (text[i] === '(' || text[i] === ',' || text[i] === '[')
}

/** 方法字符串作为第一个实参时，返回其调用者链（如 client.request / rpc / fetch）。 */
function enclosingCallee(text, stringStart) {
  let i = stringStart - 1
  while (i >= 0 && /\s/.test(text[i])) i -= 1
  if (text[i] !== '(') return null
  let j = i - 1
  while (j >= 0 && /[\w$.]/.test(text[j])) j -= 1
  return text.slice(j + 1, i)
}

/** fake server：req.url === '/api/computer/<m>' 分支内对请求体 params.<key> 的读取。 */
function scanHandlerParamReads(state, file, text) {
  const re = /\b(?:req|request)\.url\s*===\s*(['"\x60])([^'"\x60]*\/api\/computer\/[a-z][\w-]*)\1/g
  let match
  while ((match = re.exec(text))) {
    const method = computerMethodOfString(match[2], state.contract)
    if (!method) continue
    const line = lineOf(text, match.index)
    let i = re.lastIndex
    while (i < text.length && /\s/.test(text[i])) i += 1
    if (text[i] === ')') {
      i += 1
      while (i < text.length && /\s/.test(text[i])) i += 1
    }
    if (text[i] !== '{') {
      state.skipped.push({ file, line, method, reason: 'handler branch without a block body' })
      continue
    }
    const blockEnd = findMatchingDelimiter(text, i, '{', '}')
    const block = text.slice(i, blockEnd)
    const readRe = /\b(?:params|body)\.([A-Za-z_$][\w$]*)/g
    const keys = []
    let read
    while ((read = readRe.exec(block))) keys.push(read[1])
    const unique = [...new Set(keys)]
    if (unique.length === 0) continue
    inspectBody(state, {
      file,
      line,
      method,
      keys: unique,
      source: 'handler-param-read',
      checkRequired: false,
    })
  }
}

function scanSource(state, file, text) {
  if (file.startsWith('webapp/src/')) scanSdkParamTypes(state, file, text)
  scanSdkCallSites(state, file, text)
  scanLiteralBodies(state, file, text)
  scanHandlerParamReads(state, file, text)
}

/** 用给定 sources（{file, text}）与 contract Map 跑扫描，供回归/对抗用例复用。 */
export function scanSources({ sources, contract }) {
  const state = { contract, points: [], violations: [], unresolved: [], skipped: [] }
  for (const source of sources) scanSource(state, source.file, source.text)
  return state
}

function isUnderScanRoot(file, scanRoots = SCAN_ROOTS) {
  return scanRoots.some((root) => file === root || file.startsWith(root + '/'))
}

function matchesCoverageExclude(file, excludes = COVERAGE_EXCLUDES) {
  return excludes.some((entry) =>
    entry.kind === 'prefix' ? file.startsWith(entry.path) : file === entry.path,
  )
}

/** 文本里出现的人侧 computer/* 方法字面量（按 contract 精确匹配，天然排除 daemon/computer/* 等）。 */
export function findContractMethodLiterals(text, contract) {
  const re = /computer\/[a-z][\w-]*/g
  const found = new Set()
  let match
  while ((match = re.exec(text))) {
    if (contract.has(match[0])) found.add(match[0])
  }
  return [...found]
}

/**
 * 自覆盖断言 A：可扫描文件里出现的人侧 computer/* 字面量，必须落在某个 SCAN_ROOT 下或在
 * 显式排除清单里；否则视为未覆盖命中，返回 { file, methods }。只保证字面量命中覆盖；
 * 动态构造的方法名/别名枚举不到。
 */
export function findCoverageGaps({ files, contract, scanRoots = SCAN_ROOTS, excludes = COVERAGE_EXCLUDES }) {
  const gaps = []
  for (const { file, text } of files) {
    if (isUnderScanRoot(file, scanRoots) || matchesCoverageExclude(file, excludes)) continue
    const methods = findContractMethodLiterals(text, contract)
    if (methods.length > 0) gaps.push({ file, methods })
  }
  return gaps
}

/** 自覆盖断言 B：返回没有贡献任何消费点的已声明 SCAN_ROOT。 */
export function findEmptyScanRoots({ points, scanRoots = SCAN_ROOTS }) {
  return scanRoots.filter(
    (root) => !points.some((point) => point.file === root || point.file.startsWith(root + '/')),
  )
}

const SKIP_PATTERNS = [
  "webapp 单测里用裸 action 名（如 ['status', {...}] 配 client.computer[action]）的表驱动断言：方法名不是 computer/* 字面量，无法机械关联；对应 SDK 入参类型已单独检查。",
  '通过变量/数组间接访问 .body.<key> / request.body.<key> 的断言：断言处无方法字面量；不是请求体构造。',
  'Server→Daemon 请求体（server/src/daemon-client.ts）与设备侧 daemon/computer/*：不是人侧 computer/*，不在扫描域。',
  '响应模型 / fake server 返回字段（如 ComputerStatusSchema.extend({ computerId }) 与 res 返回的 computerId）：不是请求体。',
]

export function runCheck({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const derived = deriveServerContract(repoRoot)
  const fixture = loadContractFixture(repoRoot)
  const fixtureMatchesDerived =
    fixture.schemaVersion === derived.schemaVersion &&
    JSON.stringify(fixture.methods) === JSON.stringify(derived.methods)
  const contract = contractMapFrom(derived.methods)
  const state = { contract, points: [], violations: [], unresolved: [], skipped: [] }
  const excludedTooling = []
  for (const absolute of collectSourceFiles(repoRoot)) {
    const file = relative(repoRoot, absolute).split('\\').join('/')
    if (SELF_TOOLING_PATHS.has(file)) {
      excludedTooling.push(file)
      continue
    }
    scanSource(state, file, readFileSync(absolute, 'utf8'))
  }
  state.points.sort((a, b) => (a.file + ':' + a.line < b.file + ':' + b.line ? -1 : 1))

  const coverageFiles = collectRepoScannableFiles(repoRoot).map((absolute) => ({
    file: relative(repoRoot, absolute).split('\\').join('/'),
    text: readFileSync(absolute, 'utf8'),
  }))
  const coverageGaps = findCoverageGaps({ files: coverageFiles, contract })
  const emptyScanRoots = findEmptyScanRoots({ points: state.points })
  const scanRootPoints = SCAN_ROOTS.map((root) => ({
    root,
    points: state.points.filter((point) => point.file === root || point.file.startsWith(root + '/')).length,
  }))

  const ok =
    fixtureMatchesDerived &&
    state.violations.length === 0 &&
    state.unresolved.length === 0 &&
    coverageGaps.length === 0 &&
    emptyScanRoots.length === 0
  return {
    ok,
    repoRoot,
    fixturePath: FIXTURE_RELATIVE,
    fixtureMatchesDerived,
    contract: derived,
    points: state.points,
    violations: state.violations,
    unresolved: state.unresolved,
    skipped: state.skipped,
    excludedTooling,
    coverageGaps,
    emptyScanRoots,
    scanRootPoints,
    coverageExcludes: COVERAGE_EXCLUDES.map(({ path: excludePath, kind, reason }) => ({
      path: excludePath,
      kind,
      reason,
    })),
  }
}

function formatHuman(result, { showPoints = false } = {}) {
  const lines = []
  lines.push('RPC input contract check (human-side computer/*)')
  lines.push('  source of truth: server handler schemas -> ' + result.fixturePath)
  lines.push('')
  for (const entry of result.contract.methods) {
    const keys = [...entry.required, ...entry.optional.map((key) => key + '?')].join(', ')
    lines.push('  ' + entry.method.padEnd(28) + (entry.strict ? 'strict ' : '       ') + (keys || '(none)'))
  }
  lines.push('')
  lines.push('fixture matches derived Server schema: ' + (result.fixtureMatchesDerived ? 'yes' : 'NO'))
  lines.push('scanned consumer points: ' + result.points.length)
  lines.push('excluded tooling files (self + adversarial fixtures): ' + result.excludedTooling.join(', '))
  lines.push(
    'scan root consumer points: ' + result.scanRootPoints.map((entry) => entry.root + '=' + entry.points).join(' '),
  )
  lines.push(
    'self-coverage: ' + result.coverageGaps.length + ' computer/* literal file(s) outside scan roots and excludes',
  )
  lines.push('coverage excludes (non-consumer, with reasons):')
  for (const entry of result.coverageExcludes) lines.push('  - ' + entry.path + '  (' + entry.reason + ')')
  if (showPoints) {
    lines.push('')
    lines.push('analyzed consumer points:')
    for (const point of result.points) {
      lines.push(
        '  ' + point.file + ':' + point.line + '  ' + point.method + '  [' + point.source + '] { ' + point.keys.join(', ') + ' }',
      )
    }
  } else {
    lines.push('')
    lines.push('analyzed consumer points: ' + result.points.length + ' (pass --points for the full file:line list)')
  }
  if (result.skipped.length > 0) {
    lines.push('')
    lines.push('skipped (unverifiable but non-failing):')
    for (const skip of result.skipped) {
      lines.push('  ' + skip.file + ':' + skip.line + '  ' + skip.method + '  ' + skip.reason)
    }
  }
  if (result.coverageGaps.length > 0) {
    lines.push('')
    lines.push('coverage gaps (computer/* literals outside scan roots and excludes -> fail):')
    for (const gap of result.coverageGaps) lines.push('  ' + gap.file + '  ' + gap.methods.join(', '))
  }
  if (result.emptyScanRoots.length > 0) {
    lines.push('')
    lines.push('scan roots contributing zero consumer points -> fail:')
    for (const root of result.emptyScanRoots) lines.push('  ' + root)
  }
  lines.push('')
  lines.push('documented out-of-scope patterns:')
  for (const pattern of SKIP_PATTERNS) lines.push('  - ' + pattern)
  if (result.unresolved.length > 0) {
    lines.push('')
    lines.push('unresolved (non-literal request body -> fail):')
    for (const item of result.unresolved) {
      lines.push('  ' + item.file + ':' + item.line + '  ' + item.method + '  ' + item.reason)
    }
  }
  if (result.violations.length > 0) {
    lines.push('')
    lines.push('violations:')
    for (const item of result.violations) {
      const parts = []
      if (item.forbidden.length > 0) parts.push('disallowed key(s) ' + item.forbidden.join(', '))
      if (item.missing.length > 0) parts.push('missing required key(s) ' + item.missing.join(', '))
      lines.push('  ' + item.file + ':' + item.line + '  ' + item.method + '  ' + parts.join('; ') + '  [' + item.source + ']')
    }
  }
  lines.push('')
  lines.push(
    result.ok
      ? 'OK: all analyzed consumers match the Server input contract.'
      : 'FAIL: ' +
          [
            result.fixtureMatchesDerived ? null : 'fixture diverged from Server schema',
            result.violations.length > 0 ? result.violations.length + ' contract violation(s)' : null,
            result.unresolved.length > 0 ? result.unresolved.length + ' unresolved request body/bodies' : null,
            result.coverageGaps.length > 0
              ? result.coverageGaps.length + ' computer/* literal file(s) outside scan roots/excludes'
              : null,
            result.emptyScanRoots.length > 0
              ? result.emptyScanRoots.length + ' scan root(s) with zero consumer points'
              : null,
          ]
            .filter(Boolean)
            .join('; '),
  )
  return lines.join('\n')
}

export function main(argv = process.argv.slice(2)) {
  const json = argv.includes('--json')
  const showPoints = argv.includes('--points')
  const rootIndex = argv.indexOf('--repo-root')
  const repoRoot = rootIndex === -1 ? DEFAULT_REPO_ROOT : resolve(argv[rootIndex + 1])
  const result = runCheck({ repoRoot })
  if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n')
  else process.stdout.write(formatHuman(result, { showPoints }) + '\n')
  return result.ok ? 0 : 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main()
}
