/**
 * Collection List Page — 清单列表
 *
 * 列表风格：白色背景、连续列表项、底部分割线。
 * 默认清单显示在顶部（不可点击编辑），自定义清单显示名称 + repo 标签 + open 任务数。
 */

import { ChevronRight, FolderOpen, Plus, Star } from 'lucide-react'
import { useEffect } from 'react'
import { useNavigate } from 'react-router'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { isVirtualCollectionId, useCollectionStore } from '@/services/collection-store'
import { useTaskStore } from '@/services/task-store'

export function CollectionsList() {
  const navigate = useNavigate()
  const {
    collections,
    loading,
    error,
    fetchCollections,
    isDefaultCollection,
    getCollectionTaskCount,
  } = useCollectionStore()
  const taskById = useTaskStore((state) => state.taskById)

  useEffect(() => {
    fetchCollections()
  }, [fetchCollections])

  // 分离默认清单和自定义清单
  const defaultCollection = collections.find((c) => isDefaultCollection(c.id))
  // 自定义清单 = 非虚拟清单；虚拟清单（-1 全部任务 / -2 我的任务）都不得进自定义列表
  const customCollections = collections.filter((c) => !isVirtualCollectionId(c.id))

  return (
    <PageLayout>
      <PageHeader
        title="清单"
        backButton="/home?tab=profile"
        rightAction={
          <Button
            variant="primary"
            size="icon"
            className="rounded-full"
            aria-label="创建清单"
            onClick={() => navigate('/collections/create')}
          >
            <Plus size={20} />
          </Button>
        }
      />

      {/* Content */}
      <div className="flex-1 overflow-auto" style={{ paddingBottom: 'var(--safe-area-bottom)' }}>
        {loading && collections.length === 0 ? (
          <div className="divide-y divide-border">
            {[0, 1, 2].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3 animate-pulse">
                <div className="w-12 h-12 rounded-lg bg-muted shrink-0" />
                <div className="flex-1 py-0.5">
                  <div className="h-4 w-24 bg-muted rounded" />
                  <div className="mt-1.5 h-3 w-40 bg-muted rounded" />
                </div>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center min-h-[60vh] px-6 gap-4 text-muted-foreground">
            <p className="text-sm">{error}</p>
            <Button variant="ghost" size="sm" onClick={() => fetchCollections()}>
              重试
            </Button>
          </div>
        ) : (
          <div className="animate-page-enter">
            {/* 默认清单 */}
            {defaultCollection && (
              <div className="divide-y divide-border">
                <div className="flex items-center gap-3 px-4 py-3">
                  <div className="w-12 h-12 rounded-lg bg-yellow-100 flex items-center justify-center shrink-0">
                    <Star size={22} className="text-yellow-600" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[17px] font-medium text-foreground text-scroll">
                      {defaultCollection.name}
                    </div>
                    <div className="text-xs text-muted-foreground mt-0.5">
                      {getCollectionTaskCount(defaultCollection.id, taskById)} 个待办任务
                    </div>
                  </div>
                </div>
              </div>
            )}

            {/* 分隔间隙 */}
            {defaultCollection && customCollections.length > 0 && <div className="h-2 bg-muted" />}

            {/* 自定义清单 */}
            {customCollections.length > 0 ? (
              <div className="divide-y divide-border">
                {customCollections.map((collection) => {
                  const taskCount = getCollectionTaskCount(collection.id, taskById)
                  return (
                    <div
                      role="button"
                      aria-label={`打开清单 ${collection.name}`}
                      tabIndex={0}
                      key={collection.id}
                      onClick={() => navigate(`/collections/${collection.id}`)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          navigate(`/collections/${collection.id}`)
                        }
                      }}
                      className="w-full flex items-center gap-3 px-4 py-3 text-left active:bg-muted/50 transition-colors cursor-pointer"
                    >
                      <div className="w-12 h-12 rounded-lg bg-blue-100 flex items-center justify-center shrink-0">
                        <FolderOpen size={22} className="text-blue-600" />
                      </div>

                      <div className="flex-1 min-w-0">
                        <div className="text-[17px] font-medium text-foreground text-scroll">
                          {collection.name}
                        </div>
                        <div className="flex items-center gap-1 text-xs text-muted-foreground mt-0.5 truncate">
                          {collection.repoIds.length > 0 ? (
                            <>
                              <span className="truncate">{collection.repoIds.length} 个代码库</span>
                              <span className="shrink-0">· {taskCount} 个待办任务</span>
                            </>
                          ) : (
                            <span>{taskCount} 个待办任务</span>
                          )}
                        </div>
                      </div>

                      <ChevronRight size={18} className="text-muted-foreground shrink-0" />
                    </div>
                  )
                })}
              </div>
            ) : (
              <div className="flex flex-col items-center justify-center min-h-[40vh] px-6 gap-4 text-muted-foreground">
                <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center">
                  <FolderOpen size={32} />
                </div>
                <p className="text-sm">还没有自定义清单，点击右上角创建</p>
              </div>
            )}
          </div>
        )}
      </div>
    </PageLayout>
  )
}
