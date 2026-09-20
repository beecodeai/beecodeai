import { describe, expect, it } from 'vitest'
import { parseMarkdownColor } from '@/lib/markdown-color'

describe('parseMarkdownColor', () => {
  it.each([
    '#1976d2',
    '#1976d2ff',
    'rgb(25,118,210)',
    'rgb(25, 118, 210)',
    'rgba(25,118,210,0.5)',
    'rgba(25,118,210,50%)',
    'hsl(212,92%,45%)',
    'hsla(212,92%,45%,0.5)',
  ])('accepts %s', (value) => {
    expect(parseMarkdownColor(value)).toBe(value)
  })

  it.each([
    '#12',
    '#12345',
    '#1234567',
    // 3/4 位 hex 与 #编号 无法区分，不再识别
    '#fff',
    '#ffff',
    '#000',
    '#abc',
    '#731',
    '#1050',
    'notacolor',
    'rgb(300,0,0)',
    'rgb(25,118)',
    'rgb(25,118,210,0.5)',
    'hsl(212,92,45)',
    'hsl(400,92%,45%)',
    '#1976d2 extra',
    '',
    'rgb(25,118,210',
  ])('rejects %s', (value) => {
    expect(parseMarkdownColor(value)).toBeNull()
  })
})
