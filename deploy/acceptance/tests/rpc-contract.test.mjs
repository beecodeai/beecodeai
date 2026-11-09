import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  contractMapFrom,
  deriveServerContract,
  loadContractFixture,
  parseHandlerInput,
} from '../../rpc-contract-lib.mjs'
import { findCoverageGaps, findEmptyScanRoots, runCheck, scanSources } from '../../check-rpc-contract.mjs'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const contract = contractMapFrom(deriveServerContract(repoRoot).methods)

function scan(file, text) {
  return scanSources({ sources: [{ file, text }], contract })
}

test('repository consumer scan is green and fixture is locked to the Server schema', () => {
  const result = runCheck({ repoRoot })
  assert.deepEqual(
    loadContractFixture(repoRoot).methods,
    deriveServerContract(repoRoot).methods,
  )
  assert.equal(result.violations.length, 0)
  assert.equal(result.unresolved.length, 0)
  assert.equal(result.ok, true)
  assert.ok(result.points.length > 0, 'expected analyzed consumer points')
  assert.ok(
    result.points.some((point) => point.file.startsWith('webapp/scripts/') && point.method === 'computer/list'),
    'expected the webapp/scripts consumer to be covered',
  )
})

test('scans the webapp/scripts consumer root (st9 real-device runner)', () => {
  const file = 'webapp/scripts/playwright-android/st9-real-device-ui.mjs'
  const broken = scan(file, "const computers = await rpc.call('computer/list', { computerId: 1 })")
  assert.equal(broken.violations.length, 1)
  assert.deepEqual(broken.violations[0].forbidden, ['computerId'])

  const fixed = scan(file, "const computers = await rpc.call('computer/list', {})")
  assert.equal(fixed.violations.length, 0)
})

// --- T3 (7a04f62a): webapp SDK param type must send { id } -------------------

test('T3 regression: webapp SDK param type computerId -> red, { id } -> green', () => {
  const broken = [
    'class ComputerModule {',
    '  async status(params: { computerId: number }): Promise<unknown> {',
    "    return this.http.post('computer/status', params)",
    '  }',
    '}',
  ].join('\n')
  const brokenState = scan('webapp/src/lib/sdk/modules/computer.ts', broken)
  assert.equal(brokenState.violations.length, 1)
  assert.deepEqual(brokenState.violations[0].forbidden, ['computerId'])
  assert.deepEqual(brokenState.violations[0].missing, ['id'])

  const fixed = broken.replace('{ computerId: number }', '{ id: number }')
  assert.equal(scan('webapp/src/lib/sdk/modules/computer.ts', fixed).violations.length, 0)
})

// --- T9 (27317538): deploy acceptance literal body and body assertion --------

test('T9 regression: deploy literal request body computerId -> red, { id } -> green', () => {
  const file = 'deploy/acceptance/verifier/product-client.mjs'
  const broken = scan(file, "return this.rpc('computer/status', { computerId })")
  assert.equal(broken.violations.length, 1)
  assert.deepEqual(broken.violations[0].forbidden, ['computerId'])

  const fixed = scan(file, "return this.rpc('computer/status', { id: computerId })")
  assert.equal(fixed.violations.length, 0)
})

test('T9 regression: deploy body assertion tuple computerId -> red, { id } -> green', () => {
  const file = 'deploy/acceptance/tests/product-client.test.mjs'
  const broken = scan(file, "[['computer/status', { computerId: 2 }]]")
  assert.equal(broken.violations.length, 1)
  assert.deepEqual(broken.violations[0].forbidden, ['computerId'])

  const fixed = scan(file, "[['computer/status', { id: 2 }]]")
  assert.equal(fixed.violations.length, 0)
})

// --- fake server handler request-body reads ---------------------------------

test('fake server handler: params.computerId -> red, params.id -> green', () => {
  const file = 'webapp/tests/e2e/fake-computer-server.mjs'
  const broken = [
    "if (req.url === '/api/computer/status') {",
    '  return send(res, 200, { ok: true, computerId: params.computerId })',
    '}',
  ].join('\n')
  const brokenState = scan(file, broken)
  assert.equal(brokenState.violations.length, 1)
  assert.deepEqual(brokenState.violations[0].forbidden, ['computerId'])

  const fixed = broken.replace('params.computerId', 'params.id')
  assert.equal(scan(file, fixed).violations.length, 0)
})

// --- Playwright url body -----------------------------------------------------

test('url body data object: name -> green, computerId -> red', () => {
  const file = 'webapp/tests/e2e/daemon-upgrade.spec.ts'
  const ok = scan(
    file,
    "await page.request.post('/api/computer/create', { headers: {}, data: { name: 'X' } })",
  )
  assert.equal(ok.violations.length, 0)
  const broken = scan(
    file,
    "await page.request.post('/api/computer/create', { headers: {}, data: { computerId: 1 } })",
  )
  assert.equal(broken.violations.length, 1)
  assert.deepEqual(broken.violations[0].forbidden, ['computerId'])
})

// --- must not false-positive on legitimate computerId ------------------------

test('does not flag legitimate computerId outside human-side computer/*', () => {
  const cases = [
    ['deploy/acceptance/environment/computer-identity.mjs', "this.rpc('daemon/computer/enroll', { computerId })"],
    ['webapp/src/lib/sdk/modules/agent.ts', "this.http.post('agent/create', { name, computerId, runtimeType })"],
    ['deploy/acceptance/verifier/product-client.mjs', "this.rpc('repo/create', { name, repoType, computerId, localPath })"],
    ['webapp/src/lib/sdk/modules/usage.ts', "this.http.post('usage/ccusageStatus', { computerId })"],
    ['webapp/src/lib/sdk/modules/computer.ts', "ComputerStatusSchema.extend({ computerId: z.literal(params.id) })"],
    ['webapp/tests/e2e/fake-computer-server.mjs', "send(res, 200, { ok: true, computerId: params.id })"],
    [
      'webapp/tests/e2e/fake-computer-server.mjs',
      [
        "if (req.url === '/api/agent/modelOptions') {",
        '  if (ownership && params.computerId === 2) return send(res, 503, {})',
        '}',
      ].join('\n'),
    ],
  ]
  for (const [file, text] of cases) {
    const state = scan(file, text)
    assert.equal(state.violations.length, 0, file + ' should not be flagged: ' + JSON.stringify(state.violations))
  }
})

// --- non-literal body policy: explicit fail, not silent skip -----------------

test('non-literal request body for a human-side computer/* method fails', () => {
  const state = scan('deploy/acceptance/verifier/product-client.mjs', "return this.rpc('computer/status', params)")
  assert.equal(state.unresolved.length, 1)
  assert.equal(state.unresolved[0].method, 'computer/status')
})

test('list-of-method-strings and raw SDK transport calls are not unresolved', () => {
  const list = scan(
    'webapp/tests/e2e/setup.spec.ts',
    "for (const path of ['server/health', 'computer/list', 'agent/list']) {}",
  )
  assert.equal(list.unresolved.length, 0)

  const transport = scan(
    'webapp/tests/unit/lib/sdk/http-transport-upload.test.ts',
    "client.request('computer/resource', new URLSearchParams())",
  )
  assert.equal(transport.unresolved.length, 0)
  assert.equal(transport.skipped.length, 1)
})

// --- single source: derivation follows the real Server schema ---------------

test('derivation follows an injected Server schema rename (fail is impossible to fake)', () => {
  const temp = mkdtempSync(join(tmpdir(), 'rpc-contract-'))
  try {
    mkdirSync(join(temp, 'server', 'src'), { recursive: true })
    for (const file of ['methods.ts', 'computer-routes.ts', 'gitea-routes.ts']) {
      copyFileSync(join(repoRoot, 'server', 'src', file), join(temp, 'server', 'src', file))
    }
    const transient = readFileSync(join(repoRoot, 'server', 'src', 'transient-routes.ts'), 'utf8')
    const injected = transient.replace(
      'parse(z.object({ id: IdSchema }), raw)',
      'parse(z.object({ computerId: IdSchema }), raw)',
    )
    assert.notEqual(injected, transient, 'injection must change the source')
    writeFileSync(join(temp, 'server', 'src', 'transient-routes.ts'), injected)

    const derived = deriveServerContract(temp)
    const status = derived.methods.find((entry) => entry.method === 'computer/status')
    assert.deepEqual(status.required, ['computerId'])
    assert.notDeepEqual(loadContractFixture(repoRoot).methods, derived.methods)
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

test('derivation fails loud on unparseable shapes', () => {
  assert.throws(
    () =>
      parseHandlerInput(
        'const computerFoo: RpcHandler = async (ctx, raw) => {\n  const p = parse(SomeNamedSchema, raw)\n}',
        'computerFoo',
      ),
    /inline z\.object/,
  )
  assert.throws(
    () =>
      parseHandlerInput(
        'const computerBar: RpcHandler = async (ctx, raw) => {\n  const p = parse(z.object({ ...baseSchema }), raw)\n}',
        'computerBar',
      ),
    /spread/,
  )
  assert.throws(() => parseHandlerInput('const other: RpcHandler = async () => {}', 'computerNope'), /not found/)
})

test('derivation parses a zero-input handler to empty key sets', () => {
  const zero = 'const computerBaz: RpcHandler = async (ctx, raw) => {\n  const p = parse(z.object({}), raw)\n}'
  assert.deepEqual(parseHandlerInput(zero, 'computerBaz'), {
    strict: false,
    required: [],
    optional: [],
  })
})

test('derivation parses inline strict schemas and optional keys', () => {
  const strict = [
    'const computerStatus: RpcHandler = async (ctx, raw) => {',
    '  const p = parse(z.object({ id: IdSchema }).strict(), raw)',
    '  return p',
    '}',
  ].join('\n')
  assert.deepEqual(parseHandlerInput(strict, 'computerStatus'), {
    strict: true,
    required: ['id'],
    optional: [],
  })

  const optional = [
    'const computerUpgradeDaemon: RpcHandler = async (ctx, raw) => {',
    '  const p = parse(z.object({ id: IdSchema, buildId: z.string().min(1).optional() }).strict(), raw)',
    '}',
    'const computerList: RpcHandler = async (ctx, raw) => {',
    '  const p = parse(z.object({ cursor: z.string().optional() }), raw)',
    '}',
  ].join('\n')
  assert.deepEqual(parseHandlerInput(optional, 'computerUpgradeDaemon'), {
    strict: true,
    required: ['id'],
    optional: ['buildId'],
  })
  assert.deepEqual(parseHandlerInput(optional, 'computerList'), {
    strict: false,
    required: [],
    optional: ['cursor'],
  })
})

test('contract map rejects duplicate or malformed entries', () => {
  const entry = { method: 'computer/status', strict: true, required: ['id'], optional: [] }
  assert.throws(() => contractMapFrom([entry, entry]), /duplicate/)
  assert.throws(() => contractMapFrom([{ method: 'computer/status' }]), /required\/optional/)
  assert.throws(() => contractMapFrom([]), /non-empty/)
})

// --- self-coverage assertion (D20 checker hardening, #43485) -----------------

test('self-coverage: repo scan reports no uncovered literals and every scan root contributes', () => {
  const result = runCheck({ repoRoot })
  assert.deepEqual(result.coverageGaps, [])
  assert.deepEqual(result.emptyScanRoots, [])
  assert.ok(
    result.scanRootPoints.every((entry) => entry.points > 0),
    JSON.stringify(result.scanRootPoints),
  )
})

test('self-coverage: a computer/* literal outside scan roots and excludes is reported', () => {
  const files = [
    { file: 'tools/undeclared-consumer.mjs', text: "await rpc.call('computer/status', { id: 1 })" },
    { file: 'webapp/src/lib/sdk/modules/computer.ts', text: "await rpc.call('computer/status', { id: 1 })" },
    { file: 'server/src/daemon-artifacts.ts', text: '// computer/status comment only' },
    { file: 'deploy/check-rpc-contract.mjs', text: "const sample = 'computer/status'" },
    { file: 'tools/device-side.mjs', text: "await rpc.call('daemon/computer/enroll', { computerId: 1 })" },
  ]
  const gaps = findCoverageGaps({ files, contract })
  assert.deepEqual(gaps, [{ file: 'tools/undeclared-consumer.mjs', methods: ['computer/status'] }])
})

// 生成产物不是消费端：webapp/android 下打包出来的 JS 会让门禁随「最近有没有构建过」变色（44775 实测）。
test('self-coverage: generated Android assets are not consumers, undeclared dirs still red', () => {
  const files = [
    {
      file: 'webapp/android/app/src/main/assets/public/assets/index-test123.js',
      text: "x('computer/status')",
    },
    {
      file: 'webapp/android/app/src/server/assets/runtime/web/assets/index-abc.js',
      text: "x('computer/status')",
    },
    { file: 'docs/tmp-check.js', text: "x('computer/status')" },
  ]
  assert.deepEqual(findCoverageGaps({ files, contract }), [
    { file: 'docs/tmp-check.js', methods: ['computer/status'] },
  ])
})

test('self-coverage: a declared scan root with no consumer point is reported', () => {
  const points = [{ file: 'webapp/src/lib/sdk/modules/computer.ts' }]
  assert.deepEqual(findEmptyScanRoots({ points, scanRoots: ['webapp/src', 'webapp/tests'] }), [
    'webapp/tests',
  ])
  assert.deepEqual(findEmptyScanRoots({ points, scanRoots: ['webapp/src'] }), [])
})

test('self-coverage: an undeclared consumer directory fails runCheck end to end', () => {
  const temp = mkdtempSync(join(tmpdir(), 'rpc-contract-coverage-'))
  try {
    mkdirSync(join(temp, 'server', 'src'), { recursive: true })
    for (const file of ['methods.ts', 'computer-routes.ts', 'transient-routes.ts', 'gitea-routes.ts']) {
      copyFileSync(join(repoRoot, 'server', 'src', file), join(temp, 'server', 'src', file))
    }
    mkdirSync(join(temp, 'server', 'tests', 'fixtures'), { recursive: true })
    copyFileSync(
      join(repoRoot, 'server', 'tests', 'fixtures', 'computer-rpc-inputs.contract.json'),
      join(temp, 'server', 'tests', 'fixtures', 'computer-rpc-inputs.contract.json'),
    )
    mkdirSync(join(temp, 'tools'), { recursive: true })
    writeFileSync(join(temp, 'tools', 'undeclared-consumer.mjs'), "await rpc.call('computer/status', { id: 1 })\n")

    const result = runCheck({ repoRoot: temp })
    assert.equal(result.ok, false)
    assert.deepEqual(result.coverageGaps, [
      { file: 'tools/undeclared-consumer.mjs', methods: ['computer/status'] },
    ])
    assert.ok(
      result.coverageGaps.every((gap) => !gap.file.startsWith('server/')),
      'server/ definition side must stay excluded',
    )
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
})

