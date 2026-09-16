/**
 * 代码库详情「该代码库的凭证」字段：列出归属该 Repo 的凭证，并切换「任务启动时自动带上」。
 *
 * 凭证归属与开关都在凭证侧维护（见凭证创建/编辑页）；本组件只做展示与调用 `credential/update`。
 */

import { FormField, Switch } from '@/components/ui'
import type { useRepoOwnedCredentials } from './use-repo-credentials'

export function RepoCredentialField({
  state,
}: {
  state: ReturnType<typeof useRepoOwnedCredentials>
}) {
  const { owned, loading, error, toggleAutoMaterialize } = state

  return (
    <FormField label="该代码库的凭证">
      <div className="flex flex-col gap-2">
        {loading ? (
          <p className="text-xs text-muted-foreground">加载中…</p>
        ) : error ? (
          <p className="text-xs text-destructive">{error}</p>
        ) : owned.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            该代码库还没有凭证。到「凭证」页新建时选择归属本代码库。
          </p>
        ) : (
          owned.map((credential) => (
            <div
              key={credential.id}
              className="flex items-center gap-3 rounded-lg bg-muted/40 px-3 py-2"
            >
              <div className="flex-1 min-w-0">
                <div className="text-sm text-foreground truncate">{credential.name}</div>
                {credential.description && (
                  <div className="text-xs text-muted-foreground mt-0.5 line-clamp-2">
                    {credential.description}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="text-xs text-muted-foreground">任务启动时自动带上</span>
                <Switch
                  checked={credential.autoMaterialize}
                  onCheckedChange={(checked) => void toggleAutoMaterialize(credential.id, checked)}
                />
              </div>
            </div>
          ))
        )}
      </div>
    </FormField>
  )
}
