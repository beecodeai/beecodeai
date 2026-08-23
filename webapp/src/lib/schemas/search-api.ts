export interface SearchTextPart {
  text: string
  highlighted: boolean
}

export interface SearchText {
  parts: SearchTextPart[]
}

export interface TaskSearchRequest {
  query: string
  repoIds?: number[]
  offset?: number
}

export interface TaskSearchItem {
  task: {
    id: number
    title: string
    repoId: number
    repoName: string
    status: 'open' | 'closed'
    updatedAt: number
  }
  match: SearchText
}

export interface TaskSearchResponse {
  items: TaskSearchItem[]
  nextOffset: number | null
}
