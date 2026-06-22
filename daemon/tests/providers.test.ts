/**
 * getProvidersConfig handler 测试
 *
 * 测试场景：
 * 1. ccc.json 存在且有效 — 返回 providers + currentProvider + settingsEnv
 * 2. ccc.json 不存在 — 返回空结果
 * 3. ccc.json 无效 JSON — 返回空结果
 */

import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HandlerCtx } from '../src/rpc'

// Mock HandlerCtx — handler 不依赖其字段，仅作占位
const mockCtx = {} as unknown as HandlerCtx

// 我们需要动态注入 ccc.json 路径来测试，所以用环境变量
const CCC_PATH_ENV = 'BEECODEAI_CCC_JSON_PATH'

describe('handleGetProvidersConfig', () => {
  let handler: typeof import('../src/handlers/providers.js').handleGetProvidersConfig

  beforeEach(async () => {
    // 动态 import，每次重新加载以读取最新环境变量
    vi.resetModules()
    // 设置测试用的 ccc.json 路径
    process.env[CCC_PATH_ENV] = path.join(os.tmpdir(), `test-ccc-${Date.now()}.json`)
    handler = (await import('../src/handlers/providers.js')).handleGetProvidersConfig
  })

  afterEach(async () => {
    // 清理临时文件
    const { unlink } = await import('node:fs/promises')
    try {
      await unlink(process.env[CCC_PATH_ENV]!)
    } catch {
      /* ignore */
    }
    delete process.env[CCC_PATH_ENV]
  })

  it('应返回 ccc.json 中的 providers、currentProvider、settingsEnv', async () => {
    const { writeFile } = await import('node:fs/promises')
    const testData = {
      providers: {
        glm5: {
          env: {
            ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
            ANTHROPIC_MODEL: 'glm-5',
          },
        },
        ds: {
          env: {
            ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
            ANTHROPIC_MODEL: 'deepseek-v4-pro',
          },
        },
      },
      current_provider: 'glm5',
      settings: {
        env: { DISABLE_TELEMETRY: '1' },
      },
    }
    await writeFile(process.env[CCC_PATH_ENV]!, JSON.stringify(testData))

    const result = await handler(mockCtx, {})

    expect(result).toEqual({
      providers: testData.providers,
      currentProvider: 'glm5',
      settingsEnv: { DISABLE_TELEMETRY: '1' },
    })
  })

  it('文件不存在时返回空结果', async () => {
    // 不创建文件
    const result = await handler(mockCtx, {})

    expect(result).toEqual({
      providers: {},
      currentProvider: null,
      settingsEnv: {},
    })
  })

  it('文件内容无效 JSON 时返回空结果', async () => {
    const { writeFile } = await import('node:fs/promises')
    await writeFile(process.env[CCC_PATH_ENV]!, 'not valid json {{{')

    const result = await handler(mockCtx, {})

    expect(result).toEqual({
      providers: {},
      currentProvider: null,
      settingsEnv: {},
    })
  })

  it('缺少 settings 字段时 settingsEnv 为空对象', async () => {
    const { writeFile } = await import('node:fs/promises')
    const testData = {
      providers: { test: { env: { KEY: 'val' } } },
      current_provider: 'test',
    }
    await writeFile(process.env[CCC_PATH_ENV]!, JSON.stringify(testData))

    const result = await handler(mockCtx, {})

    expect(result).toEqual({
      providers: testData.providers,
      currentProvider: 'test',
      settingsEnv: {},
    })
  })

  it('缺少 current_provider 时 currentProvider 为 null', async () => {
    const { writeFile } = await import('node:fs/promises')
    const testData = {
      providers: { test: { env: { KEY: 'val' } } },
    }
    await writeFile(process.env[CCC_PATH_ENV]!, JSON.stringify(testData))

    const result = await handler(mockCtx, {})

    expect(result).toEqual({
      providers: testData.providers,
      currentProvider: null,
      settingsEnv: {},
    })
  })
})
