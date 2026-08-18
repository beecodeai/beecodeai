/**
 * 代码库关联凭证的选中状态与 Picker 逻辑（create/detail 复用）。
 *
 * 只管理「已关联哪些凭证」的前端状态 + 加载可选列表，不涉及表单提交；
 * 提交时由父页面读取 credentialIds 拼入 repo 保存参数。
 */

import { useEffect, useState } from 'react'
import type { PickerItem } from '@/components/picker-modal'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'

export interface SelectedCredential {
  id: number
  name: string
  description: string
}

export function useRepoCredentials(initialIds: number[] = []) {
  const [credentialIds, setCredentialIds] = useState<number[]>(initialIds)
  const [credentials, setCredentials] = useState<CredentialSummary[]>([])
  const [pickerOpen, setPickerOpen] = useState(false)

  useEffect(() => {
    const client = getClient()
    if (!client) return
    client.credential
      .list()
      .then(setCredentials)
      .catch(() => {
        // 忽略错误
      })
  }, [])

  const selectedCredentials: SelectedCredential[] = credentialIds.map((id) => {
    const ds = credentials.find((d) => d.id === id)
    return { id, name: ds?.name ?? '已删除 Credential', description: ds?.description ?? '' }
  })

  const pickerItems: PickerItem[] = credentials.map((ds) => ({
    id: ds.id,
    label: ds.name,
    subtitle: ds.description || undefined,
  }))

  const toggle = (item: PickerItem) => {
    if (typeof item.id !== 'number') return
    const id = item.id
    setCredentialIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const remove = (id: number) => {
    setCredentialIds((prev) => prev.filter((x) => x !== id))
  }

  return {
    credentialIds,
    setCredentialIds,
    selectedCredentials,
    pickerItems,
    pickerOpen,
    setPickerOpen,
    toggle,
    remove,
  }
}

/** 顺序敏感地比较两个数字数组是否相等，用于判断表单是否有改动 */
export function sameArray(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}
