import { describe, expect, it } from 'vitest'
import {
  buildIndexName,
  DEFAULT_INDEX_NAME,
  MAX_INDEX_NAME_LENGTH,
  resolveIndexName,
  staleBuildIndexPrefix,
} from '../../src/search/index-name.js'

describe('search index name resolution', () => {
  it('falls back to the historical default when nothing is configured', () => {
    expect(resolveIndexName(undefined)).toEqual({
      ok: true,
      indexName: DEFAULT_INDEX_NAME,
      source: 'default',
    })
    expect(resolveIndexName(null)).toEqual({
      ok: true,
      indexName: DEFAULT_INDEX_NAME,
      source: 'default',
    })
    expect(resolveIndexName('')).toEqual({
      ok: true,
      indexName: DEFAULT_INDEX_NAME,
      source: 'default',
    })
    expect(resolveIndexName('   ')).toEqual({
      ok: true,
      indexName: DEFAULT_INDEX_NAME,
      source: 'default',
    })
  })

  it('accepts a configured name and trims surrounding whitespace', () => {
    expect(resolveIndexName('tasks_staging')).toEqual({
      ok: true,
      indexName: 'tasks_staging',
      source: 'configured',
    })
    expect(resolveIndexName('  tasks-staging-2  ')).toEqual({
      ok: true,
      indexName: 'tasks-staging-2',
      source: 'configured',
    })
  })

  it('rejects illegal names instead of silently falling back to the default', () => {
    // 静默回落会把数据写进别人的索引，所以非法值必须显式失败。
    for (const invalid of [
      'tasks staging',
      'tasks/staging',
      'tasks.staging',
      '索引',
      'k'.repeat(MAX_INDEX_NAME_LENGTH + 1),
    ]) {
      expect(resolveIndexName(invalid)).toEqual({
        ok: false,
        reason: 'invalid',
        indexName: DEFAULT_INDEX_NAME,
      })
    }
    expect(resolveIndexName('k'.repeat(MAX_INDEX_NAME_LENGTH)).ok).toBe(true)
  })

  it('derives build index names and the stale prefix from one source', () => {
    expect(staleBuildIndexPrefix('tasks')).toBe('tasks_build_')
    expect(buildIndexName('tasks', 42)).toBe('tasks_build_42')
    expect(buildIndexName('tasks_staging', 7)).toBe('tasks_staging_build_7')
    expect(
      buildIndexName('tasks_staging', 7).startsWith(staleBuildIndexPrefix('tasks_staging')),
    ).toBe(true)
    expect(buildIndexName('tasks', 1).startsWith(staleBuildIndexPrefix('tasks_staging'))).toBe(
      false,
    )
  })
})
