#!/usr/bin/env node
// 由「逐条损失档 + 每测试文件覆盖率 + 实测耗时」算测试价值与 BCR。
//
// 口径：
//   每条用例的价值 = B × 它的份额
//   份额 = Σ_它覆盖的每行 (L_i / 覆盖该行的用例数) ÷ 全部用例的同一项之和
//   覆盖是文件级：同一测试文件里的用例覆盖同一批行，k 按用例数计。
//   B 只分配给有标注且有覆盖的用例；未标注或没有覆盖数据的用例价值为 0，并单独列出。
//
// 用法：node deploy/test-value-report.mjs --out tmp/value-report [--budget 50000] [--gates-per-year 10000] [--machine-cost-per-hour 0.5]
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const LEVELS = ['L1', 'L2', 'L3', 'L4']

/**
 * 把测试名里的 URL、安装码、长 base64 换成短哈希。
 * 标签文件要进公开仓库：原值可能被密钥扫描判成凭据；短哈希保证不同名字仍能区分。
 */
export function sanitizeId(text) {
  return String(text)
    .replace(/https?:\/\/[^\s"']+/g, redact)
    .replace(/beecodeai_[A-Za-z0-9_-]{16,}/g, redact)
    .replace(/[A-Za-z0-9+/]{44,}={0,2}/g, redact)
}

function redact(token) {
  return '<redacted:' + createHash('sha1').update(token).digest('hex').slice(0, 8) + '>'
}

function parseFlags(argv) {
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const next = argv[i + 1]
    const value = next && !next.startsWith('--') ? argv[++i] : 'true'
    flags[key] = value
  }
  return flags
}

/** 仓库内路径显示相对路径，仓库外显示绝对路径（避免一串 ../）。 */
function displayPath(target) {
  const rel = path.relative(REPO_ROOT, target)
  return rel.startsWith('..') ? target : rel
}

/** 必需的输入文件；缺失直接失败，不让下游静默降级。 */
function requireFile(dir, name, hint) {
  const file = path.join(dir, name)
  if (!fs.existsSync(file)) throw new Error('缺少 ' + name + '：' + file + '（' + hint + '）')
  return file
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

/** 读出所有批次标注结果，按 id 建索引。 */
export function loadLabels(labelDir) {
  const labels = new Map()
  if (!fs.existsSync(labelDir)) return labels
  for (const name of fs.readdirSync(labelDir)) {
    if (!name.endsWith('-primary.json')) continue
    let items
    try {
      items = JSON.parse(fs.readFileSync(path.join(labelDir, name), 'utf8'))
    } catch {
      continue
    }
    if (!Array.isArray(items)) continue
    for (const item of items) {
      if (!item || !item.id || !LEVELS.includes(item.level)) continue
      labels.set(item.id, item)
    }
  }
  return labels
}

/** 读已提交的标签文件（JSONL，一行一条）。 */
export function loadLabelFile(file) {
  const labels = new Map()
  if (!fs.existsSync(file)) return labels
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    let item
    try {
      item = JSON.parse(line)
    } catch {
      continue
    }
    if (!item || !item.module || !item.file || !LEVELS.includes(item.level)) continue
    labels.set(item.module + '|' + item.file + '|' + item.fullName, item)
  }
  return labels
}

/** 读出每测试文件的覆盖率（模块 + 文件 → 覆盖行数）。 */
export function loadCoverage(runsDir) {
  const coverage = new Map()
  if (!fs.existsSync(runsDir)) return coverage
  for (const module of fs.readdirSync(runsDir)) {
    const dir = path.join(runsDir, module)
    if (!fs.statSync(dir).isDirectory()) continue
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const record = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))
      coverage.set(module + '|' + record.file, record.coverage || {})
    }
  }
  return coverage
}

/** 每行被多少个测试用例覆盖。 */
export function buildLineCounts(cases, coverage) {
  const counts = new Map() // srcPath -> Map(line -> 覆盖该行的用例数)
  const fileCounts = new Map() // srcPath -> Map(line -> 覆盖该行的测试文件数)
  for (const testCase of cases) {
    const key = testCase.module + '|' + testCase.file
    const cov = coverage.get(key)
    if (!cov) continue
    for (const [src, ranges] of Object.entries(cov)) {
      let lines = counts.get(src)
      if (!lines) { lines = new Map(); counts.set(src, lines) }
      for (const [start, end] of ranges) {
        for (let line = start; line <= end; line++) lines.set(line, (lines.get(line) || 0) + 1)
      }
    }
  }
  for (const [, cov] of coverage) {
    for (const [src, ranges] of Object.entries(cov)) {
      let lines = fileCounts.get(src)
      if (!lines) { lines = new Map(); fileCounts.set(src, lines) }
      for (const [start, end] of ranges) {
        for (let line = start; line <= end; line++) lines.set(line, (lines.get(line) || 0) + 1)
      }
    }
  }
  return { counts, fileCounts }
}

export function computeValues({ cases, labels, coverage, budget, costPerMs, gatesPerYear }) {
  const { counts, fileCounts } = buildLineCounts(cases, coverage)
  const P = new Map() // testKey -> Σ 1/k
  const U = new Map() // testKey -> 只被该文件覆盖的行数
  const casesByFile = new Map()
  for (const c of cases) {
    const key = c.module + '|' + c.file
    if (!casesByFile.has(key)) casesByFile.set(key, [])
    casesByFile.get(key).push(c)
  }
  for (const [key, cov] of coverage) {
    let p = 0
    let u = 0
    for (const [src, ranges] of Object.entries(cov)) {
      const lines = counts.get(src)
      if (!lines) continue
      const fileLines = fileCounts.get(src)
      for (const [start, end] of ranges) {
        for (let line = start; line <= end; line++) {
          const k = lines.get(line) || 0
          if (k > 0) p += 1 / k
          if (fileLines && (fileLines.get(line) || 0) === 1 && k > 0) u += 1 / k
        }
      }
    }
    P.set(key, p)
    U.set(key, u)
  }
  // R = Σ 文件 (Σ 该文件用例的 L) × P
  let R = 0
  let unlabeledInCovered = 0
  const rows = []
  for (const c of cases) {
    const key = c.module + '|' + c.file
    const label = labels.get(c.id)
    const level = label ? label.level : null
    if (!coverage.has(key)) continue
    if (!level) unlabeledInCovered++
    if (level) R += levelWeight(level) * (P.get(key) || 0)
    rows.push({ testCase: c, level, label, key })
  }
  const out = []
  for (const row of rows) {
    const p = P.get(row.key) || 0
    const u = U.get(row.key) || 0
    const lw = row.level ? levelWeight(row.level) : 0
    const share = R > 0 ? (lw * p) / R : 0
    const lower = R > 0 ? (lw * u) / R : 0
    const cost = row.testCase.costMs * costPerMs * gatesPerYear
    const value = budget * share
    out.push({
      module: row.testCase.module,
      file: row.testCase.file,
      name: row.testCase.displayName || row.testCase.fullName,
      level: row.level || 'unlabeled',
      durationMs: row.testCase.costMs,
      costPerYear: cost,
      valuePerYear: value,
      bcr: cost > 0 ? value / cost : null,
      lowerBoundPerYear: budget * lower,
      coveredFiles: Object.keys(coverage.get(row.key) || {}).length,
      source: row.label ? row.label.source || 'unknown' : 'unlabeled',
    })
  }
  return { rows: out, totalRiskWeight: R, unlabeledInCovered, budget, lineCounts: counts }
}

function levelWeight(level) {
  return { L1: 3, L2: 0.5, L3: 0.05, L4: 0.005 }[level] ?? 0
}

function main(argv) {
  const flags = parseFlags(argv)
  const outDir = path.resolve(REPO_ROOT, flags.out || 'tmp/value-report')
  const budget = Number(flags.budget || 50000)
  const gatesPerYear = Number(flags['gates-per-year'] || 10000)
  const machineCostPerHour = Number(flags['machine-cost-per-hour'] || 0.5)
  const costPerMs = machineCostPerHour / 3_600_000

  const metricsDir = path.resolve(REPO_ROOT, flags.metrics || 'tmp/metrics-baseline')
  // 缺输入一律硬失败：静默出空榜/少算成本会被当成「没有用例」或真实数字，比报错更难发现。
  const shownMetrics = displayPath(metricsDir)
  const metricsHint = '先跑 node deploy/test-metrics.mjs run --out ' + shownMetrics
  const testsFile = requireFile(metricsDir, 'tests.jsonl', metricsHint)
  const filesFile = requireFile(metricsDir, 'files.jsonl', metricsHint)
  const phasesFile = requireFile(metricsDir, 'phases.json', metricsHint)
  const metaFile = requireFile(metricsDir, 'meta.json', metricsHint)
  const metricsTests = readJsonl(testsFile)
  if (metricsTests.length === 0) throw new Error('用例清单为空：' + testsFile + '（' + metricsHint + '）')
  const files = readJsonl(filesFile)
  if (files.length === 0) throw new Error('文件清单为空：' + filesFile + '（' + metricsHint + '）')
  const phases = JSON.parse(fs.readFileSync(phasesFile, 'utf8'))
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'))
  const gaps = new Map()
  for (const f of files) {
    const key = f.module + '|' + f.file
    const cases = metricsTests.filter((t) => t.module === f.module && t.file === f.file)
    const sum = cases.reduce((a, t) => a + (t.durationMs || 0), 0)
    const gap = Math.max(0, (f.durationMs || 0) - sum)
    gaps.set(key, cases.length ? gap / cases.length : 0)
  }
  const cases = metricsTests.filter((t) => t.status !== 'skipped').map((t) => ({
    id: t.module + '|' + t.file + '|' + sanitizeId(t.fullName),
    module: t.module, file: t.file, fullName: sanitizeId(t.fullName), displayName: t.fullName,
    durationMs: t.durationMs || 0,
    costMs: (t.durationMs || 0) + (gaps.get(t.module + '|' + t.file) || 0),
  }))

  const labelFile = path.join(REPO_ROOT, 'deploy/test-values.jsonl')
  const labels = fs.existsSync(labelFile) ? loadLabelFile(labelFile) : loadLabels(path.join(REPO_ROOT, 'tmp/label/out'))
  const coverageDir = path.resolve(REPO_ROOT, flags.coverage || 'tmp/coverage')
  const runsDir = path.join(coverageDir, 'runs')
  const coverage = loadCoverage(runsDir)
  if (coverage.size === 0) {
    throw new Error('没有读到任何覆盖率数据：' + runsDir + '（先跑 node deploy/coverage-collect.mjs collect --out ' + displayPath(coverageDir) + '）')
  }
  const result = computeValues({ cases, labels, coverage, budget, costPerMs, gatesPerYear })

  fs.mkdirSync(outDir, { recursive: true })
  const header = ['module', 'file', 'name', 'level', 'source', 'durationMs', 'costPerYear', 'valuePerYear', 'bcr', 'lowerBoundPerYear', 'coveredFiles']
  const csv = [header.join(',')].concat(result.rows.map((r) => header.map((h) => csvCell(r[h])).join(','))).join('\n')
  fs.writeFileSync(path.join(outDir, 'values.csv'), csv + '\n')

  const labeled = result.rows.filter((r) => r.level !== 'unlabeled')
  const noCoverage = labeled.filter((r) => r.coveredFiles === 0)
  const withCost = labeled.filter((r) => r.bcr !== null && r.coveredFiles > 0 && r.costPerYear > 0)
  withCost.sort((a, b) => a.bcr - b.bcr)
  const material = withCost.filter((r) => r.costPerYear >= 1)
  const lowBcr = material.filter((r) => r.bcr < 1)
  const totalCost = withCost.reduce((a, r) => a + r.costPerYear, 0)
  const totalValue = withCost.reduce((a, r) => a + r.valuePerYear, 0)
  const topCost = [...withCost].sort((a, b) => b.costPerYear - a.costPerYear).slice(0, 100).reduce((a, r) => a + r.costPerYear, 0)
  const levelValue = (lv) => withCost.filter((r) => r.level === lv).reduce((a, r) => a + r.valuePerYear, 0)
  const pctOfValue = (x) => (totalValue > 0 ? ((x / totalValue) * 100).toFixed(1) : '0') + '%'
  const money = (x) => (x >= 1 ? x.toFixed(1) : x > 0 ? '<0.01' : '0')
  const uncoveredCost = noCoverage.reduce((a, r) => a + r.costPerYear, 0)
  const phaseCost = (p) => ((p.durationMs || 0) / 3_600_000) * machineCostPerHour * gatesPerYear
  const gatePhases = phases.filter((p) => p.name !== 'test')
  const gateCost = gatePhases.reduce((a, p) => a + phaseCost(p), 0)
  const testPhaseCost = phases.filter((p) => p.name === 'test').reduce((a, p) => a + phaseCost(p), 0)
  const wallK = totalCost > 0 ? testPhaseCost / totalCost : 0
  const wallMaterial = wallK > 0 ? withCost.filter((r) => r.costPerYear * wallK >= 1) : []
  const wallLowBcr = wallMaterial.filter((r) => r.bcr / wallK < 1).length
  const caseIds = new Set(cases.map((c) => c.id))
  const orphans = [...labels.keys()].filter((id) => !caseIds.has(id))
  const unlabeledCases = cases.filter((c) => !labels.has(c.id))
  const baseline = meta.sha ? meta.sha.slice(0, 8) : '未知'
  const baselineAt = meta.finishedAt ? new Date(meta.finishedAt).toISOString().slice(0, 10) : ''
  const lines = []
  lines.push('# 测试价值榜', '')
  lines.push('- **数据基线**：main `' + baseline + '`' + (baselineAt ? '（' + baselineAt + ' 采集）' : '') + '。耗时与覆盖率都来自这一次基线采样，换基线必须重采。')
  lines.push('- 用例 ' + result.rows.length + '，已标注 ' + labeled.length + '，有覆盖且已标注 ' + withCost.length + '（无覆盖行不进排序 ' + noCoverage.length + '）')
  lines.push('- 风险预算 B = ' + budget + ' 元/年；年门禁 ' + gatesPerYear + ' 次；机器单价 ' + machineCostPerHour + ' 元/小时')
  lines.push('- **归属耗时成本** ' + totalCost.toFixed(2) + ' 元/年（每条用例实测耗时 × 单价 × 年门禁次数，按用例均摊所在文件的固定开销），总价值 ' + totalValue.toFixed(0) + ' 元/年，整体 BCR ' + (totalCost > 0 ? (totalValue / totalCost).toFixed(2) : 'n/a') + '。**不含**没有覆盖行的 ' + noCoverage.length + ' 条用例（' + uncoveredCost.toFixed(2) + ' 元/年，它们有价值但没有可分摊的覆盖行）。BCR 一律基于归属耗时口径。')
  lines.push('- **测试阶段墙钟** ' + (testPhaseCost / (machineCostPerHour * gatesPerYear) * 3600).toFixed(0) + ' 秒，折 ' + testPhaseCost.toFixed(0) + ' 元/年——这是并行执行后的机器实际用时，与归属耗时相差 ' + (testPhaseCost > 0 ? (totalCost / testPhaseCost).toFixed(2) : 'n/a') + ' 倍（并行 + 每文件固定开销）。它只作参考，不进 BCR。')
  lines.push('- 成本前 100 条占 ' + (totalCost > 0 ? ((topCost / totalCost) * 100).toFixed(0) : '0') + '% 的归属耗时成本；价值占比 L1 ' + pctOfValue(levelValue('L1')) + '、L2 ' + pctOfValue(levelValue('L2')) + '、L3 ' + pctOfValue(levelValue('L3')) + '、L4 ' + pctOfValue(levelValue('L4')))
  lines.push('- 成本 ≥ 1 元/年且 BCR < 1 的用例：' + lowBcr.length + ' 条（占成本 ≥ 1 元/年用例的 ' + (material.length ? ((lowBcr.length / material.length) * 100).toFixed(1) : '0') + '%）')
  lines.push('- **口径敏感性**：若改用墙钟口径（成本 ×' + (testPhaseCost / totalCost).toFixed(2) + '、BCR ÷ 同系数，且「≥1 元/年」阈值同比例放大），候选会从 ' + lowBcr.length + ' 条降到 ' + wallLowBcr + ' 条（成本 ≥1 元的用例 ' + material.length + ' → ' + wallMaterial.length + ' 条）。排序不变，变的是绝对金额与入选条数。')
  lines.push('- **标签质量**：全量双标完全一致 74.7%、±1 98.3%（1,776 条）；独立 holdout 86.0%、±1 100%（100 条）。exact 未稳定达到 80%，**中间行可能差一档，头尾结论比中间行可靠**。')
  lines.push('', '## BCR 最低的 20 条（仅列成本 ≥ 1 元/年，优先优化/评估删除）', '')
  lines.push('| 测试 | 损失档 | 来源 | 年成本(元) | 价值(元/年) | BCR | 下界(元/年) |')
  lines.push('|---|---|---|---:|---:|---:|---:|')
  for (const r of material.slice(0, 20)) {
    lines.push('| ' + r.module + '/' + r.file + ' > ' + trunc(r.name, 50) + ' | ' + r.level + ' | ' + r.source + ' | ' + r.costPerYear.toFixed(1) + ' | ' + money(r.valuePerYear) + ' | ' + r.bcr.toFixed(2) + ' | ' + money(r.lowerBoundPerYear) + ' |')
  }
  lines.push('', '## 门禁项成本（不参与价值分摊，只列成本）', '')
  lines.push('| 阶段 | 退出码 | 墙钟(秒) | 年成本(元) |')
  lines.push('|---|---|---:|---:|')
  for (const p of gatePhases) {
    lines.push('| ' + p.module + ' ' + p.name + ' | ' + p.exitCode + ' | ' + ((p.durationMs || 0) / 1000).toFixed(1) + ' | ' + phaseCost(p).toFixed(1) + ' |')
  }
  lines.push('| **合计** | | ' + ((gatePhases.reduce((a, p) => a + (p.durationMs || 0), 0)) / 1000).toFixed(1) + ' | ' + gateCost.toFixed(1) + ' |')
  lines.push('', '- 门禁项合计 ' + gateCost.toFixed(0) + ' 元/年（format/lint/typecheck/db:check/编码校验/静态检查等，只耗时不产生保护价值），与测试的归属耗时成本分开计。')
  const gap = computeGap(result.lineCounts)
  lines.push('', '## 缺口：没有任何测试覆盖的源码', '')
  lines.push('- 源文件 ' + gap.files + '，文件总行 ' + gap.totalLines + '（含空行与注释），其中被测试覆盖 ' + gap.coveredLines + ' 行（' + (gap.totalLines ? (gap.coveredLines / gap.totalLines * 100).toFixed(1) : '0') + '%）')
  lines.push('- **完全没有覆盖**的文件 ' + gap.emptyFiles + ' 个，按总行排前 20：', '')
  lines.push('| 源文件 | 总行 |')
  lines.push('|---|---:|')
  for (const row of gap.empty.slice(0, 20)) {
    lines.push('| ' + row.path + ' | ' + row.total + ' |')
  }
  lines.push('', '- 另有 ' + gap.partialFiles + ' 个文件只被部分覆盖，不在此表（本表只列零覆盖文件）。')
  lines.push('', '## 孤儿标签（对不上本次基线的用例）', '')
  lines.push('- ' + orphans.length + ' 条。判定口径：标签 id 不在 `--metrics` 指定的那份用例清单里。基线之后用例改名、删除或分并，标签不会自动跟过去，要重跑基线再合并。', '')
  for (const id of orphans.slice(0, 10)) lines.push('- `' + id + '`')
  lines.push('', '## 未标注用例', '')
  lines.push('- ' + unlabeledCases.length + ' 条没有损失档，价值按 0 计：', '')
  for (const c of unlabeledCases.slice(0, 10)) lines.push('- ' + c.module + '/' + c.file + ' > ' + trunc(c.displayName || c.fullName, 60))
  fs.writeFileSync(path.join(outDir, 'report.md'), lines.join('\n') + '\n')
  console.log('用例 ' + result.rows.length + '，已标注 ' + labeled.length + '，有覆盖 ' + withCost.length + '，产物 ' + outDir)
  return result
}

function walk(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

/** 没有被任何测试覆盖的源码（按未覆盖行数排序）。 */
export function computeGap(lineCounts) {
  const rows = []
  for (const module of ['daemon', 'server', 'webapp']) {
    const root = path.join(REPO_ROOT, module, 'src')
    if (!fs.existsSync(root)) continue
    for (const abs of walk(root)) {
      if (!/\.(ts|tsx|rs)$/.test(abs)) continue
      const rel = 'src/' + path.relative(root, abs).split(path.sep).join('/')
      const total = fs.readFileSync(abs, 'utf8').split('\n').length
      const covered = lineCounts.get(rel)?.size || 0
      rows.push({ path: module + '/' + rel, total, covered })
    }
  }
  const totalLines = rows.reduce((a, r) => a + r.total, 0)
  const coveredLines = rows.reduce((a, r) => a + Math.min(r.covered, r.total), 0)
  const worst = rows.filter((r) => r.covered < r.total).sort((a, b) => (b.total - b.covered) - (a.total - a.covered))
  const empty = rows.filter((r) => r.covered === 0).sort((a, b) => b.total - a.total)
  const partialFiles = rows.filter((r) => r.covered > 0 && r.covered < r.total).length
  return { files: rows.length, totalLines, coveredLines, emptyFiles: empty.length, empty, partialFiles, worst }
}

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v)
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}
function trunc(s, n) { return s.length > n ? s.slice(0, n) + '…' : s }

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) main(process.argv.slice(2))
