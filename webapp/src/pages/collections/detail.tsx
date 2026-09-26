/**
 * Collection Detail/Edit Page — 清单详情/编辑
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮，使用 shadcn Input。
 * 默认清单（id=1）不可编辑。
 */

import { Loader2, Save, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { RepoCheckList } from '@/components/repo-check-list'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  FormField,
  Input,
} from '@/components/ui'
import { useUnsavedChanges } from '@/navigation/unsaved-guard'
import { useCollectionStore } from '@/services/collection-store'
import { useRepoStore } from '@/services/repo-store'

export function CollectionDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { collections, updateCollection, removeCollection, fetchCollections, isDefaultCollection } =
    useCollectionStore()
  const { repos, fetchRepos } = useRepoStore()

  const collection = collections.find((c) => c.id === Number(id))
  const isDefault = collection ? isDefaultCollection(collection.id) : false

  const [name, setName] = useState(() => collection?.name ?? '')
  const [selectedRepoIds, setSelectedRepoIds] = useState<number[]>(() => collection?.repoIds ?? [])
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    fetchCollections()
    fetchRepos()
  }, [fetchCollections, fetchRepos])

  useEffect(() => {
    if (collection) {
      setName(collection.name)
      setSelectedRepoIds(collection.repoIds)
    }
  }, [collection])

  const sameRepoIds = (a: number[], b: number[]) =>
    a.length === b.length && a.every((id) => b.includes(id))
  const dirty =
    collection !== undefined &&
    !isDefault &&
    (name !== collection.name || !sameRepoIds(selectedRepoIds, collection.repoIds))
  const { confirmOpen, confirmLeave, cancelLeave, requestLeave } = useUnsavedChanges(dirty, () =>
    navigate('/collections'),
  )

  if (!collection) {
    return (
      <PageLayout>
        <PageHeader title="清单" backButton="/collections" />
        <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">清单不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/collections')}>
            返回列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  function toggleRepo(repoId: number) {
    if (isDefault) return
    setSelectedRepoIds((prev) =>
      prev.includes(repoId) ? prev.filter((id) => id !== repoId) : [...prev, repoId],
    )
  }

  async function handleSave() {
    if (isDefault || !collection) return
    if (!name.trim()) {
      setError('请输入清单名称')
      return
    }
    setSaving(true)
    setError('')
    try {
      await updateCollection(collection!.id, {
        name: name.trim(),
        repoIds: selectedRepoIds,
      })
      toast.success('保存成功')
      navigate('/collections')
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (isDefault || !collection) return
    const confirmed = window.confirm(`确定删除清单 "${collection.name}" 吗？此操作不可撤销。`)
    if (!confirmed) return
    setDeleting(true)
    setError('')
    try {
      await removeCollection(collection!.id)
      toast.success('清单已删除')
      navigate('/collections', { replace: true })
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败')
    } finally {
      setDeleting(false)
    }
  }

  const hasChanges = dirty

  return (
    <PageLayout>
      <PageHeader
        title={isDefault ? '默认清单' : collection.name}
        backButton="/collections"
        beforeBack={async () => {
          void requestLeave()
          return false
        }}
      />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="ID">
            <Input value={String(collection.id)} readOnly className="bg-muted/30 font-mono" />
          </FormField>
          <FormField label="清单名称">
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="清单名称"
              readOnly={isDefault}
              className={isDefault ? 'bg-muted/30' : ''}
            />
          </FormField>
        </div>

        {/* 代码库多选（全量内联勾选，已选置顶） */}
        <div className="px-4 py-3">
          <div className="mb-2 text-xs text-muted-foreground">
            {isDefault ? '默认清单包含所有代码库的任务' : '关联的代码库'}
          </div>
          {!isDefault && (
            <RepoCheckList
              repos={repos}
              selectedIds={selectedRepoIds}
              onToggle={toggleRepo}
              emptyText="还没有代码库，可先创建"
            />
          )}
        </div>

        {isDefault && (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            默认清单显示所有代码库的任务，不可编辑
          </p>
        )}
      </div>

      {!isDefault && (
        <PageFooter className="space-y-2">
          {error && (
            <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm">
              <span className="shrink-0 mt-0.5">⚠</span>
              <span>{error}</span>
            </div>
          )}
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            onClick={handleSave}
            disabled={!hasChanges || saving}
          >
            {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
            <Save size={16} className="mr-1.5" />
            保存
          </Button>
          <Button
            variant="outline"
            size="lg"
            className="w-full border-destructive/30 text-destructive"
            onClick={handleDelete}
            disabled={deleting}
          >
            {deleting && <Loader2 size={16} className="animate-spin mr-1.5" />}
            <Trash2 size={16} className="mr-1.5" />
            删除清单
          </Button>
        </PageFooter>
      )}

      <Drawer
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open) cancelLeave()
        }}
      >
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>有未保存的改动，确定离开吗？</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              离开后本次修改不会保存。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button variant="destructive" size="lg" onClick={confirmLeave}>
              离开
            </Button>
            <Button variant="outline" size="lg" onClick={cancelLeave}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
