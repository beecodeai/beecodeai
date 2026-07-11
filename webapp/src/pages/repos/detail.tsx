/**
 * Repo Detail/Edit Page — 代码库详情/编辑
 *
 * 表单页风格：Header + 类型显示 + 表单区域 + 底部保存按钮。
 * 根据 repo_type 显示不同的字段集合。
 */

import { Database, FolderOpen, GitBranch, Loader2, Save, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input, Textarea } from '@/components/ui'
import type { DataSourceResponse } from '@/lib/sdk/modules/data-source.js'
import { getClient } from '@/services/agent-client'
import { useRepoStore } from '@/services/repo-store'

export function RepoDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { repos, updateRepo, removeRepo, fetchRepos } = useRepoStore()
  const repo = repos.find((r) => r.id === id)

  const [description, setDescription] = useState(() => repo?.description ?? '')
  const [gitUrl, setGitUrl] = useState(() => repo?.gitUrl ?? '')
  const [branch, setBranch] = useState(() => repo?.branch ?? '')
  const [subdirectory, setSubdirectory] = useState(() => repo?.subdirectory ?? '')
  const [localPath, setLocalPath] = useState(() => repo?.localPath ?? '')
  const [allowInitScript, setAllowInitScript] = useState(() => repo?.allowInitScript ?? false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')

  // 关联数据源
  const [dataSourceIds, setDataSourceIds] = useState<string[]>(() => repo?.dataSourceIds ?? [])
  const [dataSources, setDataSources] = useState<DataSourceResponse[]>([])
  const [dataSourcePickerOpen, setDataSourcePickerOpen] = useState(false)

  useEffect(() => {
    fetchRepos()
  }, [fetchRepos])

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

  useEffect(() => {
    if (repo) {
      setDescription(repo.description ?? '')
      setGitUrl(repo.gitUrl ?? '')
      setBranch(repo.branch)
      setSubdirectory(repo.subdirectory ?? '')
      setLocalPath(repo.localPath ?? '')
      setAllowInitScript(repo.allowInitScript ?? false)
      setDataSourceIds(repo.dataSourceIds ?? [])
    }
  }, [repo])

  if (!repo) {
    return (
      <PageLayout>
        <PageHeader title="代码库" backButton />
        <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
          <p className="text-muted-foreground text-sm">代码库不存在</p>
          <Button variant="ghost" size="sm" onClick={() => navigate('/repos')}>
            返回列表
          </Button>
        </div>
      </PageLayout>
    )
  }

  const isLocalPath = repo.repoType === 'local_path'

  function handleSave() {
    // local_path 类型必须校验路径非空
    if (isLocalPath && !localPath.trim()) {
      setError('请输入固定路径')
      return
    }

    setSaving(true)
    setError('')

    const base = { description: description || undefined }

    updateRepo(
      id!,
      isLocalPath
        ? { ...base, localPath: localPath || null, dataSourceIds }
        : {
            ...base,
            gitUrl: gitUrl || undefined,
            branch: branch || undefined,
            subdirectory: subdirectory || null,
            allowInitScript,
            dataSourceIds,
          },
    )
      .then(() => {
        toast.success('保存成功')
        navigate(-1)
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : '保存失败')
      })
      .finally(() => {
        setSaving(false)
      })
  }

  function handleDelete() {
    const confirmed = window.confirm(`确定删除代码库 "${repo?.id}" 吗？此操作不可撤销。`)
    if (!confirmed) return
    setDeleting(true)
    setError('')
    removeRepo(id!)
      .then(() => {
        toast.success('代码库已删除')
        navigate('/repos', { replace: true })
      })
      .catch((e) => {
        setError(e instanceof Error ? e.message : '删除失败')
      })
      .finally(() => {
        setDeleting(false)
      })
  }

  const sameArray = (a: string[], b: string[]) =>
    a.length === b.length && a.every((v, i) => v === b[i])

  const hasChanges = isLocalPath
    ? localPath !== (repo.localPath ?? '') ||
      description !== (repo.description ?? '') ||
      !sameArray(dataSourceIds, repo.dataSourceIds ?? [])
    : description !== (repo.description ?? '') ||
      gitUrl !== (repo.gitUrl ?? '') ||
      branch !== repo.branch ||
      subdirectory !== (repo.subdirectory ?? '') ||
      allowInitScript !== (repo.allowInitScript ?? false) ||
      !sameArray(dataSourceIds, repo.dataSourceIds ?? [])

  // 已关联数据源（按 id 解析名称/描述，被删的回退显示 id）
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

  return (
    <PageLayout>
      <PageHeader title={repo.id} backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="ID">
            <Input type="text" value={repo.id} readOnly className="bg-muted/30" />
          </FormField>

          <FormField label="类型">
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              {isLocalPath ? (
                <>
                  <FolderOpen size={16} />
                  固定路径
                </>
              ) : (
                <>
                  <GitBranch size={16} />
                  Git 仓库
                </>
              )}
            </div>
          </FormField>

          <FormField label="描述">
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="代码库描述（可选）"
              autoHeight
            />
          </FormField>

          {isLocalPath ? (
            <FormField label="固定路径">
              <div className="flex items-center gap-2">
                <FolderOpen size={16} className="text-muted-foreground shrink-0" />
                <Input
                  type="text"
                  value={localPath}
                  onChange={(e) => setLocalPath(e.target.value)}
                  placeholder="~/my-project 或 /home/user/my-project"
                  className="flex-1"
                />
              </div>
            </FormField>
          ) : (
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

        {isLocalPath ? (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            固定路径类型不使用 Git，Agent 直接在该目录下工作。目录不存在时自动创建。
          </p>
        ) : (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            配置 Git 仓库后，Agent 自动克隆代码并在工作子目录下执行（Monorepo 支持）
          </p>
        )}
      </div>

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
          删除代码库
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
