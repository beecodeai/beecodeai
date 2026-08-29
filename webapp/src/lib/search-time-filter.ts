export type SearchTimeFilter =
  | { kind: 'all'; label: '不限时间' }
  | {
      kind: 'last7' | 'last30' | 'custom'
      label: string
      createdAtFrom: number
      createdAtTo: number
    }

export const ALL_TIME_FILTER: SearchTimeFilter = { kind: 'all', label: '不限时间' }

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

function endOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime() - 1
}

export function presetTimeFilter(
  kind: 'last7' | 'last30',
  now: Date = new Date(),
): SearchTimeFilter {
  const days = kind === 'last7' ? 7 : 30
  const firstDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1)
  return {
    kind,
    label: kind === 'last7' ? '近 7 天' : '近 30 天',
    createdAtFrom: startOfLocalDay(firstDay),
    createdAtTo: endOfLocalDay(now),
  }
}

export function customTimeFilter(from: Date, to: Date): SearchTimeFilter {
  const first = from.getTime() <= to.getTime() ? from : to
  const last = from.getTime() <= to.getTime() ? to : from
  return {
    kind: 'custom',
    label: formatSearchDateRange(first, last),
    createdAtFrom: startOfLocalDay(first),
    createdAtTo: endOfLocalDay(last),
  }
}

export function formatSearchDateRange(from: Date, to: Date): string {
  const fromYear = from.getFullYear()
  const fromMonth = from.getMonth() + 1
  const fromDay = from.getDate()
  const toYear = to.getFullYear()
  const toMonth = to.getMonth() + 1
  const toDay = to.getDate()
  if (fromYear === toYear && fromMonth === toMonth && fromDay === toDay)
    return `${fromYear}/${fromMonth}/${fromDay}`
  if (fromYear === toYear && fromMonth === toMonth)
    return `${fromYear}/${fromMonth}/${fromDay}–${toDay}`
  if (fromYear === toYear) return `${fromYear}/${fromMonth}/${fromDay}–${toMonth}/${toDay}`
  return `${fromYear}/${fromMonth}/${fromDay}–${toYear}/${toMonth}/${toDay}`
}
