import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const gate = join(dirname(fileURLToPath(import.meta.url)), 'quality/run-quality-gate.mjs')

/** 每行一句合法 TS，行数就是 samples(n) 的长度；门禁只数行，内容不影响判定。 */
const samples = (n) => Array.from({ length: n }, (_, i) => 'export const value' + i + ' = ' + i).join('\n') + '\n'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'line-gate-'))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'line-gate@example.invalid')
  git('config', 'user.name', 'line gate test')
  writeFileSync(join(root, '.gitignore'), 'tmp/\n')
  const write = (rel, lines) => {
    const target = join(root, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, samples(lines))
  }
  const append = (rel, lines) => appendFileSync(join(root, rel), samples(lines))
  const commit = (message) => {
    git('add', '-A')
    git('commit', '-q', '-m', message)
    return git('rev-parse', 'HEAD').trim()
  }
  const run = (args) => {
    const res = spawnSync(process.execPath, [gate, '--repo', root, '--report-dir', join(root, 'tmp/quality'), '--report-only-length', ...args], { encoding: 'utf8' })
    return { code: res.status, out: (res.stdout ?? '') + (res.stderr ?? '') }
  }
  return { root, git, write, append, commit, run, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

test('行数门禁：新文件、跨线、超限暴涨拦截，重命名与豁免放行，清点不阻断', (t) => {
  const fx = fixture()
  t.after(fx.cleanup)

  fx.write('src/base.ts', 10)
  fx.write('src/cross.ts', 480)
  fx.write('src/grow.ts', 600)
  const c1 = fx.commit('初始')

  fx.write('src/newbig.ts', 501)
  const c2 = fx.commit('新增 501 行文件')
  const newBig = fx.run(['--base-ref', c1])
  assert.equal(newBig.code, 1, newBig.out)
  assert.match(newBig.out, /NEW\s+src\/newbig\.ts\s+0 -> 501/)
  assert.match(newBig.out, /新文件超过 500 行/)

  fx.write('src/newexact.ts', 500)
  const c3 = fx.commit('新增 500 行文件')
  assert.equal(fx.run(['--base-ref', c2]).code, 0, '正好 500 行不越线')

  fx.append('src/cross.ts', 80)
  const c4 = fx.commit('480 -> 560')
  const cross = fx.run(['--base-ref', c3])
  assert.equal(cross.code, 1, cross.out)
  assert.match(cross.out, /CROSS\s+src\/cross\.ts\s+480 -> 560/)

  fx.append('src/grow.ts', 80)
  const c5 = fx.commit('600 -> 680')
  assert.equal(fx.run(['--base-ref', c4]).code, 0, '超限文件单次 +80 在预算内')

  fx.append('src/grow.ts', 180)
  const c6 = fx.commit('680 -> 860')
  const grow = fx.run(['--base-ref', c5])
  assert.equal(grow.code, 1, grow.out)
  assert.match(grow.out, /GROW\s+src\/grow\.ts\s+680 -> 860/)
  assert.match(grow.out, /单次净增 180 > 100/)

  fx.git('mv', 'src/grow.ts', 'src/moved.ts')
  fx.append('src/moved.ts', 20)
  const c7 = fx.commit('重命名 + 20 行')
  const moved = fx.run(['--base-ref', c6])
  assert.equal(moved.code, 0, '移动文件不算新文件：' + moved.out)
  assert.match(moved.out, /本次改动 1 个产品代码文件/)

  fx.write('tests/big.test.ts', 900)
  const c8 = fx.commit('超大测试文件')
  assert.equal(fx.run(['--base-ref', c7]).code, 0, '测试文件豁免')

  fx.write('src/types/big.d.ts', 900)
  const c9 = fx.commit('超大生成物')
  assert.equal(fx.run(['--base-ref', c8]).code, 0, '生成物豁免')

  fx.write('server/drizzle/9000_big.sql', 900)
  const c10 = fx.commit('超大 SQL')
  assert.equal(fx.run(['--base-ref', c9]).code, 0, '非代码扩展名不在范围')

  const shrink = fx.run(['--base-ref', c10])
  assert.equal(shrink.code, 0, '没有改动时通过：' + shrink.out)

  const inventory = fx.run([])
  assert.equal(inventory.code, 0, inventory.out)
  // 只有 src/ 下 5 个 .ts 在范围内：tests/、*.d.ts、*.sql 都不计入
  assert.match(inventory.out, /产品代码文件 5 个，超 500 行 3 个/, '清点口径：' + inventory.out)

  const empty = fx.run(['--base-ref', ''])
  assert.equal(empty.code, 2, empty.out)
  assert.match(empty.out, /L4-ERROR/)

  const missing = fx.run(['--base-ref', 'no-such-ref'])
  assert.equal(missing.code, 2, missing.out)
  assert.match(missing.out, /基准引用不可用/)
})

test('行数门禁：基准分支前移时仍按改动起点比较', (t) => {
  const fx = fixture()
  t.after(fx.cleanup)

  fx.write('src/big.ts', 600)
  const c1 = fx.commit('初始 600 行')
  fx.write('src/big.ts', 300)
  fx.commit('main 上拆分到 300 行')
  // 从拆分前的提交开分支并只加 50 行：主分支已前移到 300，但本次改动是 600 -> 650
  fx.git('checkout', '-q', '-b', 'feature', c1)
  fx.append('src/big.ts', 50)
  fx.commit('+50')
  const r = fx.run(['--base-ref', 'main'])
  assert.equal(r.code, 0, r.out)
  assert.match(r.out, /本次改动 1 个产品代码文件/, r.out)
  // 报告要写清比较起点：是共同祖先，不是已经前移的 main
  const report = JSON.parse(readFileSync(join(fx.root, 'tmp/quality/length.json'), 'utf8'))
  assert.equal(report.mergeBase, c1)
  assert.equal(report.files[0].before, 600)
})

test('行数门禁：缩短超限文件永远通过', (t) => {
  const fx = fixture()
  t.after(fx.cleanup)

  fx.write('src/big.ts', 800)
  const c1 = fx.commit('初始')
  writeFileSync(join(fx.root, 'src/big.ts'), samples(700))
  const c2 = fx.commit('缩短 100 行')
  assert.equal(fx.run(['--base-ref', c1]).code, 0)
  assert.equal(c2 === c1, false)
})
