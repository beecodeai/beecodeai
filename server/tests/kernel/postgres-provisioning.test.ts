import { describe, expect, it } from 'vitest'
import { assertManagedDatabaseName, managedDatabaseName } from '../../scripts/db/provisioning.js'

describe('PostgreSQL provisioning names', () => {
  it.each([
    ['task', '541', 'beecodeai_dev_t541'],
    ['run', 'a1b2c3', 'beecodeai_test_ra1b2c3'],
    ['worker', '541_3', 'beecodeai_test_w541_3'],
  ] as const)('generates an isolated %s database', (scope, id, expected) => {
    expect(managedDatabaseName(scope, id)).toBe(expected)
  })

  it.each(['beecodeai_dev_t541;DROP DATABASE postgres', 'postgres', 'beecodeai_DEV_t1', ''])(
    'rejects unmanaged database name %j',
    (name) =>
      expect(() => assertManagedDatabaseName(name)).toThrow('Invalid managed database name'),
  )

  it.each(['../541', '541-', 'x'.repeat(60)])('rejects unsafe provisioning id %j', (id) => {
    expect(() => managedDatabaseName('task', id)).toThrow('Invalid provisioning id')
  })
})
