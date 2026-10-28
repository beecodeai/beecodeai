import type { StateStorage } from 'zustand/middleware'

/**
 * 草稿 localStorage 适配器：写失败不抛、日志按失败周期去重。
 *
 * localStorage 在配额满 / 隐私模式下会抛错，persist 不会捕获 setItem 异常；
 * 同一失败周期只记第一条 warn，恢复时补一条带次数的 info。
 * 每个 store 创建自己的实例，失败计数互不影响。
 */
export function createDraftStorage(label: string): StateStorage {
  let failedWrites = 0

  return {
    getItem: (name) => {
      try {
        return localStorage.getItem(name)
      } catch (error) {
        console.warn(`[${label}] 读取失败`, error)
        return null
      }
    },
    setItem: (name, value) => {
      try {
        localStorage.setItem(name, value)
        if (failedWrites > 0) {
          console.info(`[${label}] 草稿写入恢复，期间失败 ${failedWrites} 次`)
          failedWrites = 0
        }
      } catch (error) {
        if (failedWrites > 0) {
          failedWrites += 1
          return
        }
        failedWrites = 1
        console.warn(`[${label}] 草稿写入失败；本轮只记这一条，之后静默计数`, error)
      }
    },
    removeItem: (name) => {
      try {
        localStorage.removeItem(name)
      } catch (error) {
        console.warn(`[${label}] 删除失败`, error)
      }
    },
  }
}
