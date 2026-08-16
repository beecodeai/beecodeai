/**
 * Collection Create Page — 创建清单
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮，使用 shadcn Input。
 */

import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Checkbox, FormField, Input } from '@/components/ui'
import { useCollectionStore } from '@/services/collection-store'
import { useRepoStore } from '@/services/repo-store'

export function CollectionCreate() {
  const navigate = useNavigate()
  const { addCollection } = useCollectionStore()
  const { repos, fetchRepos } = useRepoStore()

  const [name, setName] = useState('')
  const [selectedRepoIds, setSelectedRepoIds] = useState<number[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    fetchRepos()
  }, [fetchRepos])

  function toggleRepo(repoId: number) {
    setSelectedRepoIds((prev) =>
      prev.includes(repoId) ? prev.filter((id) => id !== repoId) : [...prev, repoId],
    )
  }

  async function handleSave() {
    if (!name.trim()) {
      setError('请输入清单名称')
      return
    }
    setError('')
    setSaving(true)
    try {
      await addCollection({
        name: name.trim(),
        repoIds: selectedRepoIds.length > 0 ? selectedRepoIds : undefined,
      })
      toast.success('清单已创建')
      navigate('/collections')
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  const canSave = name.trim() && !saving

  return (
    <PageLayout>
      <PageHeader title="创建清单" backButton="/collections" />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="清单名称" required>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="我的清单"
              autoComplete="off"
            />
          </FormField>
        </div>

        {/* 代码库多选 */}
        {repos.length > 0 && (
          <>
            <div className="px-4 py-3 text-xs text-muted-foreground">选择关联的代码库（可选）</div>
            <div className="divide-y divide-border">
              {repos.map((repo) => (
                <div
                  key={repo.id}
                  className="flex items-center gap-3 px-4 py-3 cursor-pointer active:bg-muted/50 transition-colors"
                  onClick={() => toggleRepo(repo.id)}
                >
                  <Checkbox
                    checked={selectedRepoIds.includes(repo.id)}
                    aria-hidden
                    tabIndex={-1}
                    className="pointer-events-none"
                  />
                  <div className="flex-1 min-w-0">
                    <div className="text-[17px] text-foreground truncate">
                      {repo.name} · #{repo.id}
                    </div>
                    {repo.description && (
                      <div className="text-xs text-muted-foreground mt-0.5 truncate">
                        {repo.description}
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
          创建清单后，可以在首页切换查看不同代码库的任务
        </p>
      </div>

      <PageFooter>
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
          disabled={!canSave}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          创建
        </Button>
      </PageFooter>
    </PageLayout>
  )
}
