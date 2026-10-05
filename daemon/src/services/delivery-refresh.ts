import { extractMentionedCredentialIds } from '../utils/markdown-mentions'

export interface DeliveryRefreshEvent {
  authorType: string
  content?: string | undefined
}

/**
 * metadata-only 刷新要新查的凭证 id：
 * - 只认 human 作者事件的内容（Agent 的 @ 不触发刷新）；
 * - 只取既不在现有 catalog、也不在「已查过」集合的 id；
 * - 多事件/同事件重复的 id 只取一次（按出现顺序）。
 */
export function selectCredentialIdsToRefresh(input: {
  events: ReadonlyArray<DeliveryRefreshEvent>
  knownCredentialIds: { has(value: number): boolean }
  checkedCredentialIds: { has(value: number): boolean }
}): number[] {
  const ids = new Set<number>()
  for (const event of input.events) {
    if (event.authorType !== 'human' || typeof event.content !== 'string') continue
    for (const id of extractMentionedCredentialIds(event.content)) ids.add(id)
  }
  return [...ids].filter(
    (id) => !input.knownCredentialIds.has(id) && !input.checkedCredentialIds.has(id),
  )
}
