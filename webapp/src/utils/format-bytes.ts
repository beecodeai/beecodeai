/**
 * 文件大小的统一展示格式。
 *
 * 输入区附件卡、图片上传确认、大文件上传卡/抽屉共用这一份，
 * 避免同一份大小在不同入口显示成不同精度。
 * - < 1 MiB：KB（向上取整，0 显示 0 KB；和旧附件卡一致）
 * - < 1 GiB：MB，保留一位小数
 * - ≥ 1 GiB：GB，保留一位小数
 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.ceil(bytes / 1024)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}
