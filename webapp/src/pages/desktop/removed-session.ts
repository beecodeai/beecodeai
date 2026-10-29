const REMOVED_KEY = 'beecodeai.desktop.removed'

function storage(): Storage | null {
  try {
    return window.sessionStorage
  } catch {
    return null
  }
}

/** 本次应用会话是否已经看到「这台电脑被移除」；只存事实，不存展开状态。 */
export function readRemovedInSession(): boolean {
  return storage()?.getItem(REMOVED_KEY) === '1'
}

export function markRemovedInSession(): void {
  storage()?.setItem(REMOVED_KEY, '1')
}

export function clearRemovedInSession(): void {
  storage()?.removeItem(REMOVED_KEY)
}
