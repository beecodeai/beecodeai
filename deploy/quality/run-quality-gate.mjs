#!/usr/bin/env node
/**
 * 夜间质量门禁：死代码阻断（knip）+ 克隆报告（jscpd）+ 结构重复测试候选（L3）。
 *
 * 模式（三选一，均与 workflow 的独立步骤对应）：
 *   --report-only-death         只跑 L1（默认）
 *   --report-only-duplication   只跑 L2
 *   --report-only-tests         只跑 L3
 *
 * 退出码：0 无新增/无 stale；1 有新增或 stale；2 扫描/配置/解析/结构错误。
 * 机器结果始终完整写入 --report-dir；只有面向人的日志按 --limit 截断。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'

const args = process.argv.slice(2)
const get = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d }
const has = (n) => args.includes(n)

const REPO = path.resolve(get('--repo', process.cwd()))
const BIN = path.join(REPO, 'webapp', 'node_modules', '.bin')
const LIMIT = Number(get('--limit', 10))
const MODE = has('--report-only-duplication') ? 'duplication'
  : has('--report-only-tests') ? 'tests'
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

// ---------- main ----------
fs.mkdirSync(REPORT_DIR, { recursive: true })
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
const death = deathGate()
fs.writeFileSync(path.join(REPORT_DIR, 'death.json'), JSON.stringify(death.report, null, 1))
process.exit(death.exit)
