import { describe, expect, it } from 'vitest'
import {
  contentSecurityPolicyForMediaType,
  documentSandboxCsp,
  fileResponseSecurityHeaders,
} from '../../src/file-response-security.js'

describe('file response security headers', () => {
  it('adds nosniff to file responses', () => {
    expect(fileResponseSecurityHeaders['x-content-type-options']).toBe('nosniff')
  })

  it('sandboxes SVG and HTML documents with scripts but without same-origin', () => {
    for (const mediaType of [
      'image/svg+xml',
      'image/svg+xml; charset=utf-8',
      'text/html; charset=utf-8',
      'TEXT/HTML',
    ]) {
      expect(contentSecurityPolicyForMediaType(mediaType)).toBe(documentSandboxCsp)
    }
    expect(documentSandboxCsp).toContain('allow-scripts')
    expect(documentSandboxCsp).not.toContain('allow-same-origin')
    expect(documentSandboxCsp).not.toContain('allow-top-navigation')
    expect(documentSandboxCsp).not.toContain('allow-popups-to-escape-sandbox')
  })

  it('does not sandbox non-document or subresource types', () => {
    for (const mediaType of [
      'image/png',
      'image/gif',
      'text/plain; charset=utf-8',
      'application/json',
      'application/pdf',
      '',
    ]) {
      expect(contentSecurityPolicyForMediaType(mediaType)).toBeUndefined()
    }
  })
})
