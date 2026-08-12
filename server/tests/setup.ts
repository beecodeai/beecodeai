import { beforeEach } from 'vitest'

beforeEach(() => {
  process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED = 'false'
})
