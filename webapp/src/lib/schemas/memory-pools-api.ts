export interface MemoryPoolResponse {
  id: number
  name: string
  mergedIntoPoolId: number | null
  deletedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface MemoryPoolListItemResponse extends MemoryPoolResponse {
  memoryCount: number
}
