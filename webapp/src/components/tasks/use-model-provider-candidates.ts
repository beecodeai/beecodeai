import { useMemo } from 'react'
import { useOptionalAppRuntime } from '@/app/app-controller'
import type { PickerGroup } from '@/components/picker-modal'
import { useProviderStore } from '@/services/provider-store'

const MODEL_PROVIDER_PICKER_PREFIX = 'provider:'

export function modelProviderPickerId(id: number): string {
  return MODEL_PROVIDER_PICKER_PREFIX + String(id)
}

export function parseModelProviderPickerId(
  value: string | number | null | undefined,
): number | null {
  if (typeof value !== 'string' || !value.startsWith(MODEL_PROVIDER_PICKER_PREFIX)) return null
  const id = Number(value.slice(MODEL_PROVIDER_PICKER_PREFIX.length))
  return Number.isSafeInteger(id) && id > 0 ? id : null
}

/**
 * 「引用凭证」里的模型配置分组：始终放在所有凭证分组之后，只列本人的模型配置。
 * 模型配置不是凭证本身，选中后由服务端生成为任务临时凭证。
 */
export function useModelProviderCandidates(enabled: boolean): PickerGroup | null {
  const runtime = useOptionalAppRuntime()
  const currentUserId = runtime?.user?.id
  const providers = useProviderStore((state) => state.providers)
  const own = useMemo(
    () =>
      providers.filter(
        (provider) =>
          provider.ownerUserId === undefined ||
          currentUserId === undefined ||
          provider.ownerUserId === currentUserId,
      ),
    [providers, currentUserId],
  )
  return useMemo(() => {
    if (!enabled || own.length === 0) return null
    return {
      key: 'model-provider',
      title: '模型配置',
      defaultExpanded: true,
      items: own.map((provider) => ({
        id: modelProviderPickerId(provider.id),
        label: provider.name,
        keywords: provider.models.map((model) => model.id),
      })),
    }
  }, [enabled, own])
}
