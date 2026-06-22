/**
 * Vitest 配置 — Daemon 集成测试
 *
 * 与默认 vitest.config.ts 隔离：
 *   - environment: 'node'（不需要 DOM，chat-store 状态机 + SDK 都在 node 跑得动）
 *   - 不加载 jsdom setup（避免无用的 @testing-library/jest-dom 副作用）
 *   - 串行（pool: 'forks', singleFork: true）+ 单文件 — chat-refs 是模块级单例，
 *     并发跑会互相污染 store
 *   - 长 timeout — 真实 LLM 调用单轮 30~90 秒，给 120 秒缓冲
 *
 * 启动方式：npm run test:integration
 * 需要 daemon 在 127.0.0.1:9687（或通过 BEECODEAI_DAEMON 环境变量覆盖）
 */

import path from 'path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    environment: 'node',
    globals: true,
    include: ['tests/integration/**/*.test.ts'],
    exclude: ['node_modules/**', 'tmp/**', '.claude/**'],
    setupFiles: ['./tests/integration/setup.ts'],
    pool: 'forks',
    forks: { singleFork: true },
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
})
