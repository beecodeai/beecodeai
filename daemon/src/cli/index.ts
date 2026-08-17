#!/usr/bin/env node
/**
 * beecodeai CLI 入口
 *
 * CLI 和 daemon 是一体的，同一个可执行文件。
 * - 无参数或 `daemon run` → 启动 daemon 服务
 * - 其他子命令 → 通过 HTTP API 与本地 daemon 通信
 *
 * CLI 定位为 Agent 专用工具：写命令（task create/close/update...、comment create）
 * 调用时通过 requireAgentId/requireTaskId 按需读取 session context 身份。
 * 读命令不要求 agent 身份。
 */

import { Command, Option } from 'commander'
import { buildId } from '../build-id'
import { initializeSessionContext } from '../session-context'
import { registerAgentCommands } from './commands/agent'
import { registerCollectionCommands } from './commands/collection'
import { registerCommentCommands } from './commands/comment'
import { registerConfigCommands } from './commands/config'
import { registerCredentialCommands } from './commands/credential'
import { registerDaemonCommands } from './commands/daemon'
import { registerHeavyCommands } from './commands/heavy'
import { registerInternalCommands, runGuardAliasTool } from './commands/internal'
import { registerMemoryCommands } from './commands/memory'
import { registerModelProviderCommands } from './commands/model-provider'
import { registerPullRequestCommands } from './commands/pr'
import { registerRepoCommands } from './commands/repo'
import { registerRuntimeCommands } from './commands/runtime'
import { registerSessionCommands } from './commands/session'
import { registerTaskCommands } from './commands/task'
import { registerAttachmentCommands } from './commands/upload'
import { registerUsageCommand } from './commands/usage'
import { resolveGuardAliasInvocation } from './guard-alias'
import { setGlobalOpts } from './shared'

const program = new Command()

program
  .name('beecodeai')
  .description('Beecodeai - AI 编程助手 CLI 工具')
  .version(buildId ?? '开发构建')

// 全局选项
program.option('--json', '输出 JSON 格式（便于脚本解析）')
program.addOption(new Option('--session-context <value>').hideHelp())

// 注册子命令组
registerDaemonCommands(program)
registerRepoCommands(program)
registerTaskCommands(program)
registerCommentCommands(program)
registerPullRequestCommands(program)
registerAgentCommands(program)
registerSessionCommands(program)
registerAttachmentCommands(program)
registerConfigCommands(program)
registerCredentialCommands(program)
registerHeavyCommands(program)
registerModelProviderCommands(program)
registerMemoryCommands(program)
registerCollectionCommands(program)
registerRuntimeCommands(program)
registerUsageCommand(program)
registerInternalCommands(program)

// 默认行为：无参数时启动 daemon
program.action(async () => {
  await import('../index.js')
})

// 解析前设置全局选项
program.hook('preAction', (thisCommand) => {
  const opts = thisCommand.optsWithGlobals()
  initializeSessionContext(opts.sessionContext as string | undefined)
  setGlobalOpts(opts)
})

const invocation = resolveGuardAliasInvocation(process.argv, process.argv0)
const execution =
  invocation.kind === 'tool'
    ? (() => {
        initializeSessionContext(invocation.context)
        return runGuardAliasTool(invocation.tool, invocation.argv, invocation.wrappersDir)
      })()
    : program.parseAsync(invocation.argv)

execution.catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
