import { beforeEach, describe, expect, it, vi } from 'vitest'

const requestBodies: Record<string, unknown>[] = []

vi.mock('@/lib/sdk/http-transport', () => ({
  postPublicJson: vi.fn(async (_url: string, params: Record<string, unknown>) => {
    requestBodies.push(params)
    return { manifest: null }
  }),
}))

vi.mock('uuid', () => ({
  v4: () => '11111111-1111-4111-8111-111111111111',
}))

import { refreshCloudConfig } from '@/services/cloud-config'

describe('cloud config client id', () => {
  beforeEach(() => {
    window.localStorage.clear()
    requestBodies.length = 0
  })

  it('uses uuid, strips dashes, and persists 32 hex chars', async () => {
    await refreshCloudConfig()
    expect(requestBodies[0]?.clientId).toBe('11111111111141118111111111111111')
    expect(window.localStorage.getItem('beecodeai.client-id')).toBe(
      '11111111111141118111111111111111',
    )
  })

  it('reuses the stored client id', async () => {
    window.localStorage.setItem('beecodeai.client-id', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')
    await refreshCloudConfig()
    await refreshCloudConfig()
    expect(requestBodies.map((body) => body.clientId)).toEqual([
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    ])
  })
})
