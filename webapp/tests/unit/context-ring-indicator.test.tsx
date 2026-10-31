import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { ContextRingIndicator } from '@/components/chat/context-ring-indicator'

function markup(used: number, total = 100) {
  return renderToStaticMarkup(<ContextRingIndicator contextUsage={{ used, total }} />)
}

describe('ContextRingIndicator thresholds', () => {
  it('stays primary below 60%', () => {
    const html = markup(59)
    expect(html).toContain('text-primary')
    expect(html).not.toContain('text-yellow-500')
    expect(html).not.toContain('text-destructive')
  })

  it('turns yellow at 60% and keeps yellow at 79%', () => {
    for (const used of [60, 79]) {
      const html = markup(used)
      expect(html).toContain('text-yellow-500')
      expect(html).not.toContain('text-destructive')
    }
  })

  it('turns destructive at 80%', () => {
    const html = markup(80)
    expect(html).toContain('text-destructive')
    expect(html).not.toContain('text-yellow-500')
  })
})
