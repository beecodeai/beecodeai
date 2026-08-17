import { useParams } from 'react-router'
import { MemoryManagement } from '@/pages/memories/management'
import { parsePositiveIdParam } from '@/utils/task-id'

export function AgentMemories() {
  const { id } = useParams<{ id: string }>()
  return <MemoryManagement scope="agent" ownerId={parsePositiveIdParam(id)} />
}

export function RepoMemories() {
  const { id } = useParams<{ id: string }>()
  return <MemoryManagement scope="repo" ownerId={parsePositiveIdParam(id)} />
}
