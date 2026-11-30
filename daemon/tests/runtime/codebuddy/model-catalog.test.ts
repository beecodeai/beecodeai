import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type CodeBuddyAvailableModel,
  readSettledCodeBuddyModels,
} from '../../../src/runtime/codebuddy/model-catalog'

const INTERNAL: CodeBuddyAvailableModel[] = [
  { modelId: 'hy4-preview', name: 'Hy4 preview' },
  { modelId: 'hy3', name: 'Hy3' },
]
const SYNCED: CodeBuddyAvailableModel[] = [
  { modelId: 'hy4std', name: 'Hy4' },
  { modelId: 'hy4flash-free', name: 'Hy4 flash' },
]
const OPTIONS = { pollIntervalMs: 1, maxWaitMs: 50 }

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'codebuddy-catalog-'))
  mkdirSync(join(root, 'bin'), { recursive: true })
  writeFileSync(
    join(root, 'product.internal.json'),
    JSON.stringify({ agents: [{ name: 'cli', models: INTERNAL.map((model) => model.modelId) }] }),
  )
  writeFileSync(
    join(root, 'product.json'),
    JSON.stringify({ agents: [{ name: 'cli', models: ['default-model', 'hy3'] }] }),
  )
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function sessionFrom(lists: CodeBuddyAvailableModel[][]) {
  const calls: number[] = []
  const getAvailableModels = vi.fn(async () => {
    const index = Math.min(calls.length, lists.length - 1)
    calls.push(index)
    return lists[index]
  })
  return { session: { getAvailableModels }, getAvailableModels, calls }
}

describe('readSettledCodeBuddyModels', () => {
  it('native install (no package root) reads once', async () => {
    const { session, getAvailableModels } = sessionFrom([SYNCED])
    const result = await readSettledCodeBuddyModels(session, undefined, OPTIONS)
    expect(result).toEqual({ models: SYNCED, cacheable: true })
    expect(getAvailableModels).toHaveBeenCalledTimes(1)
  })

  it('already synced list is returned without polling', async () => {
    const { session, getAvailableModels } = sessionFrom([SYNCED])
    const result = await readSettledCodeBuddyModels(session, root, OPTIONS)
    expect(result).toEqual({ models: SYNCED, cacheable: true })
    expect(getAvailableModels).toHaveBeenCalledTimes(1)
  })

  it('bundled fallback list waits for the synced list', async () => {
    const { session, getAvailableModels } = sessionFrom([INTERNAL, SYNCED, SYNCED])
    const result = await readSettledCodeBuddyModels(session, root, OPTIONS)
    expect(result).toEqual({ models: SYNCED, cacheable: true })
    expect(getAvailableModels).toHaveBeenCalledTimes(3)
  })

  it('product.json fallback list also waits for the synced list', async () => {
    const bundled: CodeBuddyAvailableModel[] = [{ modelId: 'default-model' }, { modelId: 'hy3' }]
    const { session, getAvailableModels } = sessionFrom([bundled, SYNCED, SYNCED])
    const result = await readSettledCodeBuddyModels(session, root, OPTIONS)
    expect(result).toEqual({ models: SYNCED, cacheable: true })
    expect(getAvailableModels).toHaveBeenCalledTimes(3)
  })

  it('unreadable bundled catalogs default to waiting for any change', async () => {
    rmSync(join(root, 'product.internal.json'))
    rmSync(join(root, 'product.json'))
    const { session, getAvailableModels } = sessionFrom([INTERNAL, SYNCED, SYNCED])
    const result = await readSettledCodeBuddyModels(session, root, OPTIONS)
    expect(result).toEqual({ models: SYNCED, cacheable: true })
    expect(getAvailableModels).toHaveBeenCalledTimes(3)
  })

  it('returns the last list uncacheable when the catalog never changes', async () => {
    const { session, getAvailableModels } = sessionFrom([INTERNAL])
    const result = await readSettledCodeBuddyModels(session, root, OPTIONS)
    expect(result).toEqual({ models: INTERNAL, cacheable: false })
    expect(getAvailableModels.mock.calls.length).toBeGreaterThan(1)
  })

  it('returns the last list uncacheable when unreadable catalogs never change', async () => {
    rmSync(join(root, 'product.internal.json'))
    rmSync(join(root, 'product.json'))
    const { session } = sessionFrom([INTERNAL])
    const result = await readSettledCodeBuddyModels(session, root, OPTIONS)
    expect(result).toEqual({ models: INTERNAL, cacheable: false })
  })
})
