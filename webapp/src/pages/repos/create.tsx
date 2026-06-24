/**
 * Repo Create Page — 创建代码库
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮，使用 shadcn Input。
 */

import { GitBranch, Loader2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, FormField, Input } from '@/components/ui'
import { useRepoStore } from '@/services/repo-store'

const SLUG_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/

function validateSlug(value: string): string | null {
  if (!value) return '请输入 Slug'
  if (value === '.' || value === '..') return 'Slug 不能是 "." 或 ".."'
  if (!SLUG_REGEX.test(value))
    return 'Slug 只能包含字母、数字、点、下划线、连字符，且以字母或数字开头和结尾'
  return null
}

export function RepoCreate() {
  const navigate = useNavigate()
  const { addRepo, repos } = useRepoStore()

  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [gitUrl, setGitUrl] = useState('')
  const [branch, setBranch] = useState('main')
  const [subdirectory, setSubdirectory] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const slugError = slug ? validateSlug(slug) : null
  const slugDuplicate = repos.some((r) => r.id === slug)

  async function handleSave() {
    const slugErr = validateSlug(slug)
    if (slugErr) {
      setError(slugErr)
      return
    }
    if (slugDuplicate) {
      setError('该 Slug 已存在')
      return
    }
    setError('')
    setSaving(true)
    try {
      await addRepo({
        id: slug,
        gitUrl: gitUrl || undefined,
        branch: branch || undefined,
        description: description || undefined,
        subdirectory: subdirectory || undefined,
      })
      toast.success('代码库已创建')
      navigate(-1)
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  const canSave = slug && !validateSlug(slug) && !slugDuplicate && !saving

  return (
    <PageLayout>
      <PageHeader title="创建代码库" backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="Slug" required>
            <Input
              type="text"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="my-repo"
              autoComplete="off"
              error={slugError || (slugDuplicate && !slugError ? '该 Slug 已存在' : undefined)}
            />
          </FormField>

          <FormField label="描述">
            <Input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="代码库描述（可选）"
            />
          </FormField>

          <FormField label="Git 仓库地址">
            <div className="flex items-center gap-2">
              <GitBranch size={16} className="text-muted-foreground shrink-0" />
              <Input
                type="text"
                value={gitUrl}
                onChange={(e) => setGitUrl(e.target.value)}
                placeholder="https://github.com/user/repo.git"
                className="flex-1"
              />
            </div>
          </FormField>

          <FormField label="默认分支">
            <Input
              type="text"
              value={branch}
              onChange={(e) => setBranch(e.target.value)}
              placeholder="main"
            />
          </FormField>

          <FormField label="工作子目录">
            <Input
              type="text"
              value={subdirectory}
              onChange={(e) => setSubdirectory(e.target.value)}
              placeholder="留空表示仓库根目录"
            />
          </FormField>
        </div>

        <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
          配置 Git 仓库后，Agent 自动克隆代码并在工作子目录下执行（Monorepo 支持）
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
