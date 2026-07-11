/**
 * Repo Create Page — 创建代码库
 *
 * 表单页风格：Header + 类型选择 + 表单区域 + 底部保存按钮。
 * 支持两种类型：Git 仓库 和 固定路径。
 */

import { Database, FolderOpen, GitBranch, Loader2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input, Textarea } from '@/components/ui'
import type { DataSourceResponse } from '@/lib/sdk/modules/data-source.js'
import { getClient } from '@/services/agent-client'
import { useRepoStore } from '@/services/repo-store'
import { validateSlug } from '@/utils/validation'

/** 校验 local_path 格式：必须以 / 或 ~ 开头 */
function validateLocalPathFormat(value: string): string | null {
  if (!value.trim()) return '请输入固定路径'
  if (!value.startsWith('/') && !value.startsWith('~')) {
    return '固定路径必须以 / 或 ~ 开头'
  }
  return null
}

export function RepoCreate() {
  const navigate = useNavigate()
  const { addRepo, repos } = useRepoStore()

  const [repoType, setRepoType] = useState<'git' | 'local_path'>('git')
  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [gitUrl, setGitUrl] = useState('')
  const [branch, setBranch] = useState('main')
  const [subdirectory, setSubdirectory] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [allowInitScript, setAllowInitScript] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  // 关联数据源
  const [dataSourceIds, setDataSourceIds] = useState<string[]>([])
  const [dataSources, setDataSources] = useState<DataSourceResponse[]>([])
  const [dataSourcePickerOpen, setDataSourcePickerOpen] = useState(false)

  useEffect(() => {
    const client = getClient()
    if (!client) return
    client.dataSource
      .list()
      .then(setDataSources)
      .catch(() => {
        // 忽略错误
      })
  }, [])

  const selectedDataSources = dataSourceIds.map((id) => {
    const ds = dataSources.find((d) => d.id === id)
    return { id, name: ds?.name ?? id, description: ds?.description ?? '' }
  })

  const dataSourcePickerItems: PickerItem[] = dataSources.map((ds) => ({
    id: ds.id,
    label: ds.name,
    subtitle: ds.description || undefined,
  }))

  const handleDataSourceToggle = (item: PickerItem) => {
    setDataSourceIds((prev) =>
      prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id],
    )
  }

  const removeDataSource = (id: string) => {
    setDataSourceIds((prev) => prev.filter((x) => x !== id))
  }

  const slugError = slug ? validateSlug(slug, 'Slug') : null
  const slugDuplicate = repos.some((r) => r.id === slug)

  function handleTypeChange(type: 'git' | 'local_path') {
    setError('')
    setRepoType(type)
    if (type === 'git') {
      setLocalPath('')
    } else {
      setGitUrl('')
      setSubdirectory('')
    }
  }

  function handleSave() {
    // 前置校验
    const slugErr = validateSlug(slug, 'Slug')
    if (slugErr) {
      setError(slugErr)
      return
    }
    if (slugDuplicate) {
      setError('该 Slug 已存在')
      return
    }
    if (repoType === 'local_path') {
      const pathErr = validateLocalPathFormat(localPath)
      if (pathErr) {
        setError(pathErr)
        return
      }
    }
    setError('')
    setSaving(true)

    const base = {
      id: slug,
      repoType,
      description: description || undefined,
      dataSourceIds,
    }

    addRepo(
      repoType === 'git'
        ? {
            ...base,
            gitUrl: gitUrl || undefined,
            branch: branch || undefined,
            subdirectory: subdirectory || null,
            allowInitScript,
          }
        : {
            ...base,
            localPath,
          },
    )
      .then(() => {
        toast.success('代码库已创建')
        navigate(-1)
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : '创建失败')
      })
      .finally(() => {
        setSaving(false)
      })
  }

  const canSave =
    slug &&
    !validateSlug(slug, 'Slug') &&
    !slugDuplicate &&
    !saving &&
    (repoType === 'git' || !validateLocalPathFormat(localPath))

  return (
    <PageLayout>
      <PageHeader title="创建代码库" backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          {/* 类型选择 */}
          <FormField label="代码库类型">
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => handleTypeChange('git')}
                className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-lg text-sm font-medium transition-colors border ${
                  repoType === 'git'
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-card text-muted-foreground border-border hover:bg-accent'
                }`}
              >
                <GitBranch size={15} />
                Git 仓库
              </button>
              <button
                type="button"
                onClick={() => handleTypeChange('local_path')}
                className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-lg text-sm font-medium transition-colors border ${
                  repoType === 'local_path'
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-card text-muted-foreground border-border hover:bg-accent'
                }`}
              >
                <FolderOpen size={15} />
                固定路径
              </button>
            </div>
          </FormField>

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
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="代码库描述（可选）"
              autoHeight
            />
          </FormField>

          {repoType === 'git' ? (
            <>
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

              <FormField label="初始化脚本">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm">允许执行 .beecodeai/init.sh</p>
                    <p className="text-xs text-muted-foreground">
                      开启后仓库中的初始化脚本将自动执行
                    </p>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={allowInitScript}
                    onClick={() => setAllowInitScript(!allowInitScript)}
                    className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
                      allowInitScript ? 'bg-primary' : 'bg-input'
                    }`}
                  >
                    <span
                      className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                        allowInitScript ? 'translate-x-6' : 'translate-x-1'
                      }`}
                    />
                  </button>
                </div>
              </FormField>
            </>
          ) : (
            <FormField label="固定路径" required>
              <div className="flex items-center gap-2">
                <FolderOpen size={16} className="text-muted-foreground shrink-0" />
                <Input
                  type="text"
                  value={localPath}
                  onChange={(e) => {
                    setLocalPath(e.target.value)
                    setError('')
                  }}
                  placeholder="~/my-project 或 /home/user/my-project"
                  className="flex-1"
                  error={
                    localPath && validateLocalPathFormat(localPath)
                      ? validateLocalPathFormat(localPath)!
                      : undefined
                  }
                />
              </div>
            </FormField>
          )}

          <FormField label="关联数据源">
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={() => setDataSourcePickerOpen(true)}
                className="inline-flex items-center gap-1.5 self-start px-3 py-1.5 rounded-full text-[13px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all"
              >
                <Database size={13} />
                关联数据源
              </button>

              {selectedDataSources.length > 0 ? (
                <div className="flex flex-col gap-2">
                  {selectedDataSources.map((ds) => (
                    <div
                      key={ds.id}
                      className="flex items-start gap-2 rounded-lg bg-muted/40 px-3 py-2"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="text-sm text-foreground truncate">{ds.name}</div>
                        {ds.description && (
                          <div className="text-xs text-muted-foreground mt-0.5 leading-[18px] line-clamp-2">
                            {ds.description}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => removeDataSource(ds.id)}
                        className="shrink-0 p-1 rounded-md text-muted-foreground hover:bg-muted active:scale-90 transition-all"
                        aria-label="移除关联"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  未关联。关联后该代码库下任务无需在描述中 @ 数据源即可默认可用。
                </p>
              )}
            </div>
          </FormField>
        </div>

        {repoType === 'git' ? (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            配置 Git 仓库后，Agent 自动克隆代码并在工作子目录下执行（Monorepo 支持）
          </p>
        ) : (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            固定路径类型不使用 Git，Agent 直接在该目录下工作。支持 ~ 表示用户目录。
            目录不存在时自动创建。
          </p>
        )}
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

      {/* 关联数据源 Picker */}
      <PickerModal
        visible={dataSourcePickerOpen}
        title="关联数据源"
        items={dataSourcePickerItems}
        mode="multi"
        selectedIds={dataSourceIds}
        onToggle={handleDataSourceToggle}
        onClose={() => setDataSourcePickerOpen(false)}
        emptyText="暂无数据源"
      />
    </PageLayout>
  )
}
