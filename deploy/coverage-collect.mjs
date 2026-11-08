#!/usr/bin/env node
// 采集「每个测试文件运行时覆盖了哪些源码行」，用于计算测试价值份额。
//
// 用法：node deploy/coverage-collect.mjs collect --out tmp/coverage [--modules daemon,server,webapp] [--parallel 2] [--limit N]
// 前置：三个模块安装 @vitest/coverage-v8（与 vitest 同版本）。
// 产物：<out>/runs/<module>/<hash>.json 与 <out>/failures.json
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..')
const MODULES = ['daemon', 'server', 'webapp']
const COVERAGE_FLAGS = [
  '--coverage.enabled',
  '--coverage.provider=v8',
  '--coverage.reporter=json',
  '--coverage.all=false',
]

export function configFor(module, layer) {
  if (module === 'daemon') return layer === 'integration' ? 'vitest.integration.config.ts' : 'vitest.config.ts'
  return 'vitest.config.ts'
}

export function commandFor(module, file, layer, reportsDir) {
  const config = configFor(module, layer)
  const args = ['vitest', 'run', file, '--config', config, '--maxWorkers=1', '--coverage.reportsDirectory=' + reportsDir, ...COVERAGE_FLAGS]
  if (module === 'webapp') return { command: 'npx', args, env: {} }
  return { command: 'bunx', args: ['--bun', ...args], env: { BEECODEAI_ENV: 'dev' } }
}

export function coveredRanges(coverageJson, moduleDir) {
  const out = {}
  for (const [absFile, data] of Object.entries(coverageJson)) {
    const rel = path.relative(moduleDir, absFile)
    if (!rel.startsWith('src/')) continue
    const lines = new Set()
    for (const [id, meta] of Object.entries(data.statementMap || {})) {
      if (!(data.s && data.s[id] > 0)) continue
      for (let l = meta.start.line; l <= meta.end.line; l++) lines.add(l)
    }
    if (lines.size === 0) continue
    const sorted = [...lines].sort((a, b) => a - b)
    const ranges = []
    let start = sorted[0]
    let prev = sorted[0]
    for (const l of sorted.slice(1)) {
      if (l === prev + 1) { prev = l; continue }
      ranges.push([start, prev]); start = l; prev = l
    }
    ranges.push([start, prev])
    out[rel] = ranges
  }
  return out
}

function runOnce({ module, file, layer, reportsDir, timeoutMs }) {
  const cwd = path.join(REPO_ROOT, module)
  const spec = commandFor(module, file, layer, reportsDir)
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, { cwd, env: { ...process.env, ...spec.env }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      resolve({ ok: false, reason: 'timeout', output: output.slice(-2000) })
    }, timeoutMs)
    child.stdout.on('data', (d) => { output += d })
    child.stderr.on('data', (d) => { output += d })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ ok: code === 0, reason: 'exit ' + code, output: output.slice(-2000) })
    })
  })
}

async function collectOne(job, outDir, retries = 2) {
  const { module, file, layer } = job
  const hash = crypto.createHash('sha1').update(module + '/' + file).digest('hex').slice(0, 16)
  const runDir = path.join(outDir, 'raw', module, hash)
  for (let attempt = 0; attempt <= retries; attempt++) {
    fs.rmSync(runDir, { recursive: true, force: true })
    fs.mkdirSync(runDir, { recursive: true })
    const res = await runOnce({ module, file, layer, reportsDir: runDir, timeoutMs: 300000 })
    const coverageFile = path.join(runDir, 'coverage-final.json')
    if (res.ok && fs.existsSync(coverageFile)) {
      const raw = JSON.parse(fs.readFileSync(coverageFile, 'utf8'))
      const ranges = coveredRanges(raw, path.join(REPO_ROOT, module))
      const record = { module, file, layer, coveredFiles: Object.keys(ranges).length, coverage: ranges }
      fs.writeFileSync(path.join(outDir, 'runs', module, hash + '.json'), JSON.stringify(record))
      fs.rmSync(runDir, { recursive: true, force: true })
      return { ok: true, module, file }
    }
    if (attempt === retries) return { ok: false, module, file, reason: res.reason, output: res.output }
  }
}

export async function collect({ out, modules, parallel, limit, metrics }) {
  const outDir = path.resolve(REPO_ROOT, out)
  for (const d of ['runs/daemon', 'runs/server', 'runs/webapp', 'raw']) fs.mkdirSync(path.join(outDir, d), { recursive: true })
  // 用例清单来自 test-metrics 的一次运行（默认 tmp/metrics-baseline），必须与出榜用同一份。
  const metricsDir = path.resolve(REPO_ROOT, metrics || 'tmp/metrics-baseline')
  const filesFile = path.join(metricsDir, 'files.jsonl')
  if (!fs.existsSync(filesFile)) throw new Error('找不到用例清单：' + filesFile + '（先用 deploy/test-metrics.mjs run --out 生成）')
  const files = fs.readFileSync(filesFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const jobs = files.filter((f) => modules.includes(f.module) && f.status !== 'skipped').map((f) => ({ module: f.module, file: f.file, layer: f.layer }))
  const todo = limit ? jobs.slice(0, limit) : jobs
  const failures = []
  let done = 0
  const queue = [...todo]
  const workers = Array.from({ length: parallel }, async () => {
    while (queue.length) {
      const job = queue.shift()
      const res = await collectOne(job, outDir)
      done++
      if (!res.ok) failures.push(res)
      if (done % 20 === 0) console.log('[coverage] ' + done + '/' + todo.length + ' 失败 ' + failures.length)
    }
  })
  await Promise.all(workers)
  fs.writeFileSync(path.join(outDir, 'failures.json'), JSON.stringify(failures, null, 1))
  console.log('[coverage] 完成 ' + done + '，失败 ' + failures.length + '，产物 ' + outDir)
  return { done, failures }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const [cmd, ...rest] = process.argv.slice(2)
  const flags = {}
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i]
    if (!token.startsWith('--')) continue
    const key = token.slice(2)
    const value = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : ''
    flags[key] = value
  }
  if (cmd !== 'collect') {
    console.log('usage: node deploy/coverage-collect.mjs collect --out tmp/coverage [--metrics tmp/metrics-baseline] [--modules daemon,server,webapp] [--parallel 2] [--limit N]')
    process.exit(1)
  }
  collect({
    out: flags.out || 'tmp/coverage',
    metrics: flags.metrics || 'tmp/metrics-baseline',
    modules: (flags.modules || MODULES.join(',')).split(','),
    parallel: Number(flags.parallel || 2),
    limit: flags.limit ? Number(flags.limit) : 0,
  }).catch((e) => { console.error(e); process.exit(1) })
}
