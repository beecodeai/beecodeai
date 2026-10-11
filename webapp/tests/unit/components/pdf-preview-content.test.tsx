import { describe, expect, it, vi } from 'vitest'

const { globalWorkerOptions } = vi.hoisted(() => ({
  globalWorkerOptions: { workerSrc: '' as string, workerPort: null as null | object },
}))

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: globalWorkerOptions,
  getDocument: vi.fn(),
}))

// 导入即执行模块顶层的 worker 配置；用真实模块锁住修复后的接线。
import '@/components/attachment-preview/pdf-preview-content'

describe('pdf-preview-content worker 接线', () => {
  it('用 workerSrc 让 PDF.js 每文档自建 worker，而不是 workerPort 共享单例', () => {
    // 共享 workerPort 单例在 StrictMode 的 cleanup 后会被异步销毁，第二次 getDocument 会抛错。
    expect(globalWorkerOptions.workerPort).toBeNull()
    expect(globalWorkerOptions.workerSrc).toMatch(/pdf\.worker\.min.*\.mjs$/)
  })
})
