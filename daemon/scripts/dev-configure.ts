import { join } from 'node:path'
import {
  parseComputerConfig,
  writeComputerConfigAtomic,
} from '../install-support/config-contract.mjs'
import { getBeecodeaiDir, getEnv } from '../src/env-config'

function usage(): never {
  throw new Error(
    'Usage: npm run dev:configure -- --computer-id <positive-id> --server-url <http(s)-origin>',
  )
}

function readOption(args: string[], name: string): string {
  const index = args.indexOf(name)
  if (index < 0 || index + 1 >= args.length || args[index + 1]?.startsWith('--')) usage()
  return args[index + 1] as string
}

async function main(): Promise<void> {
  if (getEnv() !== 'dev') throw new Error('dev:configure requires BEECODEAI_ENV=dev')
  const args = process.argv.slice(2)
  if (
    args.length !== 4 ||
    args.filter((arg) => arg === '--computer-id' || arg === '--server-url').length !== 2
  ) {
    usage()
  }
  const config = parseComputerConfig({
    computerId: Number(readOption(args, '--computer-id')),
    serverUrl: readOption(args, '--server-url'),
  })
  const dataRoot = getBeecodeaiDir()
  await writeComputerConfigAtomic(join(dataRoot, 'daemon-config.json'), config)
  console.log(`Computer 配置已写入: ${join(dataRoot, 'daemon-config.json')}`)
}

await main()
