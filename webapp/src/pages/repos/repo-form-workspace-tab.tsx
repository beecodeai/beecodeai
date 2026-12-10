/**
 * 编辑态「工作区」Tab：工作子目录、初始化脚本、init.sh 与工作目录缓存来源。
 *
 * 表单字段状态由 form.tsx 持有（切换 Tab 不丢未保存编辑），本组件只负责渲染与提交。
 */
import { toast } from 'sonner'
import { FormCard, FormField, Input, Switch } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { type RepoConfig, useRepoStore } from '@/services/repo-store'
import { CardDivider, SaveBlock } from './repo-form-shared'
import { RepoSetupField } from './repo-setup-fields'

type SetupSource = 'repo_file' | 'database'

interface RepoFormWorkspaceTabProps {
  repoId: number
  subdirectory: string
  onSubdirectoryChange: (value: string) => void
  allowInitScript: boolean
  onAllowInitScriptChange: (value: boolean) => void
  initSource: SetupSource
  onInitSourceChange: (value: SetupSource) => void
  initSh: string
  onInitShChange: (value: string) => void
  workdirCacheSource: SetupSource
  onWorkdirCacheSourceChange: (value: SetupSource) => void
  workdirCacheJson: string
  onWorkdirCacheJsonChange: (value: string) => void
  error: string
  saving: boolean
  dirty: boolean
  onSavingChange: (saving: boolean) => void
  onErrorChange: (error: string) => void
  onSynced: (next: RepoConfig | undefined) => void
}

export function RepoFormWorkspaceTab({
  repoId,
  subdirectory,
  onSubdirectoryChange,
  allowInitScript,
  onAllowInitScriptChange,
  initSource,
  onInitSourceChange,
  initSh,
  onInitShChange,
  workdirCacheSource,
  onWorkdirCacheSourceChange,
  workdirCacheJson,
  onWorkdirCacheJsonChange,
  error,
  saving,
  dirty,
  onSavingChange,
  onErrorChange,
  onSynced,
}: RepoFormWorkspaceTabProps) {
  const updateRepo = useRepoStore((state) => state.updateRepo)

  function submitWorkspace() {
    onSavingChange(true)
    onErrorChange('')
    updateRepo(repoId, {
      subdirectory: subdirectory || null,
      allowInitScript,
      initSh: initSource === 'database' ? initSh : null,
      workdirCacheJson: workdirCacheSource === 'database' ? workdirCacheJson : null,
    })
      .then(() => {
        onSynced(useRepoStore.getState().getRepo(repoId))
        toast.success('保存成功')
      })
      .catch((e) => {
        onErrorChange(errorText(e))
      })
      .finally(() => {
        onSavingChange(false)
      })
  }

  return (
    <FormCard className="mt-4">
      <FormField label="工作子目录">
        <div className="space-y-1">
          <Input
            type="text"
            value={subdirectory}
            onChange={(e) => onSubdirectoryChange(e.target.value)}
            placeholder="留空表示仓库根目录"
          />
          <p className="text-xs text-muted-foreground/60">智能体的建议工作范围。</p>
        </div>
      </FormField>
      <CardDivider />
      <FormField label="初始化脚本">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm">允许执行代码库初始化（init/cache）</p>
            <p className="mt-1 text-xs text-muted-foreground/60">
              开启后会执行所选来源的初始化脚本和工作目录缓存命令：Linux 与 macOS 执行，Windows
              只拉取源码
            </p>
          </div>
          <Switch checked={allowInitScript} onCheckedChange={onAllowInitScriptChange} />
        </div>
      </FormField>
      <CardDivider />
      <RepoSetupField
        kind="init"
        label="init.sh 来源"
        filePath=".beecodeai/init.sh"
        source={initSource}
        value={initSh}
        onSourceChange={onInitSourceChange}
        onValueChange={onInitShChange}
      />
      <CardDivider />
      <RepoSetupField
        kind="workdir-cache"
        label="工作目录缓存来源"
        filePath=".beecodeai/workdir-cache.json"
        source={workdirCacheSource}
        value={workdirCacheJson}
        onSourceChange={onWorkdirCacheSourceChange}
        onValueChange={onWorkdirCacheJsonChange}
      />
      <SaveBlock
        error={error}
        saving={saving}
        disabled={!dirty || saving}
        onClick={submitWorkspace}
      />
    </FormCard>
  )
}
