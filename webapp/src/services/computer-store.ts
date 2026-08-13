import { create } from 'zustand'
import type { Computer, CreateComputerResult } from '@/lib/schemas/computers-rest'
import { isSdkError } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'

interface ComputerState {
  computers: Computer[]
  loading: boolean
  error: string | null
  creationResult: CreateComputerResult | null
  fetchComputers(): Promise<void>
  createComputer(displayName: string): Promise<CreateComputerResult>
  renameComputer(id: string, displayName: string): Promise<void>
  deleteComputer(id: string): Promise<void>
  clearCreationResult(): void
  reset(): void
}

function isOutcomeUnknown(error: unknown): boolean {
  return isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')
}

const initialState = {
  computers: [] as Computer[],
  loading: false,
  error: null as string | null,
  creationResult: null as CreateComputerResult | null,
}

export const useComputerStore = create<ComputerState>()((set) => ({
  ...initialState,
  async fetchComputers() {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    set({ loading: true, error: null })
    try {
      set({ computers: await client.computer.list(), loading: false })
    } catch (error) {
      set({ loading: false, error: error instanceof Error ? error.message : '加载电脑失败' })
      throw error
    }
  },
  async createComputer(displayName) {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    try {
      const result = await client.computer.create({ display_name: displayName.trim() })
      const created = await client.computer.get({ id: result.computer_id })
      set((state) => ({ computers: [...state.computers, created], creationResult: result }))
      return result
    } catch (error) {
      if (isOutcomeUnknown(error)) {
        set({ computers: await client.computer.list() })
      }
      throw error
    }
  },
  async renameComputer(id, displayName) {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    try {
      const updated = await client.computer.rename({ id, display_name: displayName.trim() })
      set((state) => ({
        computers: state.computers.map((computer) => (computer.id === id ? updated : computer)),
      }))
    } catch (error) {
      if (isOutcomeUnknown(error)) {
        const actual = await client.computer.get({ id })
        set((state) => ({
          computers: state.computers.map((computer) => (computer.id === id ? actual : computer)),
        }))
      }
      throw error
    }
  },
  async deleteComputer(id) {
    const client = getClient()
    if (!client) throw new Error('未连接 Server')
    try {
      await client.computer.delete({ id })
      set((state) => ({ computers: state.computers.filter((computer) => computer.id !== id) }))
    } catch (error) {
      if (isOutcomeUnknown(error)) {
        try {
          const actual = await client.computer.get({ id })
          set((state) => ({
            computers:
              actual.deleted_at === null
                ? state.computers.map((computer) => (computer.id === id ? actual : computer))
                : state.computers.filter((computer) => computer.id !== id),
          }))
        } catch (reconcileError) {
          if (isSdkError(reconcileError) && reconcileError.code === 'ComputerNotFound') {
            set((state) => ({
              computers: state.computers.filter((computer) => computer.id !== id),
            }))
          } else {
            throw reconcileError
          }
        }
      }
      throw error
    }
  },
  clearCreationResult: () => set({ creationResult: null }),
  reset: () => set(initialState),
}))
