export const WINDOWS_TARGET = 'x86_64-pc-windows-msvc'
export const LINUX_TARGET = 'x86_64-unknown-linux-gnu'

/** Tauri externalBin sidecar filename for a Rust target triple. */
export function sidecarName(target) {
  return `beecodeai-${target}${target.includes('windows') ? '.exe' : ''}`
}

/** Target triple selected by each test-rust mode. */
export function targetForMode(mode, hostPlatform) {
  if (mode === 'compile-windows') {
    return WINDOWS_TARGET
  }
  if (mode === 'windows') {
    return hostPlatform === 'linux' ? LINUX_TARGET : WINDOWS_TARGET
  }
  throw new Error(`unknown mode: ${mode}`)
}
