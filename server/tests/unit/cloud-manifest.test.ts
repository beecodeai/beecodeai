import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyCheckupManifest,
  parseCheckupManifest,
  readCloudManifest,
  resolveArtifactsBaseUrl,
} from '../../src/cloud-manifest.js'
import type { ServerOrm } from '../../src/db/database.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'

const VALID = {
  manifest: {
    engines: [{ type: 'claude', order: 20, compat: { min: null, max: '2.1.300' } }],
    artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
  },
}

describe('parseCheckupManifest', () => {
  it('keeps valid engines and artifactsBaseUrl', () => {
    expect(parseCheckupManifest(VALID)).toEqual({
      engines: [{ type: 'claude', order: 20, compat: { min: null, max: '2.1.300' } }],
      artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
    })
  })

  it('returns null for null/missing/invalid manifests', () => {
    expect(parseCheckupManifest({ manifest: null })).toBeNull()
    expect(parseCheckupManifest({})).toBeNull()
    expect(parseCheckupManifest(null)).toBeNull()
    expect(parseCheckupManifest({ manifest: { artifactsBaseUrl: 'https://x.test' } })).toBeNull()
  })

  it('drops invalid engine entries and normalizes order/compat/base url', () => {
    expect(
      parseCheckupManifest({
        manifest: {
          engines: [
            { type: 'claude', order: '20', compat: { min: 'bad', max: '2.1.0' } },
            { type: '  ', order: 1 },
            { type: 'goose', order: 2.5, compat: null },
            null,
          ],
          artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai///',
        },
      }),
    ).toEqual({
      engines: [
        // server 不校验 semver（发布侧校验）；非法 compat 由 daemon 按「不受限」处理。
        { type: 'claude', order: null, compat: { min: 'bad', max: '2.1.0' } },
        { type: 'goose', order: null, compat: null },
      ],
      artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
    })
  })

  it('treats non-http base urls as unavailable', () => {
    expect(
      parseCheckupManifest({ manifest: { engines: [], artifactsBaseUrl: 'ftp://x.test' } }),
    ).toEqual({ engines: [], artifactsBaseUrl: null })
    expect(
      parseCheckupManifest({ manifest: { engines: [], artifactsBaseUrl: 'not-a-url' } }),
    ).toEqual({ engines: [], artifactsBaseUrl: null })
  })
})

describe('cloud manifest staging', () => {
  let target: OpenTestDatabase

  beforeEach(async () => {
    target = await openTestDatabase('cloud_manifest')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await target.cleanup()
  })

  it('stores one row and replaces it on every successful apply', async () => {
    expect(await readCloudManifest(target.database.orm)).toBeNull()

    expect(await applyCheckupManifest(target.database.orm, VALID, 1000)).toBe(true)
    expect(await readCloudManifest(target.database.orm)).toEqual({
      engines: [{ type: 'claude', order: 20, compat: { min: null, max: '2.1.300' } }],
      artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
    })

    expect(
      await applyCheckupManifest(
        target.database.orm,
        { manifest: { engines: [], artifactsBaseUrl: 'http://cdn.test' } },
        2000,
      ),
    ).toBe(true)
    const rows = await target.query<{ id: number; updatedAt: string; body: unknown }>(
      'SELECT "id", "updatedAt", "body" FROM "cloudManifest"',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]?.id).toBe(1)
    expect(rows[0]?.updatedAt).toBe('2000')
    expect(rows[0]?.body).toEqual({ engines: [], artifactsBaseUrl: 'http://cdn.test' })
  })

  it('keeps the previous row when null/invalid payloads arrive', async () => {
    await applyCheckupManifest(target.database.orm, VALID, 1000)
    expect(await applyCheckupManifest(target.database.orm, { manifest: null }, 2000)).toBe(false)
    expect(await applyCheckupManifest(target.database.orm, { manifest: 'bad' }, 3000)).toBe(false)
    expect(await readCloudManifest(target.database.orm)).toEqual({
      engines: [{ type: 'claude', order: 20, compat: { min: null, max: '2.1.300' } }],
      artifactsBaseUrl: 'https://dl2.ezboti.com/beecodeai',
    })
  })
})

describe('resolveArtifactsBaseUrl', () => {
  let target: OpenTestDatabase

  beforeEach(async () => {
    target = await openTestDatabase('cloud_manifest_base')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await target.cleanup()
  })

  it('returns null without staging data (no built-in default)', async () => {
    expect(await resolveArtifactsBaseUrl(target.database.orm)).toBeNull()
  })

  it('uses the staged base url and lets the local-test env override it', async () => {
    await applyCheckupManifest(target.database.orm, VALID)
    expect(await resolveArtifactsBaseUrl(target.database.orm)).toBe(
      'https://dl2.ezboti.com/beecodeai',
    )

    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_BASE_URL', 'http://127.0.0.1:8080/')
    expect(await resolveArtifactsBaseUrl(target.database.orm)).toBe('http://127.0.0.1:8080')
  })
})

describe('resolveArtifactsBaseUrl env override', () => {
  afterEach(() => vi.unstubAllEnvs())

  it('does not touch the database when the local-test override is set', async () => {
    vi.stubEnv('BEECODEAI_SERVER_ARTIFACTS_BASE_URL', 'http://127.0.0.1:8080///')
    const orm = {
      select() {
        throw new Error('should not read the database')
      },
    } as unknown as ServerOrm
    expect(await resolveArtifactsBaseUrl(orm)).toBe('http://127.0.0.1:8080')
  })
})
