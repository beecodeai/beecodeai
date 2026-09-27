export interface MemoryPoolResponse {
  id: number
  ownerUserId: number
  name: string
  mergedIntoPoolId: number | null
  deletedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface MemoryPoolListItemResponse extends MemoryPoolResponse {
  memoryCount: number
}
