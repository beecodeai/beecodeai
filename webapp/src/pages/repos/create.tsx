/**
 * Repo Create Page — 创建代码库
 *
 * 表单页风格：Header + 类型选择 + 表单区域 + 底部保存按钮。
 * 支持 Git 仓库、本地路径和临时目录三种代码来源。
 */

import { FolderOpen, GitBranch, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input, Textarea } from '@/components/ui'
import type { RepoType } from '@/lib/schemas/repos-api'
import { useComputerStore } from '@/services/computer-store'
import { useRepoStore } from '@/services/repo-store'
import { RepoCredentialField } from './repo-credential-field'
import { RepoSetupField } from './repo-setup-fields'
import { useRepoCredentials } from './use-repo-credentials'

function validateLocalPathFormat(value: string): string | null {
  return value.trim() ? null : '请输入本地路径'
}

export function RepoCreate() {
  const navigate = useNavigate()
  const { addRepo, repos } = useRepoStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const availableComputers = computers.filter((computer) => computer.deletedAt === null)
  const [computerId, setComputerId] = useState<number | null>(null)
  const [showComputerPicker, setShowComputerPicker] = useState(false)

  const [repoType, setRepoType] = useState<RepoType>('git')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [gitUrl, setGitUrl] = useState('')
  const [branch, setBranch] = useState('main')
  const [subdirectory, setSubdirectory] = useState('')
  const [localPath, setLocalPath] = useState('')
  const [allowInitScript, setAllowInitScript] = useState(false)
  const [initSource, setInitSource] = useState<'repo_file' | 'database'>('repo_file')
  const [initSh, setInitSh] = useState('')
  const [workdirCacheSource, setWorkdirCacheSource] = useState<'repo_file' | 'database'>(
    'repo_file',
  )
  const [workdirCacheJson, setWorkdirCacheJson] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  // 关联凭证（加载列表 / 多选 / 移除逻辑在 hook 内复用）
  const dsPicker = useRepoCredentials()

  const normalizedName = name.trim()
  const nameDuplicate = repos.some(
    (repo) => repo.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )

  function handleTypeChange(type: RepoType) {
    setError('')
    setRepoType(type)
    if (type === 'git') {
      setLocalPath('')
    } else if (type === 'local_path') {
      setGitUrl('')
      setSubdirectory('')
    } else {
      setGitUrl('')
      setLocalPath('')
      setSubdirectory('')
    }
  }

  function handleSave() {
    // 前置校验
    if (!normalizedName) {
      setError('请输入名称')
      return
    }
    if (nameDuplicate) {
      setError('该名称已存在')
      return
    }
    if (repoType === 'local_path') {
      if (!computerId) {
        setError('请选择 Computer')
        return
      }
      const pathErr = validateLocalPathFormat(localPath)
      if (pathErr) {
        setError(pathErr)
        return
      }
    }
    if (repoType === 'git' && !gitUrl.trim()) {
      setError('请输入 Git 仓库地址')
      return
    }
    setError('')
    setSaving(true)

    const base = {
      name: normalizedName,
      repoType,
      computerId,
      description: description || undefined,
      credentialIds: dsPicker.credentialIds,
    }

    addRepo(
      repoType === 'git'
        ? {
            ...base,
            gitUrl: gitUrl || undefined,
            branch: branch || undefined,
            subdirectory: subdirectory || null,
            allowInitScript,
            initSh: initSource === 'database' ? initSh : null,
            workdirCacheJson: workdirCacheSource === 'database' ? workdirCacheJson : null,
          }
        : repoType === 'local_path'
          ? {
              ...base,
              computerId,
              localPath: localPath.trim(),
            }
          : base,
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
    normalizedName &&
    !nameDuplicate &&
    !saving &&
    (repoType === 'empty' ||
      (repoType === 'git' && Boolean(gitUrl.trim())) ||
      (computerId !== null && !validateLocalPathFormat(localPath)))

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
                本地路径
              </button>
              <button
                type="button"
                onClick={() => handleTypeChange('empty')}
                className={`flex-1 flex items-center justify-center gap-1.5 py-2.5 px-3 rounded-lg text-sm font-medium transition-colors border ${
                  repoType === 'empty'
                    ? 'bg-primary text-primary-foreground border-primary'
                    : 'bg-card text-muted-foreground border-border hover:bg-accent'
                }`}
              >
                <FolderOpen size={15} />
                临时目录
              </button>
            </div>
          </FormField>

          <FormField label="名称" required>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：官方网站"
              autoComplete="off"
              error={nameDuplicate ? '该名称已存在' : undefined}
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

          <FormField label="Computer" required={repoType === 'local_path'}>
            <button
              type="button"
              className="w-full rounded-md border border-input px-3 py-2 text-left text-sm"
              onClick={() => setShowComputerPicker(true)}
            >
              {availableComputers.find((computer) => computer.id === computerId)?.name ||
                (repoType === 'local_path' ? '选择 Computer' : '选择 PR 操作 Computer（可选）')}
            </button>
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
                <div className="space-y-1">
                  <Input
                    type="text"
                    value={subdirectory}
                    onChange={(e) => setSubdirectory(e.target.value)}
                    placeholder="留空表示仓库根目录"
                  />
                  <p className="text-xs text-muted-foreground">
                    作为 Agent 的建议工作范围；Runtime 仍从仓库根目录启动。
                  </p>
                </div>
              </FormField>

              <FormField label="初始化脚本">
                <div className="flex items-center justify-between">
                  <div>
                    <p className="text-sm">允许执行 Repo setup（init/cache）</p>
                    <p className="text-xs text-muted-foreground">
                      开启后会执行所选来源的初始化脚本和 Workdir Cache 命令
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
              <RepoSetupField
                kind="init"
                label="init.sh 来源"
                filePath=".beecodeai/init.sh"
                source={initSource}
                value={initSh}
                onSourceChange={setInitSource}
                onValueChange={setInitSh}
              />
              <RepoSetupField
                kind="workdir-cache"
                label="Workdir Cache 来源"
                filePath=".beecodeai/workdir-cache.json"
                source={workdirCacheSource}
                value={workdirCacheJson}
                onSourceChange={setWorkdirCacheSource}
                onValueChange={setWorkdirCacheJson}
              />
            </>
          ) : repoType === 'local_path' ? (
            <FormField label="本地路径" required>
              <div className="flex items-center gap-2">
                <FolderOpen size={16} className="text-muted-foreground shrink-0" />
                <Input
                  type="text"
                  value={localPath}
                  onChange={(e) => {
                    setLocalPath(e.target.value)
                    setError('')
                  }}
                  placeholder="例如 C:\\work\\project 或 ~/my-project"
                  className="flex-1"
                  error={
                    localPath && validateLocalPathFormat(localPath)
                      ? validateLocalPathFormat(localPath)!
                      : undefined
                  }
                />
              </div>
            </FormField>
          ) : null}

          <RepoCredentialField picker={dsPicker} />
        </div>

        {repoType === 'git' ? (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            Agent 会把代码克隆到固定工作目录，并从仓库根目录启动。
          </p>
        ) : repoType === 'local_path' ? (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            Agent 从固定任务目录启动，需要操作代码时自行进入该路径。BeeCodeAI 不创建或清理该路径。
          </p>
        ) : (
          <p className="px-4 py-3 text-xs text-muted-foreground leading-relaxed">
            不准备代码库，Agent 直接在当前任务的临时工作目录中工作。
          </p>
        )}
      </div>

      <PickerModal
        visible={showComputerPicker}
        title="选择 Computer"
        items={availableComputers.map(
          (computer) =>
            ({
              id: computer.id,
              label: computer.name,
              subtitle: undefined,
            }) satisfies PickerItem,
        )}
        selectedId={computerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setComputerId(item.id)
        }}
        onClose={() => setShowComputerPicker(false)}
      />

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
