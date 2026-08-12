import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { projectComputerControlStatus } from '../src/computer/control-plane'

const configuration = z
  .object({
    generation: z.number(),
    valid: z.boolean(),
    computer_id: z.string().nullable(),
    server_url: z.string().nullable(),
    listen_port: z.number().nullable(),
    advertise_endpoint: z.string().nullable(),
    issues: z.array(z.string()),
  })
  .strict()
const register = z
  .object({
    state: z.enum([
      'configuration_error',
      'registering',
      'retrying',
      'blocked',
      'registered',
      'deleting',
      'deleted',
      'stopped',
    ]),
    attempt: z.number(),
    last_error: z.unknown().nullable(),
    next_retry_at: z.number().nullable(),
    registered_at: z.number().nullable(),
    runtime_stop_attempt: z.number(),
    runtime_stop_errors: z.array(z.object({ id: z.string(), message: z.string() }).strict()),
    next_runtime_stop_retry_at: z.number().nullable(),
  })
  .strict()
const schema = z.object({ configuration, register }).strict()
describe('computer control public status', () => {
  it('projects valid config into a flat closed schema', () => {
    const value = projectComputerControlStatus(
      {
        generation: 2,
        valid: true,
        config: { computer_id: ' c ', server_url: 'https://s.test', listen_port: 9 },
      },
      {
        state: 'registered',
        attempt: 0,
        last_error: null,
        next_retry_at: null,
        registered_at: 1,
        runtime_stop_attempt: 0,
        runtime_stop_errors: [],
        next_runtime_stop_retry_at: null,
      },
    )
    expect(schema.parse(value)).toEqual(value)
    expect(value.configuration).toEqual({
      generation: 2,
      valid: true,
      computer_id: ' c ',
      server_url: 'https://s.test',
      listen_port: 9,
      advertise_endpoint: null,
      issues: [],
    })
  })
  it('does not expose old config while invalid and keeps deleting fields', () => {
    const value = projectComputerControlStatus(
      { generation: 3, valid: false, issues: ['watch died'] },
      {
        state: 'deleting',
        attempt: 1,
        last_error: { code: 'ComputerDeleted' },
        next_retry_at: null,
        registered_at: null,
        runtime_stop_attempt: 2,
        runtime_stop_errors: [{ id: 's1', message: 'failed' }],
        next_runtime_stop_retry_at: 30,
      },
    )
    expect(schema.parse(value)).toEqual(value)
    expect(value.configuration).toEqual({
      generation: 3,
      valid: false,
      computer_id: null,
      server_url: null,
      listen_port: null,
      advertise_endpoint: null,
      issues: ['watch died'],
    })
    expect(JSON.stringify(value)).not.toMatch(/version|capability|heartbeat|inventory/)
  })
})
