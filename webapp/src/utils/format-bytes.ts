/**
 * 文件大小与字节量的统一展示：1024 进制，标签按 IEC 标准写 KiB / MiB / GiB。
 *
 * 进制与 Windows、安卓文件管理器一致（同一个文件数字对得上），标签用标准写法：
 * 用 MB 表示 2^20 会让「界面写 10 MB、报错写 10 MiB」说的是同一个上限。
 * 附件卡、上传卡、资源页、性能页、诊断日志、备份、凭证文件都走这一份。
 */
const UNITS = ['B', 'KiB', 'MiB', 'GiB'] as const

/** 字节 → 人类可读：小于 1 KiB 给精确字节，其余保留一位小数。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024
    unit += 1
  }
  if (unit === 0) return `${Math.round(value)} B`
  return `${value.toFixed(1)} ${UNITS[unit]}`
}

/** 字节/秒 → 人类可读速率，单位与 formatBytes 同一套。 */
export function formatBps(bps: number): string {
  return `${formatBytes(bps)}/s`
}
