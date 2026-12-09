import { describe, expect, it } from 'vitest'
import { renderEffectiveMemory } from '../../src/services/memory-entry-read.js'

describe('renderEffectiveMemory', () => {
  it('renders content and exposition tags for memories and reinforces', () => {
    const output = renderEffectiveMemory([
      {
        scope: 'user',
        memories: [
          {
            id: 1,
            status: 'verified',
            content: '不要过度设计',
            exposition: '最小有效是一个通用原则',
            reinforces: [{ id: 2, content: '先跑通再优化', exposition: '先验证再扩展' }],
          },
        ],
      },
    ])
    expect(output).toContain('<content>不要过度设计</content>')
    expect(output).toContain('<exposition>最小有效是一个通用原则</exposition>')
    expect(output).toContain('<exposition>先验证再扩展</exposition>')
    expect(output).not.toContain('<rationale>')
  })
})
