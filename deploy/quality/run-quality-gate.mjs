#!/usr/bin/env node
/**
 * 质量门禁：死代码阻断（knip）+ 克隆报告（jscpd）+ 结构重复测试候选（L3）+ 文件行数（L4）+ Shell 静态检查（L5）。
 *
 * 模式（五选一，均与 workflow 的独立步骤对应）：
 *   --report-only-death         只跑 L1（默认）
 *   --report-only-duplication   只跑 L2
 *   --report-only-tests         只跑 L3
 *   --report-only-length        只跑 L4；带 --base-ref 判本次改动（阻断），不带则清点超限文件
 *   --report-only-shell         只跑 L5
 *
 * 退出码：0 通过；1 有新增死代码 / stale 基线 / 行数超限 / shell warning；2 扫描/配置/解析/结构错误。
 * 机器结果始终完整写入 --report-dir；只有面向人的日志按 --limit 截断。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const args = process.argv.slice(2)
const get = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d }
const has = (n) => args.includes(n)

const REPO = path.resolve(get('--repo', process.cwd()))
const BIN = path.join(REPO, 'webapp', 'node_modules', '.bin')
const LIMIT = Number(get('--limit', 10))
const MODE = has('--report-only-length') ? 'length'
  : has('--report-only-duplication') ? 'duplication'
  : has('--report-only-tests') ? 'tests'
  : has('--report-only-shell') ? 'shell'
  : 'death'
const BASELINE = path.resolve(REPO, get('--baseline', 'deploy/quality/baseline.json'))
const REPORT_DIR = path.resolve(REPO, get('--report-dir', path.join('tmp', 'quality')))
const WRITE_BASELINE = get('--write-baseline')

const MODULES = ['webapp', 'daemon', 'server']
const env = { ...process.env, PLAYWRIGHT_BASE_URL: process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000' }
const run = (cmd, argv, cwd, timeout = 300000) => spawnSync(cmd, argv, { cwd, encoding: 'utf8', timeout, env })
const log = (line) => console.log(line)

// ---------- L1: knip ----------
function scanModule(m) {
  const bin = path.join(BIN, 'knip')
  if (!fs.existsSync(bin)) return { error: 'knip binary missing: ' + bin }
  const cfg = path.join(REPO, m, 'knip.production.json')
  if (!fs.existsSync(cfg)) return { error: 'config missing: ' + path.relative(REPO, cfg) }
  const res = run(bin, ['--config', 'knip.production.json', '--production', '--reporter', 'json', '--no-progress'], path.join(REPO, m))
  if (res.status !== 0 && res.status !== 1) return { error: 'knip exit ' + res.status + ': ' + (res.stderr ?? '').slice(0, 300) }
  let json
  try { json = JSON.parse(res.stdout) } catch (e) { return { error: 'json parse failed: ' + e.message } }
  if (!json || !Array.isArray(json.issues)) return { error: 'schema error: issues is not an array' }
  const files = [], exports = []
  for (const issue of json.issues) {
    if (!issue || typeof issue.file !== 'string') return { error: 'schema error: issue.file missing' }
    for (const f of issue.files ?? []) files.push(f.name)
    for (const e of issue.exports ?? []) exports.push(issue.file + '#' + e.name)
  }
  return { files: [...new Set(files)].sort(), exports: [...new Set(exports)].sort() }
}

function deathGate() {
  let baseline
  try { baseline = fs.existsSync(BASELINE) ? JSON.parse(fs.readFileSync(BASELINE, 'utf8')) : { knip: {} } }
  catch (e) { log('L1-ERROR baseline ' + path.relative(REPO, BASELINE) + ': ' + e.message); return { report: { baseline: { status: 'ERROR', error: 'baseline parse failed' } }, exit: 2 } }
  const report = {}
  let hasNew = false, hasError = false
  for (const m of MODULES) {
    const r = scanModule(m)
    if (r.error) { report[m] = { status: 'ERROR', error: r.error }; hasError = true; continue }
    const base = baseline.knip?.[m] ?? { files: [], exports: [] }
    const newFiles = r.files.filter((f) => !(base.files ?? []).includes(f))
    const newExports = r.exports.filter((f) => !(base.exports ?? []).includes(f))
    const stale = [...(base.files ?? []).filter((f) => !r.files.includes(f)), ...(base.exports ?? []).filter((f) => !r.exports.includes(f))]
    report[m] = { status: newFiles.length || newExports.length ? 'NEW' : 'OK', files: r.files, exports: r.exports, newFiles, newExports, staleBaseline: stale }
    if (newFiles.length || newExports.length) hasNew = true
  }
  const stale = Object.values(report).some((v) => (v.staleBaseline ?? []).length)
  for (const [m, v] of Object.entries(report)) {
    if (m === 'baseline') continue
    log(v.status === 'ERROR' ? `L1 ${m} ERROR ${v.error}` : `L1 ${m} ${v.status} files=${v.files.length} exports=${v.exports.length} newFiles=${v.newFiles.length} newExports=${v.newExports.length} stale=${v.staleBaseline.length}`)
  }
  for (const [m, v] of Object.entries(report)) {
    if (m === 'baseline') continue
    for (const f of v.newFiles ?? []) log(`NEW-DEAD-FILE ${m} ${f}`)
    for (const e of v.newExports ?? []) log(`NEW-DEAD-EXPORT ${m} ${e}`)
    if ((v.newFiles ?? []).length)
      log(`HINT 新增独立 bundle 入口（如 Bun.build 的 entrypoints、vite 的 input）必须同时登记 ${m}/knip.production.json 的 entry，否则生产视图会把它判成死文件`)
    for (const s of v.staleBaseline ?? []) log(`STALE-BASELINE ${m} ${s}`)
  }
  if (WRITE_BASELINE) {
    if (hasError) log('REFUSE-WRITE-BASELINE: 有模块扫描失败，保留原基线文件')
    else {
      const out = { knip: {} }
      for (const m of MODULES) out.knip[m] = { files: report[m].files ?? [], exports: report[m].exports ?? [] }
      try {
        const target = path.resolve(REPO, WRITE_BASELINE)
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, JSON.stringify(out, null, 1) + '\n')
        log('baseline written to ' + path.relative(REPO, target))
      } catch (e) { log('L1-ERROR write baseline failed: ' + e.message); hasError = true }
    }
  }
  return { report, exit: hasError ? 2 : hasNew || stale ? 1 : 0 }
}

// ---------- L2: jscpd ----------
function duplication() {
  const targets = [['webapp', 'src'], ['webapp', 'tests'], ['daemon', 'src tests'], ['server', 'src tests']]
  const out = {}
  let hasError = false
  const bin = path.join(BIN, 'jscpd')
  if (!fs.existsSync(bin)) {
    for (const [mod, target] of targets) out[mod + ':' + target] = { error: 'jscpd binary missing: ' + bin }
    log('L2-ERROR ' + 'jscpd binary missing: ' + bin)
    return { out, hasError: true }
  }
  for (const [mod, target] of targets) {
    const key = mod + ':' + target
    const dir = path.join(REPORT_DIR, 'jscpd-' + mod + '-' + target.replace(/ /g, '-'))
    try { fs.mkdirSync(dir, { recursive: true }) } catch (e) { out[key] = { error: 'mkdir failed: ' + e.message }; hasError = true; continue }
    const res = run(bin, ['--min-lines', '10', '--min-tokens', '70', '--reporters', 'json', '--output', dir, '--format', 'typescript,tsx', ...target.split(' ')], path.join(REPO, mod))
    if (res.status !== 0) { out[key] = { error: 'jscpd exit ' + res.status }; hasError = true; continue }
    try {
      const rep = JSON.parse(fs.readFileSync(path.join(dir, 'jscpd-report.json'), 'utf8'))
      const s = rep.statistics.total
      out[key] = { clones: s.clones, duplicatedLines: s.duplicatedLines, percentage: Number(s.percentage.toFixed(2)) }
    } catch (e) { out[key] = { error: 'report parse failed: ' + e.message }; hasError = true }
  }
  for (const [k, v] of Object.entries(out)) log(v.error ? `L2 ERROR ${k} ${v.error}` : `L2 ${k} clones=${v.clones} lines=${v.duplicatedLines} pct=${v.percentage}`)
  return { out, hasError }
}

// ---------- L3: structural duplicate tests ----------
function redundantTests() {
  let ts
  try { ts = createRequire(path.join(REPO, 'webapp', 'package.json'))('typescript') }
  catch (e) { log('L3-ERROR typescript: ' + e.message); return { result: { setup: { status: 'ERROR', error: 'typescript load failed: ' + e.message } }, hasError: true } }
  const printer = ts.createPrinter({ removeComments: true })
  const sha = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12)
  const rootIdent = (expr) => ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? rootIdent(expr.expression) : ts.isCallExpression(expr) ? rootIdent(expr.expression) : null
  const hasEach = (expr) => ts.isPropertyAccessExpression(expr) ? (expr.name.text === 'each' || hasEach(expr.expression)) : ts.isCallExpression(expr) ? hasEach(expr.expression) : false
  const TEST_ROOTS = new Set(['it', 'test', 'xit', 'xtest'])
  const TEST_MODIFIERS = new Set(['only', 'skip', 'concurrent', 'each', 'skipIf', 'runIf', 'fails', 'sequential', 'todo'])
  const SUITE_ROOTS = new Set(['describe', 'xdescribe', 'fdescribe'])
  const isTestCall = (expr) => ts.isIdentifier(expr) ? TEST_ROOTS.has(expr.text) : ts.isCallExpression(expr) ? isTestCall(expr.expression) : ts.isPropertyAccessExpression(expr) ? (TEST_MODIFIERS.has(expr.name.text) && isTestCall(expr.expression)) : false
  const staticTitle = (n) => !n ? null : ts.isStringLiteral(n) ? n.text : ts.isNoSubstitutionTemplateLiteral(n) ? n.text : null

  const result = {}
  let hasError = false
  for (const mod of ['daemon', 'server', 'webapp']) {
    const scanDir = path.join(REPO, mod, 'tests')
    if (!fs.existsSync(scanDir)) { result[mod] = { status: 'ERROR', error: 'scan directory missing: ' + path.relative(REPO, scanDir) }; log('L3-ERROR ' + mod + ' ' + result[mod].error); hasError = true; continue }
    const files = []
    const rec = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (['node_modules', 'dist', 'tmp', '.git', '.vite'].includes(e.name)) continue; const p = path.join(d, e.name); if (e.isDirectory()) rec(p); else if (/\.(test|spec)\.(ts|tsx)$/.test(e.name)) files.push(p) } }
    try { rec(scanDir) } catch (e) { result[mod] = { status: 'ERROR', error: 'scan failed: ' + e.message }; log('L3-ERROR ' + mod + ' ' + result[mod].error); hasError = true; continue }
    const bodies = new Map(), titles = new Map()
    let declarations = 0, parameterized = 0, suites = 0, moduleError = null
    for (const file of files) {
      const rel = path.relative(REPO, file)
      let src
      try { src = fs.readFileSync(file, 'utf8') } catch (e) { moduleError = rel + ': read failed: ' + e.message; break }
      let sf
      try { sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS) }
      catch (e) { moduleError = rel + ': parse failed: ' + e.message; break }
      const diags = sf.parseDiagnostics ?? []
      if (diags.length) { moduleError = rel + ': ' + ts.flattenDiagnosticMessageText(diags[0].messageText, ' '); break }
      const visit = (node, suitePath) => {
        if (ts.isCallExpression(node)) {
          const root = rootIdent(node.expression)
          if (root && SUITE_ROOTS.has(root)) {
            suites++
            const title = staticTitle(node.arguments[0]) ?? '(suite)'
            const fn = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a))
            if (fn) visit(fn.body, [...suitePath, title])
            return
          }
          if (isTestCall(node.expression)) {
            const inner = node.arguments.find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a))
            if (inner) {
              declarations++
              if (hasEach(node.expression)) parameterized++
              const title = staticTitle(node.arguments[0]) ?? '(dynamic)'
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
              const body = printer.printNode(ts.EmitHint.Unspecified, inner.body, sf)
              if (body.length > 20) { const h = sha(body); if (!bodies.has(h)) bodies.set(h, []); bodies.get(h).push({ file: rel, line, title, suite: suitePath.join(' > ') }) }
              const key = rel + '|' + [...suitePath, title].join(' > ')
              if (!titles.has(key)) titles.set(key, [])
              titles.get(key).push({ file: rel, line, suite: suitePath.join(' > '), title })
            }
          }
        }
        ts.forEachChild(node, (c) => visit(c, suitePath))
      }
      try { visit(sf, []) } catch (e) { moduleError = rel + ': walk failed: ' + e.message; break }
    }
    if (moduleError) { result[mod] = { status: 'ERROR', error: 'syntax/read error in ' + moduleError }; log('L3-ERROR ' + mod + ' ' + result[mod].error); hasError = true; continue }
    const dupBodies = [...bodies.entries()].filter(([, v]) => v.length > 1).map(([hash, v]) => ({ hash, count: v.length, tests: v }))
    const dupTitles = [...titles.entries()].filter(([, v]) => v.length > 1).map(([key, v]) => ({ key, count: v.length, locations: v }))
    result[mod] = { status: 'OK', files: files.length, declarations, parameterizedDeclarations: parameterized, suites, duplicateBodyGroups: dupBodies.length, duplicateBodyTests: dupBodies.reduce((a, g) => a + g.count, 0), duplicateTitleGroups: dupTitles.length, duplicateBodies: dupBodies, duplicateTitles: dupTitles }
    log(`L3 ${mod} files=${files.length} declarations=${declarations} parameterized=${parameterized} suites=${suites} dupBodyGroups=${dupBodies.length} dupBodyTests=${result[mod].duplicateBodyTests} dupTitleGroups=${dupTitles.length}`)
    for (const g of dupBodies.slice(0, LIMIT)) {
      log(`DUP-BODY ${mod} ${g.hash} count=${g.count}`)
      for (const t of g.tests) log(`  - ${t.file}:${t.line}  ${t.suite ? t.suite + ' > ' : ''}${t.title}`)
    }
    if (dupBodies.length > LIMIT) log(`  … omitted ${dupBodies.length - LIMIT} body groups`)
    for (const g of dupTitles.slice(0, LIMIT)) {
      const first = g.locations[0]
      log(`DUP-TITLE ${mod} ${first.file} count=${g.count}`)
      for (const l of g.locations) log(`  - line ${l.line}  ${l.suite ? l.suite + ' > ' : ''}${l.title}`)
    }
    if (dupTitles.length > LIMIT) log(`  … omitted ${dupTitles.length - LIMIT} title groups`)
  }
  return { result, hasError }
}


// ---------- L4: 文件行数 ----------
/**
 * 一条硬线 + 一个增量预算：新文件不得超硬线，已有文件不得跨过硬线，已超硬线的文件单次最多再加预算。
 *
 * 这两个数不是拍的：按 180 天 1664 个真实合并 PR 回放，500/+100 会拦下 11.5% 的 PR，同时挡住
 * 往超限文件里新增代码的 45%；300/+100 要拦 20.8%，而且会把 300–500 行的拆分成品也判失败。
 * 改这两个数就等于改门禁严格度，改前先重跑回放看摩擦。
 */
const MAX_LINES = 500
const GROW_BUDGET = 100
const LENGTH_EXTS = ['.ts', '.tsx', '.mjs', '.js', '.java', '.rs', '.py']
// 豁免按文件性质，不按文件名维护白名单：测试、生成物之外一律在范围内。
const LENGTH_TEST = /(^|\/)(tests?|__tests__|e2e)\/|\.(test|spec)\.(ts|tsx|mjs|js|java|rs|py)$|(^|\/)test_[^/]+\.py$/
const LENGTH_GENERATED = /\.d\.ts$|(^|\/)(dist|build|generated|gen|vendor|third_party)\//
const inLengthScope = (f) => LENGTH_EXTS.some((e) => f.endsWith(e)) && !LENGTH_TEST.test(f) && !LENGTH_GENERATED.test(f)

/** 行数口径与 wc -l 一致：换行符个数，末尾没有换行符也算一行。 */
function countLines(buf) {
  let n = 0
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++
  if (buf.length && buf[buf.length - 1] !== 10) n++
  return n
}

/** 一次 git cat-file --batch 取多个 <ref>:<path> 的行数；文件不存在记 null。 */
function countLinesAt(ref, paths) {
  const counts = new Map()
  if (!paths.length) return counts
  const input = paths.map((p) => ref + ':' + p).join('\n') + '\n'
  const res = spawnSync('git', ['cat-file', '--batch'], { cwd: REPO, input, maxBuffer: 256 * 1024 * 1024 })
  if (res.error) throw new Error('git cat-file 无法执行: ' + res.error.message)
  if (res.status !== 0) throw new Error('git cat-file 退出 ' + res.status + ': ' + String(res.stderr ?? '').slice(0, 200))
  const out = res.stdout
  let i = 0
  for (const p of paths) {
    const nl = out.indexOf(10, i)
    if (nl < 0) throw new Error('git cat-file 输出不完整: ' + p)
    const header = out.subarray(i, nl).toString()
    i = nl + 1
    const parts = header.split(' ')
    if (parts.length === 2 && parts[1] === 'missing') { counts.set(p, null); continue }
    const size = Number(parts[2])
    if (!Number.isInteger(size) || i + size > out.length) throw new Error('git cat-file 头部异常: ' + header)
    counts.set(p, countLines(out.subarray(i, i + size)))
    i += size + 1
  }
  return counts
}

/** 本次改动涉及的文件；重命名/复制按 R/C 读出来，移动不算新文件。 */
function changedFiles(baseRef) {
  const res = spawnSync('git', ['diff', '--name-status', '-z', '-M', baseRef + '...HEAD'], { cwd: REPO, maxBuffer: 256 * 1024 * 1024 })
  if (res.error) throw new Error('git diff 无法执行: ' + res.error.message)
  if (res.status !== 0) throw new Error('git diff 退出 ' + res.status + ': ' + String(res.stderr ?? '').slice(0, 200))
  const parts = res.stdout.toString().split('\0').filter(Boolean)
  const changes = []
  for (let i = 0; i < parts.length;) {
    const status = parts[i]
    if (status.startsWith('R') || status.startsWith('C')) { changes.push({ status: status[0], from: parts[i + 1], to: parts[i + 2] }); i += 3 }
    else { changes.push({ status: status[0], from: null, to: parts[i + 1] }); i += 2 }
  }
  return changes
}

/** 与 `git diff <base>...HEAD` 同一个共同祖先：改动的"之前"从这里读，不能用会继续前移的分支最新提交。 */
function mergeBaseOf(baseRef) {
  const res = spawnSync('git', ['merge-base', baseRef, 'HEAD'], { cwd: REPO })
  if (res.status !== 0) throw new Error('无法求 ' + baseRef + ' 与 HEAD 的共同祖先: ' + String(res.stderr ?? '').slice(0, 200))
  return res.stdout.toString().trim()
}

function lengthGate(baseRef) {
  const base = mergeBaseOf(baseRef)
  const report = { baseRef, mergeBase: base, maxLines: MAX_LINES, growBudget: GROW_BUDGET, files: [], violations: [] }
  const changes = changedFiles(baseRef).filter((c) => c.status !== 'D' && c.to && inLengthScope(c.to))
  const beforePaths = [...new Set(changes.map((c) => c.from ?? c.to))]
  const afterPaths = [...new Set(changes.map((c) => c.to))]
  const before = countLinesAt(base, beforePaths)
  const after = countLinesAt('HEAD', afterPaths)
  for (const c of changes) {
    const was = before.get(c.from ?? c.to)
    const now = after.get(c.to)
    if (now == null) continue
    report.files.push({ file: c.to, status: c.status, before: was, after: now })
    if (c.status === 'A' || was == null) {
      if (now > MAX_LINES) report.violations.push({ kind: 'NEW', file: c.to, before: 0, after: now, reason: '新文件超过 ' + MAX_LINES + ' 行' })
      continue
    }
    if (was <= MAX_LINES && now > MAX_LINES) report.violations.push({ kind: 'CROSS', file: c.to, before: was, after: now, reason: '跨过 ' + MAX_LINES + ' 行' })
    else if (was > MAX_LINES && now - was > GROW_BUDGET) report.violations.push({ kind: 'GROW', file: c.to, before: was, after: now, reason: '已超限，单次净增 ' + (now - was) + ' > ' + GROW_BUDGET })
  }
  if (report.violations.length) {
    log('L4 行数门禁 失败（硬线 ' + MAX_LINES + ' 行；已超限文件单次最多 +' + GROW_BUDGET + ' 行）')
    for (const v of report.violations) log('  ' + v.kind.padEnd(5) + '  ' + v.file + '  ' + v.before + ' -> ' + v.after + '  ' + v.reason)
    log('共 ' + report.violations.length + ' 个文件：把新增代码放到新文件，或先拆分超限文件。规则见 deploy/ci/README.md。')
    return { report, exit: 1 }
  }
  log('L4 行数门禁 通过：本次改动 ' + report.files.length + ' 个产品代码文件（硬线 ' + MAX_LINES + ' 行；已超限文件单次最多 +' + GROW_BUDGET + ' 行）')
  return { report, exit: 0 }
}

/** 清点模式：不带 --base-ref 时列出存量超限文件，只报告不阻断。 */
function lengthInventory() {
  const files = spawnSync('git', ['ls-files', '-z'], { cwd: REPO, maxBuffer: 64 * 1024 * 1024 })
  if (files.status !== 0) throw new Error('git ls-files 退出 ' + files.status)
  const scoped = files.stdout.toString().split('\0').filter(Boolean).filter(inLengthScope)
  const rows = []
  for (const f of scoped) {
    let buf
    try { buf = fs.readFileSync(path.join(REPO, f)) } catch (e) { if (e.code === 'ENOENT') continue; throw e }
    rows.push({ file: f, lines: countLines(buf) })
  }
  rows.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file))
  const over = rows.filter((r) => r.lines > MAX_LINES)
  const huge = over.filter((r) => r.lines > MAX_LINES * 2)
  log('L4 行数清点：产品代码文件 ' + rows.length + ' 个，超 ' + MAX_LINES + ' 行 ' + over.length + ' 个（其中超 ' + MAX_LINES * 2 + ' 行 ' + huge.length + ' 个）')
  for (const r of over.slice(0, LIMIT)) log('  ' + r.lines + '  ' + r.file)
  if (over.length > LIMIT) log('  … 其余 ' + (over.length - LIMIT) + ' 个见 tmp/quality/length.json')
  return { report: { maxLines: MAX_LINES, files: rows.length, overLimit: over.length, overDouble: huge.length, top: over }, exit: 0 }
}

// ---------- L5: shellcheck ----------
// 安装器是「主模板 + deploy/installer 下的分片」在构建时内联出来的，分片不是可执行脚本：
// 单独查会把「在别的分片/主模板里使用」的变量误报成未使用（39 条里 31 条是这种假阳性）。
// 所以这里只查两处：渲染后的完整安装脚本 + 其余独立脚本；分片与 poc/ 不在范围。
const SHELL_FRAGMENT_DIR = 'deploy/installer/';
const SHELL_EXCLUDED_DIRS = ['poc/'];

function shellFiles() {
  const res = run('git', ['ls-files', '*.sh', '*.bash'], REPO);
  if (res.status !== 0) return { error: 'git ls-files failed: ' + (res.stderr ?? '').slice(0, 300) };
  const files = res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((file) => !file.startsWith(SHELL_FRAGMENT_DIR))
    .filter((file) => !SHELL_EXCLUDED_DIRS.some((dir) => file.startsWith(dir)));
  return { files };
}

async function renderInstaller(outFile) {
  const { readIncludeSources, renderInstallScript } = await import(
    pathToFileURL(path.join(REPO, 'deploy', 'build-install-script.mjs')).href
  );
  const installerDir = path.join(REPO, 'deploy', 'installer');
  const template = fs.readFileSync(path.join(installerDir, 'install-quick.sh'), 'utf8');
  // 占位值只需要能通过渲染；shellcheck 只关心脚本结构，不关心镜像地址。
  const rendered = renderInstallScript(template, {
    origin: 'https://lint.invalid',
    buildId: 'lint',
    registry: 'registry.invalid',
    postgresImage: 'postgres:lint',
    meilisearchImage: 'meilisearch:lint',
    includes: readIncludeSources(installerDir),
  });
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, rendered);
  return outFile;
}

function parseShellcheck(stdout) {
  // -f gcc：file:line:col: severity: message [SCxxxx]
  const pattern = /^(.*?):(\d+):(\d+): (error|warning|note): (.*?) \[SC(\d+)\]$/;
  const issues = [];
  for (const line of stdout.split('\n')) {
    const m = pattern.exec(line.trim());
    if (!m) continue;
    issues.push({ file: m[1], line: Number(m[2]), column: Number(m[3]), severity: m[4], message: m[5], code: 'SC' + m[6] });
  }
  return issues;
}

async function shellGate() {
  const version = run('shellcheck', ['--version'], REPO, 30000);
  if (version.status !== 0) {
    log('L5-ERROR shellcheck 不可用：请先安装（CI runner 用系统包安装 shellcheck）');
    return { report: { status: 'ERROR', error: 'shellcheck missing' }, exit: 2, issues: [] };
  }
  const rendered = path.join(REPORT_DIR, 'rendered-install-quick.sh');
  let renderedFile;
  try {
    renderedFile = await renderInstaller(rendered);
  } catch (e) {
    log('L5-ERROR 渲染安装器失败：' + e.message);
    return { report: { status: 'ERROR', error: 'render failed: ' + e.message }, exit: 2, issues: [] };
  }
  const files = shellFiles();
  if (files.error) {
    log('L5-ERROR ' + files.error);
    return { report: { status: 'ERROR', error: files.error }, exit: 2, issues: [] };
  }
  const issues = [];
  const renderedRes = run('shellcheck', ['-f', 'gcc', '-S', 'warning', '-x', renderedFile], REPO, 120000);
  if (renderedRes.status !== 0 && renderedRes.status !== 1) {
    log('L5-ERROR shellcheck 渲染脚本运行失败（exit ' + renderedRes.status + '）');
    return { report: { status: 'ERROR', error: 'shellcheck rendered exit ' + renderedRes.status }, exit: 2, issues: [] };
  }
  issues.push(...parseShellcheck(renderedRes.stdout));
  if (files.files.length > 0) {
    const scriptsRes = run('shellcheck', ['-f', 'gcc', '-S', 'warning', ...files.files], REPO, 120000);
    if (scriptsRes.status !== 0 && scriptsRes.status !== 1) {
      log('L5-ERROR shellcheck 独立脚本运行失败（exit ' + scriptsRes.status + '）');
      return { report: { status: 'ERROR', error: 'shellcheck scripts exit ' + scriptsRes.status }, exit: 2, issues: [] };
    }
    issues.push(...parseShellcheck(scriptsRes.stdout));
  }
  // 日志与机器结果都用相对仓库根的路径，方便直接点开/比对。
  for (const issue of issues) issue.file = path.relative(REPO, path.resolve(REPO, issue.file))
  const report = {
    status: issues.length ? 'WARN' : 'OK',
    rendered: path.relative(REPO, renderedFile),
    scripts: files.files.length,
    warnings: issues.length,
    issues,
  };
  log('L5 shell ' + report.status + ' scripts=' + report.scripts + ' warnings=' + report.warnings + '（渲染脚本 + 独立脚本；分片与 poc/ 不在范围）');
  for (const issue of issues.slice(0, LIMIT)) {
    log('SHELL-WARNING ' + issue.file + ':' + issue.line + ':' + issue.column + ' ' + issue.code + ' ' + issue.message);
  }
  if (issues.length > LIMIT) log('  … omitted ' + (issues.length - LIMIT) + ' shell warnings');
  return { report, exit: issues.length ? 1 : 0, issues };

}

// ---------- main ----------
fs.mkdirSync(REPORT_DIR, { recursive: true })
if (MODE === 'length') {
  const baseRef = get('--base-ref', null)
  try {
    let r
    if (baseRef === null) {
      r = lengthInventory()
    } else {
      if (!baseRef.trim()) throw new Error('--base-ref 为空：判本次改动要给基准引用，清点存量不要带这个参数')
      const verify = spawnSync('git', ['rev-parse', '--verify', '--quiet', baseRef + '^{commit}'], { cwd: REPO })
      if (verify.status !== 0) throw new Error('基准引用不可用: ' + baseRef)
      r = lengthGate(baseRef)
    }
    fs.writeFileSync(path.join(REPORT_DIR, 'length.json'), JSON.stringify(r.report, null, 1))
    process.exit(r.exit)
  } catch (e) {
    log('L4-ERROR ' + e.message)
    process.exit(2)
  }
}
if (MODE === 'duplication') {
  const d = duplication()
  fs.writeFileSync(path.join(REPORT_DIR, 'duplication.json'), JSON.stringify(d.out, null, 1))
  process.exit(d.hasError ? 2 : 0)
}
if (MODE === 'tests') {
  const r = redundantTests()
  fs.writeFileSync(path.join(REPORT_DIR, 'redundant-tests.json'), JSON.stringify(r.result, null, 1))
  process.exit(r.hasError ? 2 : 0)
}
if (MODE === 'shell') {
  const r = await shellGate()
  fs.writeFileSync(path.join(REPORT_DIR, 'shell.json'), JSON.stringify(r.report, null, 1))
  process.exit(r.exit)
}
const death = deathGate()
fs.writeFileSync(path.join(REPORT_DIR, 'death.json'), JSON.stringify(death.report, null, 1))
process.exit(death.exit)
