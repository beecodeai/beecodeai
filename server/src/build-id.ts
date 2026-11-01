declare const __BEECODEAI_BUILD_ID__: string | undefined

export const buildId: string | undefined =
  typeof __BEECODEAI_BUILD_ID__ === 'undefined' ? undefined : __BEECODEAI_BUILD_ID__
