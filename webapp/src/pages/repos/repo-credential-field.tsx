/**
 * 代码库「关联凭证」表单字段 + Picker（create/detail 复用）。
 *
 * 仅渲染 name/description，不渲染任何密钥（env_text）。
 * 凭证选中状态由 useRepoCredentials 的返回值驱动。
 */

import { Database, X } from 'lucide-react'
import { PickerModal } from '@/components/picker-modal'
import { FormField } from '@/components/ui'
import type { useRepoCredentials } from './use-repo-credentials'

export function RepoCredentialField({ picker }: { picker: ReturnType<typeof useRepoCredentials> }) {
  const {
    credentialIds,
    selectedCredentials,
    pickerItems,
    pickerOpen,
    setPickerOpen,
    toggle,
    remove,
  } = picker

  return (
    <>
      <FormField label="关联凭证">
        <div className="flex flex-col gap-2">
          <button
            type="button"
            onClick={() => setPickerOpen(true)}
            className="inline-flex items-center gap-1.5 self-start px-3 py-1.5 rounded-full text-[13px] font-medium bg-[#F5F5F5] text-[#333] hover:bg-[#EDEDED] active:scale-95 transition-all"
          >
            <Database size={13} />
            关联凭证
          </button>

          {selectedCredentials.length > 0 ? (
            <div className="flex flex-col gap-2">
              {selectedCredentials.map((ds) => (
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
                    onClick={() => remove(ds.id)}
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
              未关联。关联后，该代码库的任务可直接使用这些凭证，无需重复添加。
            </p>
          )}
        </div>
      </FormField>

      <PickerModal
        visible={pickerOpen}
        title="关联凭证"
        items={pickerItems}
        mode="multi"
        selectedIds={credentialIds}
        onToggle={toggle}
        onClose={() => setPickerOpen(false)}
        emptyText="暂无凭证"
      />
    </>
  )
}
