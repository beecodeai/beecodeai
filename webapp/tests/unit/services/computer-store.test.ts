import { beforeEach, describe, expect, it, vi } from 'vitest'

const computer = {
  id: 'computer-1',
  display_name: 'Workstation',
  deleted_at: null,
  created_at: 1,
  updated_at: 2,
}
const api = {
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  rename: vi.fn(),
  delete: vi.fn(),
}
vi.mock('@/lib/sdk', () => ({
  isSdkError: (error: unknown) => error instanceof Error && 'code' in error,
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ computer: api }),
}))

import { useComputerStore } from '@/services/computer-store'

describe('Computer store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useComputerStore.getState().reset()
  })

  it('loads central Computers without reachability projection', async () => {
    api.list.mockResolvedValue([computer])
    await useComputerStore.getState().fetchComputers()
    expect(useComputerStore.getState().computers).toEqual([computer])
  })

  it('keeps install command only in transient creation result', async () => {
    api.create.mockResolvedValue({ computer_id: 'computer-1', install_command: 'install now' })
    api.get.mockResolvedValue(computer)
    await expect(useComputerStore.getState().createComputer(' Workstation ')).resolves.toEqual({
      computer_id: 'computer-1',
      install_command: 'install now',
    })
    expect(useComputerStore.getState().creationResult?.install_command).toBe('install now')
    useComputerStore.getState().clearCreationResult()
    expect(useComputerStore.getState().creationResult).toBeNull()
    expect(api.create).toHaveBeenCalledWith({ display_name: 'Workstation' })
  })

  it('updates only after rename succeeds', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.rename.mockRejectedValue(new Error('failed'))
    await expect(
      useComputerStore.getState().renameComputer('computer-1', 'Renamed'),
    ).rejects.toThrow()
    expect(useComputerStore.getState().computers[0].display_name).toBe('Workstation')
  })

  it('reconciles central facts after an OutcomeUnknown rename without replaying the mutation', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.rename.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.get.mockResolvedValue({ ...computer, display_name: 'Renamed', updated_at: 3 })
    await expect(
      useComputerStore.getState().renameComputer('computer-1', 'Renamed'),
    ).rejects.toMatchObject({ code: 'OutcomeUnknown' })
    expect(api.rename).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith({ id: 'computer-1' })
    expect(useComputerStore.getState().computers[0].display_name).toBe('Renamed')
  })

  it('reconciles the list after an OutcomeUnknown create without replaying it', async () => {
    api.create.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.list.mockResolvedValue([computer])
    await expect(useComputerStore.getState().createComputer('Workstation')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(api.create).toHaveBeenCalledTimes(1)
    expect(api.list).toHaveBeenCalledTimes(1)
    expect(useComputerStore.getState().computers).toEqual([computer])
  })

  it('reconciles a committed deletion after OutcomeUnknown', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.delete.mockRejectedValue(Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' }))
    api.get.mockResolvedValue({ ...computer, deleted_at: 100 })
    await expect(useComputerStore.getState().deleteComputer('computer-1')).rejects.toMatchObject({
      code: 'OutcomeUnknown',
    })
    expect(api.delete).toHaveBeenCalledTimes(1)
    expect(useComputerStore.getState().computers).toEqual([])
  })

  it('removes a Computer only after delete is committed', async () => {
    useComputerStore.setState({ computers: [computer] })
    api.delete.mockResolvedValue({ deleted: true })
    await useComputerStore.getState().deleteComputer('computer-1')
    expect(useComputerStore.getState().computers).toEqual([])
  })
})
