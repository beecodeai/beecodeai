#!/usr/bin/env node
/**
 * beecodeai CLI 入口
 *
 * CLI 和 daemon 是一体的，同一个可执行文件。
 * - 无参数或 `daemon run` → 启动 daemon 服务
 * - 其他子命令 → 通过 HTTP API 与本地 daemon 通信
 *
 * CLI 定位为 Agent 专用工具：所有业务命令（agent/task/comment/repo/upload/config）
 * 都要求设置 BEECODEAI_AGENT_ID 环境变量，daemon 运维子命令豁免。
 */

import { Command } from 'commander'
import { registerAgentCommands } from './commands/agent.js'
import { registerCommentCommands } from './commands/comment.js'
import { registerConfigCommands } from './commands/config.js'
import { registerDaemonCommands } from './commands/daemon.js'
import { registerRepoCommands } from './commands/repo.js'
import { registerStageCommands } from './commands/stage.js'
import { registerTaskCommands } from './commands/task.js'
import { registerUploadCommands } from './commands/upload.js'
import { assertAgentId, isDaemonOpsCommand, setGlobalOpts } from './shared.js'

const program = new Command()

program.name('beecodeai').description('Beecodeai - AI 编程助手 CLI 工具').version('0.1.0')

// 全局选项
program.option('--json', '输出 JSON 格式（便于脚本解析）')

// 注册子命令组
registerDaemonCommands(program)
registerRepoCommands(program)
registerTaskCommands(program)
registerCommentCommands(program)
registerAgentCommands(program)
registerStageCommands(program)
registerUploadCommands(program)
registerConfigCommands(program)

// 默认行为：无参数时启动 daemon
program.action(() => {
  import('../index.js')
})

// 解析前设置全局选项 + 校验 agent 身份（daemon 运维子命令豁免）
program.hook('preAction', (thisCommand, actionCommand) => {
  const root = thisCommand.parent ?? thisCommand
  setGlobalOpts(root.opts())
  // actionCommand 是真正触发 action 的叶子命令（如 'status' under 'daemon'）
  const parentName = actionCommand.parent?.name()
  const commandPath = parentName ? `${parentName} ${actionCommand.name()}` : actionCommand.name()
  if (!isDaemonOpsCommand(commandPath)) {
    assertAgentId()
  }
})

program.parse()
