declare module 'cross-spawn' {
  import { type SpawnOptions } from 'node:child_process'

  interface CrossSpawn {
    (
      command: string,
      args?: readonly string[],
      options?: SpawnOptions,
    ): import('node:child_process').ChildProcess

    spawn: CrossSpawn
    sync: (
      command: string,
      args?: readonly string[],
      options?: SpawnOptions,
    ) => import('node:child_process').SpawnSyncReturns<Buffer>
  }

  const spawn: CrossSpawn
  export = spawn
}
