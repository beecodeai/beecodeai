import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { SERVER_METHODS } from '../src/methods.js'

/**
 * Server 侧 lock：人侧 computer/* 入参契约必须等于 handler 内真实 schema。
 *
 * 派生器与消费端 scanner 属 deploy 工具（deploy/rpc-contract-lib.mjs）；硬边界下 server 不 import，
 * 以子进程调 `node deploy/check-rpc-contract.mjs --json` 读取派生结果并做断言。
 * 消费端是否同步由仓库级扫描器负责；解析器的 fail-loud 单测随解析器留在 deploy。
 */
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const contractCli = join(repoRoot, 'deploy', 'check-rpc-contract.mjs')

interface DerivedMethod {
  method: string
  strict: boolean
  required: string[]
  optional: string[]
}

interface ContractCheckResult {
  fixtureMatchesDerived: boolean
  contract: { schemaVersion: number; methods: DerivedMethod[] }
}

let cached: ContractCheckResult | undefined

function runContractCheck(): ContractCheckResult {
  if (cached) return cached
  const result = spawnSync(process.execPath, [contractCli, '--json', '--repo-root', repoRoot], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if (result.error) throw result.error
  if (!result.stdout) throw new Error(`contract check produced no output: ${result.stderr}`)
  cached = JSON.parse(result.stdout) as ContractCheckResult
  return cached
}

const humanComputerMethods = SERVER_METHODS.filter((method) => method.startsWith('computer/'))

describe('human-side computer/* RPC input contract', () => {
  it('locks the shared fixture to the real handler schemas', () => {
    expect(runContractCheck().fixtureMatchesDerived).toBe(true)
  })

  it('enumerates every human-side computer/* method (19) with a non-empty key set', () => {
    const { contract } = runContractCheck()
    expect(humanComputerMethods).toHaveLength(19)
    expect(contract.methods.map((entry) => entry.method)).toEqual([...humanComputerMethods].sort())
    for (const entry of contract.methods) {
      // computer/list 无入参，契约显式为空的 required/optional；其余方法都必须声明入参。
      if (entry.method === 'computer/list') {
        expect(entry.required).toEqual([])
        expect(entry.optional).toEqual([])
      } else {
        expect(entry.required.length + entry.optional.length).toBeGreaterThan(0)
      }
    }
  })

  it('pins the D20 anchor methods to { id }', () => {
    const byMethod = new Map(
      runContractCheck().contract.methods.map((entry) => [entry.method, entry]),
    )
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
      // view：Agent 配置页传 status（只看装了没），不传走 manage（电脑详情页）
      optional: ['view'],
    })
    expect(byMethod.get('computer/runtimeInstall')).toEqual({
      method: 'computer/runtimeInstall',
      strict: false,
      required: ['id', 'runtimeType'],
      optional: [],
    })
    expect(byMethod.get('computer/dependencyInstall')).toEqual({
      method: 'computer/dependencyInstall',
      strict: false,
      required: ['id', 'dependencyId'],
      optional: [],
    })
    expect(byMethod.get('computer/upgradeDaemon')).toEqual({
      method: 'computer/upgradeDaemon',
      strict: false,
      required: ['id'],
      optional: ['buildId'],
    })
  })
})
