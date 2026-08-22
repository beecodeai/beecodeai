const PREFIX = 'mention://workfile/'
const REF = /^([1-9]\d*)\/([1-9]\d*)\.([a-z0-9]{1,10})$/

export function workfileRelativePath(value: string): string {
  const relative = value.startsWith(PREFIX) ? value.slice(PREFIX.length) : value
  if (!REF.test(relative)) throw new Error('Workfile 引用格式无效')
  return relative
}

export function workfileDownloadPath(value: string): string {
  return `/api/workfile/${workfileRelativePath(value)}`
}
