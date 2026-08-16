// Bun + Vitest omits Zod's synthetic `z` namespace export; rebuild it from the canonical v4 exports.
import * as z from 'zod/v4'

export * from 'zod/v4'
export { z }
export default z
