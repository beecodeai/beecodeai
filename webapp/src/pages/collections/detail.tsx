/** 清单编辑路由：与创建共用 CollectionForm（见 ./form.tsx）。 */
import { Navigate, useParams } from 'react-router'
import { isVirtualCollectionId } from '@/services/collection-store'
import { CollectionForm } from './form'

export function CollectionDetail() {
  const { id } = useParams<{ id: string }>()
  // 虚拟清单只从任务列表的清单切换器进入，不能在清单管理/编辑页打开
  if (isVirtualCollectionId(Number(id))) {
    return <Navigate to="/collections" replace />
  }
  return <CollectionForm />
}
