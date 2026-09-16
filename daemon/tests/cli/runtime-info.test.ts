/**
 * `beecodeai runtime info` CLI 回归。
 *
 * 通过 runWithJsonResponse 拦截 daemon 传输，跑真实 CLI 命令与渲染层。
 * 覆盖交付目标要求的四类输入：全部已安装 / 部分未安装 / 版本输出异常 / 探测失败，
 * 以及空清单、畸形信封与 --json 透传。
 */

import { describe, expect, it } from 'vitest'
import { RUNTIME_INFO_COLUMNS } from '../../src/cli/commands/runtime.js'
import { runWithJsonResponse } from './run-cli-test-helpers'

type RuntimeInfoItem = {
  type: string
  name: string
  supportsBuiltinModels: boolean
  included: boolean
  deliveryLevel: 'required' | 'bestEffort'
  execution: 'embedded' | 'externalProduct'
  registered: boolean
  availability: 'available' | 'unavailable'
  installable: boolean
  installing: boolean
  error?: string
  unavailableReason?: string
  version?: string
}

function runtimeInfo(overrides: Partial<RuntimeInfoItem>): RuntimeInfoItem {
  return {
    type: 'claude',
    name: 'Claude Code',
    supportsBuiltinModels: false,
    included: true,
    deliveryLevel: 'required',
    execution: 'externalProduct',
    registered: true,
    availability: 'available',
    installable: true,
    installing: false,
    ...overrides,
  }
}

describe('runtime info 列定义', () => {
  it('对照 daemon RuntimeInfoSchema 的真实字段', () => {
    const keys = RUNTIME_INFO_COLUMNS.map((column) => column.key)
    expect(keys).toEqual(['type', 'name', 'availability', 'version', 'unavailableReason'])
    // registered 只表示 adapter 注册成功，不表示能用，不再作为独立展示列。
    expect(keys).not.toContain('registered')
  })
})

describe('runtime info CLI', () => {
  it('全部已安装：可用 + 版本', async () => {
    const { result } = await runWithJsonResponse(['runtime', 'info'], {
      items: [runtimeInfo({ version: '2.1.222 (Claude Code)' })],
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('STATUS')
    expect(result.stdout).toContain('可用')
    expect(result.stdout).toContain('2.1.222 (Claude Code)')
    expect(result.stderr).toBe('')
  })

  it('部分未安装：不可用 + 版本未知 + 原因', async () => {
    const { result } = await runWithJsonResponse(['runtime', 'info'], {
      items: [
        runtimeInfo({ version: '2.1.222 (Claude Code)' }),
        runtimeInfo({
          type: 'mimocode',
          name: 'MiMo Code',
          availability: 'unavailable',
          unavailableReason: 'mimo is not installed or could not be started',
        }),
      ],
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('不可用')
    expect(result.stdout).toContain('未知')
    expect(result.stdout).toContain('mimo is not installed or could not be started')
    expect(result.stderr).toBe('')
  })

  it('版本输出异常：不崩', async () => {
    const { result } = await runWithJsonResponse(['runtime', 'info'], {
      items: [
        runtimeInfo({ version: 'line1\nline2' }),
        runtimeInfo({ type: 'qwencode', name: 'Qwen Code', version: '' }),
      ],
    })

    expect(result.exitCode).toBe(0)
    // 空版本降级为「未知」而不是空白。
    expect(result.stdout).toContain('未知')
    expect(result.stderr).toBe('')
  })

  it('探测失败：不可用 + 原因原文', async () => {
    const { result } = await runWithJsonResponse(['runtime', 'info'], {
      items: [
        runtimeInfo({
          availability: 'unavailable',
          unavailableReason: 'Runtime adapter failed to register',
        }),
      ],
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('不可用')
    expect(result.stdout).toContain('Runtime adapter failed to register')
    expect(result.stderr).toBe('')
  })

  it('空清单：退出码 0 且输出 (无数据)', async () => {
    const { result } = await runWithJsonResponse(['runtime', 'info'], { items: [] })

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('(无数据)')
    expect(result.stderr).toBe('')
  })

  it('畸形信封 fail-loud，不掩盖上游缺陷', async () => {
    const { result } = await runWithJsonResponse(['runtime', 'info'], {})

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('期望数据行数组')
    expect(result.stderr).not.toContain('is not a function')
  })

  it('--json 原样透传列表信封', async () => {
    const envelope = { items: [runtimeInfo({ version: '1.0.0' })] }
    const { result } = await runWithJsonResponse(['--json', 'runtime', 'info'], envelope)

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(envelope)
    expect(result.stderr).toBe('')
  })
})
