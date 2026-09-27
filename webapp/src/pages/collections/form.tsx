/**
 * CollectionForm — 清单创建/编辑共用页面
 *
 * 路由 /collections/create 与 /collections/:id 渲染同一个组件：
 * 无 id = 创建；有 id = 编辑。虚拟清单纯前端，详情路由已重定向回列表。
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
import { isSdkError } from '@/lib/sdk/errors'
import { useUnsavedChanges } from '@/navigation/unsaved-guard'
import { useCollectionStore } from '@/services/collection-store'
import { useRepoStore } from '@/services/repo-store'

const sameRepoIds = (a: number[], b: number[]) =>
  a.length === b.length && a.every((id) => b.includes(id))

function collectionErrorText(cause: unknown, fallback: string): string {
  if (isSdkError(cause) && cause.code === 'ObjectAlreadyExists')
    return '已存在同名的清单，换一个名称再试'
  console.error(cause)
  return fallback
}

export function CollectionForm() {
  const { id } = useParams<{ id: string }>()
  const isEdit = id !== undefined
  const navigate = useNavigate()
  const {
    collections,
    addCollection,
    updateCollection,
    removeCollection,
    fetchCollections,
    isDefaultCollection,
  } = useCollectionStore()
  const { repos, fetchRepos } = useRepoStore()

  const collection = isEdit ? collections.find((c) => c.id === Number(id)) : undefined
  const isDefault = collection ? isDefaultCollection(collection.id) : false

  const [name, setName] = useState(() => collection?.name ?? '')
  const [selectedRepoIds, setSelectedRepoIds] = useState<number[]>(() => collection?.repoIds ?? [])
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (isEdit) fetchCollections()
    fetchRepos()
  }, [isEdit, fetchCollections, fetchRepos])

  useEffect(() => {
    if (collection) {
      setName(collection.name)
      setSelectedRepoIds(collection.repoIds)
    }
  }, [collection])

  const dirty = isEdit
    ? collection !== undefined &&
      !isDefault &&
      (name !== collection.name || !sameRepoIds(selectedRepoIds, collection.repoIds))
    : name.trim() !== '' || selectedRepoIds.length > 0

  const { confirmOpen, confirmLeave, cancelLeave, requestLeave } = useUnsavedChanges(dirty, () =>
    navigate('/collections'),
  )

  if (isEdit && !collection) {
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
      prev.includes(repoId) ? prev.filter((item) => item !== repoId) : [...prev, repoId],
    )
  }

  async function handleSave() {
    if (isDefault) return
    if (!name.trim()) {
      setError('请输入清单名称')
      return
    }
    setSaving(true)
    setError('')
    try {
      if (isEdit && collection) {
        await updateCollection(collection.id, { name: name.trim(), repoIds: selectedRepoIds })
        toast.success('保存成功')
      } else {
        const created = await addCollection({
          name: name.trim(),
          repoIds: selectedRepoIds.length > 0 ? selectedRepoIds : undefined,
        })
        toast.success('清单已创建')
        // 创建后落到新清单的编辑页（同一个页面组件），不跳列表
        navigate(`/collections/${created.id}`, { replace: true })
      }
    } catch (e) {
      setError(collectionErrorText(e, isEdit ? '保存失败，请稍后再试' : '创建失败，请稍后再试'))
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (isDefault || !collection) return
    const confirmed = window.confirm(
      `确定删除清单 "${collection.name}" 吗？不会删除代码库或任务，此操作不可撤销。`,
    )
    if (!confirmed) return
    setDeleting(true)
    setError('')
    try {
      await removeCollection(collection.id)
      toast.success('清单已删除')
      navigate('/collections', { replace: true })
    } catch (e) {
      setError(collectionErrorText(e, '删除失败，请稍后再试'))
    } finally {
      setDeleting(false)
    }
  }

  const canSubmit = name.trim() !== '' && !saving

  return (
    <PageLayout>
      <PageHeader
        title={isEdit ? (isDefault ? '默认清单' : collection!.name) : '创建清单'}
        backButton="/collections"
        beforeBack={async () => {
          void requestLeave()
          return false
        }}
      />

      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          {isEdit && (
            <FormField label="ID">
              <Input value={String(collection!.id)} readOnly className="bg-muted/30 font-mono" />
            </FormField>
          )}
          <FormField label="清单名称" required={!isEdit}>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={isEdit ? '清单名称' : '我的清单'}
              autoComplete="off"
              readOnly={isDefault}
              className={isDefault ? 'bg-muted/30' : ''}
            />
          </FormField>
        </div>

        <div className="px-4 py-3">
          <div className="mb-2 text-xs text-muted-foreground">
            {isDefault ? '默认清单包含所有代码库的任务' : '关联的代码库（可选）'}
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
        {!isEdit && (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            创建清单后，可以在首页切换查看不同代码库的任务
          </p>
        )}
      </div>

      {!isDefault && (
        <PageFooter className="space-y-2">
          {error && (
            <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm mb-3">
              <span className="shrink-0 mt-0.5">⚠</span>
              <span>{error}</span>
            </div>
          )}
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            onClick={handleSave}
            disabled={isEdit ? !dirty || saving : !canSubmit}
          >
            {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
            {isEdit && <Save size={16} className="mr-1.5" />}
            {isEdit ? '保存' : '创建'}
          </Button>
          {isEdit && (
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
          )}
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
