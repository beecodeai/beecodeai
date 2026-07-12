/**
 * 代码库关联数据源的选中状态与 Picker 逻辑（create/detail 复用）。
 *
 * 只管理「已关联哪些数据源」的前端状态 + 加载可选列表，不涉及表单提交；
 * 提交时由父页面读取 dataSourceIds 拼入 repo 保存参数。
 */

import { useEffect, useState } from 'react'
import type { PickerItem } from '@/components/picker-modal'
import type { DataSourceResponse } from '@/lib/sdk/modules/data-source.js'
import { getClient } from '@/services/agent-client'

export interface SelectedDataSource {
  id: string
  name: string
  description: string
}

export function useRepoDataSources(initialIds: string[] = []) {
  const [dataSourceIds, setDataSourceIds] = useState<string[]>(initialIds)
  const [dataSources, setDataSources] = useState<DataSourceResponse[]>([])
  const [pickerOpen, setPickerOpen] = useState(false)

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

  const selectedDataSources: SelectedDataSource[] = dataSourceIds.map((id) => {
    const ds = dataSources.find((d) => d.id === id)
    return { id, name: ds?.name ?? id, description: ds?.description ?? '' }
  })

  const pickerItems: PickerItem[] = dataSources.map((ds) => ({
    id: ds.id,
    label: ds.name,
    subtitle: ds.description || undefined,
  }))

  const toggle = (item: PickerItem) => {
    setDataSourceIds((prev) =>
      prev.includes(item.id) ? prev.filter((x) => x !== item.id) : [...prev, item.id],
    )
  }

  const remove = (id: string) => {
    setDataSourceIds((prev) => prev.filter((x) => x !== id))
  }

  return {
    dataSourceIds,
    setDataSourceIds,
    selectedDataSources,
    pickerItems,
    pickerOpen,
    setPickerOpen,
    toggle,
    remove,
  }
}

/** 顺序敏感地比较两个字符串数组是否相等，用于判断表单是否有改动 */
export function sameArray(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}
