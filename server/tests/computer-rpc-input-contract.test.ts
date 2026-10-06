import { describe, expect, it } from 'vitest'
import {
  contractMapFrom,
  deriveServerContract,
  loadContractFixture,
  parseHandlerInput,
} from '../../fixtures/computer-rpc-inputs.contract.mjs'
import { SERVER_METHODS } from '../src/methods.js'

/**
 * Server 侧 lock：人侧 computer/* 入参契约必须等于 handler 内真实 schema。
 *
 * 消费端是否同步由仓库级扫描器负责：node deploy/check-rpc-contract.mjs
 * （本测试只读 server/src 与 fixtures/，不读 webapp/deploy）。
 */

const humanComputerMethods = SERVER_METHODS.filter((method) => method.startsWith('computer/'))

describe('human-side computer/* RPC input contract', () => {
  it('locks the shared fixture to the real handler schemas', () => {
    const derived = deriveServerContract()
    const fixture = loadContractFixture()
    expect(fixture.schemaVersion).toBe(1)
    expect(fixture.methods).toEqual(derived.methods)
  })

  it('enumerates every human-side computer/* method (13) with a non-empty key set', () => {
    const derived = deriveServerContract()
    expect(humanComputerMethods).toHaveLength(13)
    expect(derived.methods.map((entry) => entry.method)).toEqual([...humanComputerMethods].sort())
    for (const entry of derived.methods) {
      expect(entry.required.length + entry.optional.length).toBeGreaterThan(0)
    }
  })

  it('pins the D20 anchor methods to { id }', () => {
    const byMethod = new Map(deriveServerContract().methods.map((entry) => [entry.method, entry]))
    expect(byMethod.get('computer/status')).toEqual({
      method: 'computer/status',
      strict: false,
      required: ['id'],
      optional: [],
    })
    expect(byMethod.get('computer/runtimeInfo')).toEqual({
      method: 'computer/runtimeInfo',
      strict: false,
      required: ['id'],
      optional: [],
    })
    expect(byMethod.get('computer/runtimeInstall')).toEqual({
      method: 'computer/runtimeInstall',
      strict: false,
      required: ['id', 'runtimeType'],
      optional: [],
    })
    expect(byMethod.get('computer/upgradeDaemon')).toEqual({
      method: 'computer/upgradeDaemon',
      strict: false,
      required: ['id'],
      optional: ['buildId'],
    })
  })

  it('rejects a contract map with duplicate or malformed entries', () => {
    const entry = { method: 'computer/status', strict: true, required: ['id'], optional: [] }
    expect(() => contractMapFrom([entry, entry])).toThrow(/duplicate/)
    expect(() => contractMapFrom([{ method: 'computer/status' }])).toThrow(/required\/optional/)
    expect(() => contractMapFrom([])).toThrow(/non-empty/)
  })
})

describe('computer/* schema derivation fails loud', () => {
  it('parses a realistic inline strict schema', () => {
    const source = [
      'const computerStatus: RpcHandler = async (ctx, raw) => {',
      '  const p = parse(z.object({ id: IdSchema }).strict(), raw)',
      '  return p',
      '}',
    ].join('\n')
    expect(parseHandlerInput(source, 'computerStatus')).toEqual({
      strict: true,
      required: ['id'],
      optional: [],
    })
  })

  it('parses optional keys and a non-strict schema', () => {
    const source = [
      'const computerUpgradeDaemon: RpcHandler = async (ctx, raw) => {',
      '  const p = parse(z.object({ id: IdSchema, buildId: z.string().min(1).optional() }).strict(), raw)',
      '}',
      'const computerList: RpcHandler = async (ctx, raw) => {',
      '  const p = parse(z.object({ includeDeleted: z.boolean().optional() }), raw)',
      '}',
    ].join('\n')
    expect(parseHandlerInput(source, 'computerUpgradeDaemon')).toEqual({
      strict: true,
      required: ['id'],
      optional: ['buildId'],
    })
    expect(parseHandlerInput(source, 'computerList')).toEqual({
      strict: false,
      required: [],
      optional: ['includeDeleted'],
    })
  })

  it('rejects a named schema instead of an inline z.object (unparseable shape)', () => {
    const source = [
      'const computerFoo: RpcHandler = async (ctx, raw) => {',
      '  const p = parse(SomeNamedSchema, raw)',
      '}',
    ].join('\n')
    expect(() => parseHandlerInput(source, 'computerFoo')).toThrow(/inline z\.object/)
  })

  it('rejects an empty or spread schema instead of silently returning no keys', () => {
    const empty = [
      'const computerBaz: RpcHandler = async (ctx, raw) => {',
      '  const p = parse(z.object({}), raw)',
      '}',
    ].join('\n')
    expect(() => parseHandlerInput(empty, 'computerBaz')).toThrow(/zero keys/)
    const spread = [
      'const computerBar: RpcHandler = async (ctx, raw) => {',
      '  const p = parse(z.object({ ...baseSchema }), raw)',
      '}',
    ].join('\n')
    expect(() => parseHandlerInput(spread, 'computerBar')).toThrow(/spread/)
  })

  it('rejects a missing handler', () => {
    expect(() =>
      parseHandlerInput('const other: RpcHandler = async () => {}', 'computerNope'),
    ).toThrow(/not found/)
  })
})
