import { Check, Search } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { Button, Input } from '@/components/ui'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import type { CollectionConfig } from '@/services/collection-store'
import type { RepoConfig } from '@/services/repo-store'

interface SearchScopeDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  collections: CollectionConfig[]
  repos: RepoConfig[]
  repoIds: number[]
  onApply: (repoIds: number[], label: string) => void
}

function collectionRepoIds(collection: CollectionConfig, allRepoIds: number[]): number[] {
  return collection.repoIds.length === 0 ? allRepoIds : collection.repoIds
}

export function SearchScopeDrawer({
  open,
  onOpenChange,
  collections,
  repos,
  repoIds,
  onApply,
}: SearchScopeDrawerProps) {
  const [selectedCollectionId, setSelectedCollectionId] = useState<number | null>(null)
  const [selectedRepoIds, setSelectedRepoIds] = useState<number[]>(repoIds)
  const [repoQuery, setRepoQuery] = useState('')
  const allRepoIds = useMemo(() => repos.map((repo) => repo.id), [repos])

  useEffect(() => {
    if (!open) return
    setSelectedRepoIds(repoIds)
    setSelectedCollectionId(null)
    setRepoQuery('')
  }, [open, repoIds])

  const visibleRepos = useMemo(() => {
    const query = repoQuery.trim().toLocaleLowerCase()
    if (!query) return repos
    return repos.filter((repo) => repo.name.toLocaleLowerCase().includes(query))
  }, [repoQuery, repos])

  function chooseCollection(collection: CollectionConfig) {
    setSelectedCollectionId(collection.id)
    setSelectedRepoIds(collectionRepoIds(collection, allRepoIds))
  }

  function toggleRepo(repoId: number) {
    setSelectedCollectionId(null)
    setSelectedRepoIds((current) =>
      current.includes(repoId) ? current.filter((id) => id !== repoId) : [...current, repoId],
    )
  }

  function apply() {
    if (selectedRepoIds.length === 0) return
    const collection = collections.find((item) => item.id === selectedCollectionId)
    const label = collection?.name ?? `自定义范围 · ${selectedRepoIds.length} 个代码库`
    onApply(selectedRepoIds, label)
    onOpenChange(false)
  }

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[82vh]">
        <DrawerHeader className="pb-2 text-left">
          <DrawerTitle>搜索范围</DrawerTitle>
          <DrawerDescription>选择清单，或手工勾选多个代码库</DrawerDescription>
        </DrawerHeader>

        <div className="min-h-0 flex-1 overflow-auto">
          <div className="border-y border-border">
            {collections.map((collection) => {
              const selected = selectedCollectionId === collection.id
              return (
                <button
                  type="button"
                  key={collection.id}
                  onClick={() => chooseCollection(collection)}
                  className="flex w-full items-center gap-3 border-b border-border px-4 py-3 text-left last:border-b-0 active:bg-muted/50"
                >
                  <span className="flex h-5 w-5 items-center justify-center">
                    {selected && <Check size={18} className="text-primary" />}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-[15px] font-medium">
                    {collection.name}
                  </span>
                </button>
              )
            })}
          </div>

          <div className="sticky top-0 z-10 bg-background px-4 py-3">
            <div className="relative">
              <Search
                size={17}
                className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
              />
              <Input
                value={repoQuery}
                onChange={(event) => setRepoQuery(event.target.value)}
                placeholder="搜索代码库"
                className="pl-9"
              />
            </div>
          </div>

          <div className="divide-y divide-border border-y border-border">
            {visibleRepos.map((repo) => (
              <button
                type="button"
                key={repo.id}
                aria-pressed={selectedRepoIds.includes(repo.id)}
                onClick={() => toggleRepo(repo.id)}
                className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted/50"
              >
                <span
                  aria-hidden
                  className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border border-primary ${
                    selectedRepoIds.includes(repo.id) ? 'bg-primary text-primary-foreground' : ''
                  }`}
                >
                  {selectedRepoIds.includes(repo.id) && <Check size={14} className="stroke-[3]" />}
                </span>
                <span className="min-w-0 flex-1 truncate text-[15px]">{repo.name}</span>
              </button>
            ))}
          </div>
        </div>

        <DrawerFooter>
          {selectedRepoIds.length === 0 && (
            <p className="text-center text-sm text-destructive">至少选择一个代码库</p>
          )}
          <Button size="lg" onClick={apply} disabled={selectedRepoIds.length === 0}>
            应用范围
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
