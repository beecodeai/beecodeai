import { getTableColumns } from 'drizzle-orm'
import { computers } from './db/schema.js'

const columns = getTableColumns(computers)
const safe = { ...columns }
// PR1 的旧 computerToken 列只由一次性回填脚本读取；常规查询统一排除它。
delete (safe as { computerToken?: unknown }).computerToken
export const computerSafeColumns = safe as Omit<typeof columns, 'computerToken'>
