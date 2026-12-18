/**
 * 首跑引擎行：daemon runtimeInfo 的展示模型与派生文案。
 *
 * 纯数据与派生，不含 React；列表、详情弹层、排序都从这里取同一份判断，
 * 避免「已配置 / 已登录 / 已安装」在几处各写一遍。
 */
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { EngineCredential, RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { ModelApi } from '@/lib/schemas/provider-api'

export type EngineRow = {
  type: string
  label: string
  installed: boolean
  installing: boolean
  credential: EngineCredential | null
  /** 只在 CodeBuddy 可用时下发；已登录即可直接用内置模型。 */
  login: RuntimeInfo['login']
  /** daemon 的不可用原因；只在内置引擎错误态展示。 */
  reason: string | null
}

export function isLoggedIn(row: EngineRow): boolean {
  return row.credential?.state === 'logged-in' || row.login?.state === 'logged-in'
}

export function toEngineRow(item: RuntimeInfo): EngineRow {
  return {
    type: item.type,
    label: getRuntimeLabel(item.type),
    installed: item.availability === 'available',
    installing: Boolean(item.installing),
    credential: item.credential ?? null,
    login: item.login,
    reason: item.unavailableReason ?? item.error ?? null,
  }
}

export function sortEngineRows(rows: EngineRow[]): EngineRow[] {
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => engineRank(a.row) - engineRank(b.row) || a.index - b.index)
    .map(({ row }) => row)
}

/**
 * 状态分档：已配置 → 已登录 → 已安装 → 待安装。
 * 同档内保持接口返回顺序（引擎列表 / Agent 配置页下拉用的是同一份顺序），
 * 所以这里不写引擎名次——写了就会和下拉框对不上。
 */
function engineRank(row: EngineRow): number {
  if (row.credential?.state === 'configured') return 0
  if (isLoggedIn(row)) return 1
  return row.installed ? 2 : 3
}

type SheetDetail = {
  modelId: string
  source: string
  modelApi: ModelApi
  baseUrl: string | null
}

export type SheetState = {
  row: EngineRow
  detail: SheetDetail
  fromConfig: boolean
  /** CodeBuddy 未登录：只显示账号状态与登录/配置入口。 */
  loginMode?: boolean
}

export function stateLabel(row: EngineRow): string {
  if (row.credential?.state === 'configured') return '已配置'
  if (isLoggedIn(row)) return '已登录'
  return row.installed ? '已安装' : '待安装'
}

export function subtitle(row: EngineRow): string {
  if (row.credential?.state === 'configured' || row.credential?.state === 'logged-in') {
    return row.credential.modelId || '默认模型'
  }
  if (row.login?.state === 'logged-in') return '默认模型'
  if (row.installed && (row.type === 'codebuddy' || row.type === 'antigravity')) {
    return '选它后登录或填 Key'
  }
  return row.installed ? '选它后填 Key' : '选它后自动安装'
}

export function sheetSource(row: EngineRow): string {
  return isLoggedIn(row) ? row.label + ' 登录' : row.label + ' 配置里的 Key'
}
