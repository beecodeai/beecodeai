import { describe, expect, it } from 'vitest'
import { cn } from '@/lib/utils'

describe('cn', () => {
  it('merges class names', () => {
    expect(cn('foo', 'bar')).toBe('foo bar')
  })

  it('handles conditional classes', () => {
    expect(cn('foo', false && 'bar', 'baz')).toBe('foo baz')
  })

  it('deduplicates tailwind classes', () => {
    expect(cn('p-2', 'p-4')).toBe('p-4')
  })

  it('keeps the custom text-scroll utility next to text color classes', () => {
    expect(cn('block text-scroll text-sm text-foreground')).toBe(
      'block text-scroll text-sm text-foreground',
    )
    expect(cn('min-w-0 text-scroll', 'text-[#999]')).toBe('min-w-0 text-scroll text-[#999]')
    expect(cn('text-scroll text-sm font-medium', 'text-emerald-700')).toBe(
      'text-scroll text-sm font-medium text-emerald-700',
    )
  })
})
