import { describe, expect, it } from 'vitest'
import { mermaidFailureKind } from '../../src/markdown-mermaid-error.js'

describe('Mermaid 失败归类', () => {
  it('语法、数值、引用不存在、图头 YAML 都是内容错误', () => {
    for (const message of [
      'Parse error on line 3: ...',
      'Lexical error on line 1. Unrecognized text.',
      'No diagram type detected matching given configuration for text: x',
      '"Apples" has invalid value: -20. Negative values are not allowed in pie charts.',
      "The service [db]'s parent does not exist. Please make sure the parent is created before the service.",
      'unexpected end of the stream within a flow collection (2:1)',
    ]) {
      expect(mermaidFailureKind(new Error(message)), message).toBe('content')
    }
  })

  it('DOM/模块/内存这类运行时问题才是内部故障', () => {
    expect(mermaidFailureKind(new ReferenceError('window is not defined'))).toBe('internal')
    expect(mermaidFailureKind(new TypeError('DOMPurify.addHook is not a function'))).toBe(
      'internal',
    )
    expect(mermaidFailureKind(new Error('Decompression failed'))).toBe('internal')
    expect(mermaidFailureKind(new Error("Cannot find module './x'"))).toBe('internal')
    expect(mermaidFailureKind(new Error('JavaScript heap out of memory'))).toBe('internal')
  })
})
