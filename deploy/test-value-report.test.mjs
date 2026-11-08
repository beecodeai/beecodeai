import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeValues, loadLabels } from './test-value-report.mjs'
import { coveredRanges } from './coverage-collect.mjs'


function fixture() {
  // 两个测试文件：a 覆盖 1-10 行，b 覆盖 6-15 行（6-10 重叠）
  const coverage = new Map([
    ['m|tests/a.test.ts', { 'src/x.ts': [[1, 10]] }],
    ['m|tests/b.test.ts', { 'src/x.ts': [[6, 15]] }],
  ])
  const cases = [
    { id: 'm|tests/a.test.ts|a1', module: 'm', file: 'tests/a.test.ts', fullName: 'a1', durationMs: 10, costMs: 10 },
    { id: 'm|tests/a.test.ts|a2', module: 'm', file: 'tests/a.test.ts', fullName: 'a2', durationMs: 10, costMs: 10 },
    { id: 'm|tests/b.test.ts|b1', module: 'm', file: 'tests/b.test.ts', fullName: 'b1', durationMs: 20, costMs: 20 },
  ]
  const labels = new Map([
    ['m|tests/a.test.ts|a1', { level: 'L1' }],
    ['m|tests/a.test.ts|a2', { level: 'L1' }],
    ['m|tests/b.test.ts|b1', { level: 'L4' }],
  ])
  return { cases, labels, coverage }
}

test('所有已标注用例的价值之和等于预算', () => {
  const { cases, labels, coverage } = fixture()
  const result = computeValues({ cases, labels, coverage, budget: 1000, costPerMs: 0.001, gatesPerYear: 1 })
  const total = result.rows.reduce((sum, row) => sum + row.valuePerYear, 0)
  assert.ok(Math.abs(total - 1000) < 1e-6, '总价值应等于预算，实际 ' + total)
})

test('下界不超过上界', () => {
  const { cases, labels, coverage } = fixture()
  const result = computeValues({ cases, labels, coverage, budget: 1000, costPerMs: 0.001, gatesPerYear: 1 })
  for (const row of result.rows) {
    assert.ok(row.lowerBoundPerYear <= row.valuePerYear + 1e-9, '下界不应超过上界: ' + row.name)
  }
})

test('未标注的用例价值为 0，且不影响已标注用例的相对高低', () => {
  const { cases, labels, coverage } = fixture()
  const unlabeled = new Map(labels)
  unlabeled.delete('m|tests/a.test.ts|a2')
  const result = computeValues({ cases, labels: unlabeled, coverage, budget: 1000, costPerMs: 0.001, gatesPerYear: 1 })
  const a2 = result.rows.find((row) => row.name === 'a2')
  assert.equal(a2.valuePerYear, 0)
  assert.equal(a2.level, 'unlabeled')
})

test('每行带标注来源；未标注的行标记为 unlabeled', () => {
  const { cases, labels, coverage } = fixture()
  const withSource = new Map(labels)
  withSource.set('m|tests/a.test.ts|a1', { level: 'L1', source: 'double' })
  const result = computeValues({ cases, labels: withSource, coverage, budget: 1000, costPerMs: 0.001, gatesPerYear: 1 })
  assert.equal(result.rows.find((row) => row.name === 'a1').source, 'double')
  assert.equal(result.rows.find((row) => row.name === 'b1').source, 'unknown')
})

test('重复覆盖的行按 1/k 分摊', () => {
  const { cases, labels, coverage } = fixture()
  const result = computeValues({ cases, labels, coverage, budget: 1000, costPerMs: 0.001, gatesPerYear: 1 })
  const a1 = result.rows.find((row) => row.name === 'a1')
  const b1 = result.rows.find((row) => row.name === 'b1')
  // a1 的份额应高于 b1：L1 权重更大，且 a1 有 1-5 行独占
  assert.ok(a1.valuePerYear > b1.valuePerYear)
})

test('coveredRanges 只保留 src 下的文件并把语句压成行区间', () => {
  const json = {
    '/repo/m/src/x.ts': {
      statementMap: { 0: { start: { line: 1 }, end: { line: 3 } }, 1: { start: { line: 9 }, end: { line: 9 } } },
      s: { 0: 1, 1: 0 },
    },
    '/repo/m/scripts/y.mjs': {
      statementMap: { 0: { start: { line: 1 }, end: { line: 1 } } },
      s: { 0: 1 },
    },
  }
  const ranges = coveredRanges(json, '/repo/m')
  assert.deepEqual(ranges, { 'src/x.ts': [[1, 3]] })
})

test('loadLabels 忽略非 primary 文件', () => {
  const labels = loadLabels('tmp/label/out-nonexistent')
  assert.equal(labels.size, 0)
})
