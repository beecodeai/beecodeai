import { describe, expect, it } from 'vitest'
import { isMermaidRuntimeFault } from '../../src/markdown-mermaid-fault.js'

describe('Mermaid 故障归类只按错误类型', () => {
  it('内容错误（普通 Error/YAML/未知图）不算运行时故障', () => {
    const content = new Error('Parse error on line 3')
    expect(isMermaidRuntimeFault(content)).toBe(false)
    const yaml = new Error('unexpected end of the stream within a flow collection')
    yaml.name = 'YAMLException'
    expect(isMermaidRuntimeFault(yaml)).toBe(false)
    const unknown = new Error('No diagram type detected')
    unknown.name = 'UnknownDiagramError'
    expect(isMermaidRuntimeFault(unknown)).toBe(false)
    expect(isMermaidRuntimeFault('Parse error')).toBe(false)
    expect(isMermaidRuntimeFault(undefined)).toBe(false)
  })

  it('原生运行时错误算内部故障', () => {
    expect(isMermaidRuntimeFault(new ReferenceError('window is not defined'))).toBe(true)
    expect(isMermaidRuntimeFault(new TypeError('x is not a function'))).toBe(true)
    expect(isMermaidRuntimeFault(new RangeError('out of memory'))).toBe(true)
  })

  it('初始化成功后模拟运行异常：缺 window 的 box 时序图是内部故障，负数饼图仍是内容错误', async () => {
    const { mermaidParser } = await import('../../src/markdown-mermaid-runner.js')
    const mermaid = await mermaidParser()
    const pieNegative = 'pie\n "Apples": -20\n "Bananas": 30'
    await expect(mermaid.parse(pieNegative)).rejects.toSatisfy(
      (error: unknown) => !isMermaidRuntimeFault(error),
    )

    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'window')
    try {
      Reflect.deleteProperty(globalThis, 'window')
      const boxSequence = [
        'sequenceDiagram',
        '    box Purple',
        '    participant A',
        '    participant B',
        '    end',
        '    A->>B: hi',
      ].join('\n')
      await expect(mermaid.parse(boxSequence)).rejects.toSatisfy((error: unknown) =>
        isMermaidRuntimeFault(error),
      )
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'window', descriptor)
    }
  }, 60_000)
})
