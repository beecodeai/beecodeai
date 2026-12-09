//! WindowsDaemonService：安装/启停/状态/日志/卸载。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 724–888、979–1191 行，逐行搬移，未改行为。

import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { operationFailed } from '../runtime'
import { delay, describeOperationError, removeTempFile, writeTaskXmlFileDefault } from './runtime'
import { removeSharingRules } from './sharing-rules'
import { EMPTY_LOCAL_STATUS, registerStateFrom } from './status'
import { generateWindowsTaskXml, windowsTaskDefinition } from './task-definition'
import { decodeScheduledTaskOutput, sameWindowsTaskDefinition } from './task-parse'
import type {
  WindowsDaemonServiceDependencies,
  WindowsDaemonServiceResult,
  WindowsDaemonServiceStatus,
  WindowsTaskScriptOptions,
  WindowsTaskState,
} from './types'

export class WindowsDaemonService {
  constructor(private readonly dependencies: WindowsDaemonServiceDependencies) {}

  async install(
    options: { start?: boolean; waitForHealth?: boolean; enable?: boolean } = {},
  ): Promise<WindowsDaemonServiceResult> {
    await mkdir(this.dependencies.workingDirectory, { recursive: true })
    const task = await this.dependencies.readTask()
    const setting = (await this.dependencies.readRunAsAdmin?.()) ?? null
    const runAsAdmin = setting ?? task.definition?.runLevel.toLowerCase() === 'highest'
    // 迁移只写正向事实 true：缺设置 + 任务读不到时无法区分“没任务”和“读取失败”，
    // 写 false 会把一次瞬时失败永久固化成 Limited，静默降级已有 Highest 任务。
    if (setting === null && runAsAdmin && this.dependencies.writeRunAsAdmin) {
      await this.dependencies.writeRunAsAdmin(true)
    }
    const taskOptions: WindowsTaskScriptOptions = {
      executablePath: this.dependencies.executablePath,
      desktopExecutablePath: this.dependencies.desktopExecutablePath,
      workingDirectory: this.dependencies.workingDirectory,
      logPath: this.dependencies.logPath,
      taskName: this.dependencies.taskName,
      runLevel: runAsAdmin ? 'Highest' : 'Limited',
    }
    const definitionMatches =
      task.exists &&
      task.definition !== null &&
      sameWindowsTaskDefinition(
        windowsTaskDefinition(taskOptions),
        task.definition,
        process.env.USERNAME ?? '',
      )
    const taskRegistered = !task.exists || !definitionMatches
    if (taskRegistered) {
      // 先停再注册，避免对 Running task 强制写任务定义。
      if (task.exists) await this.stop()
      await this.registerTask(taskOptions, task.exists)
    }
    if (this.dependencies.writeDeploymentMarker) {
      await this.dependencies.writeDeploymentMarker()
    }
    if (options.start === false) {
      await this.stopIfInstalled()
      if (options.enable) {
        // 安装不启动，但有有效配置时保持任务启用：下一次登录 / 桌面端 daemon start 会拉起。
        await this.enableTask()
        return { service: this.dependencies.taskName, active: false, taskRegistered }
      }
      return { ...(await this.disable()), taskRegistered }
    }
    const result = await this.restart()
    if (options.waitForHealth !== false) await this.waitForHealth()
    return { ...result, taskRegistered }
  }

  /** 等待本机 daemon 健康（进程起来后仍可能短暂不可用）。 */
  async waitForHealth(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      if (await this.dependencies.readHealth()) return
      if (Date.now() >= deadline) break
      await delay(250)
    }
    throw operationFailed(
      `Windows daemon did not become healthy within ${Math.round(timeoutMs / 1000)} seconds`,
    )
  }

  async start(): Promise<WindowsDaemonServiceResult> {
    const result = await this.startTask()
    // schtasks /Run 只代表任务已提交；等本机健康且完成 Server 注册才算真正启动。
    await this.waitForReady()
    return result
  }

  /** 等待本机健康与 Server 注册收敛；与 macOS start 的语义一致。 */
  async waitForReady(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      const local = this.dependencies.readLocalStatus
        ? await this.dependencies.readLocalStatus()
        : null
      const health = local ? local.body !== null : await this.dependencies.readHealth()
      const registered = local
        ? local.body !== null && registerStateFrom(local.body) === 'registered'
        : this.dependencies.readRegistered
          ? await this.dependencies.readRegistered()
          : health
      if (health && registered) return
      if (Date.now() >= deadline) break
      await delay(250)
    }
    throw operationFailed(
      `Windows daemon did not become healthy and registered within ${Math.round(timeoutMs / 1000)} seconds`,
    )
  }

  async stop(): Promise<WindowsDaemonServiceResult> {
    // schtasks /End 对未运行任务返回非零，忽略；随后用 runtime pid 兜底 taskkill。
    await this.runBestEffort(['schtasks', '/End', '/TN', this.dependencies.taskName])
    // 禁用任务必须放在下面健康检查循环之前：循环的成功路径直接 return，写在后面只有超时才走得到。
    // 不禁用的话，周期触发会在停止后 1 分钟内把它拉回来，停止就不再是停止。
    // 任务可能不存在（未安装 / 刚 uninstall）：只有存在才禁用，不存在就静默跳过，
    // 否则在没装过的机器上 daemon stop 会直接报错。禁用失败则要暴露，不能留下一个还会被拉起的任务。
    const task = await this.dependencies.readTask()
    if (task.exists) await this.disable()
    await this.killRuntimeProcess()
    // 之后只等本地 HTTP 不可达（不再触发计划任务/进程扫描）。
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (!(await this.dependencies.readHealth())) {
        return { service: this.dependencies.taskName, active: false }
      }
      await delay(100)
    }
    throw operationFailed('Windows daemon did not stop within 10 seconds')
  }

  async disable(): Promise<WindowsDaemonServiceResult> {
    await this.runOrFail(
      ['schtasks', '/Change', '/TN', this.dependencies.taskName, '/DISABLE'],
      'schtasks /Change /DISABLE failed',
    )
    return { service: this.dependencies.taskName, active: false }
  }

  async restart(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    return this.startTask()
  }

  async uninstall(): Promise<WindowsDaemonServiceResult> {
    await this.stopIfInstalled()
    // 幂等：任务本就不存在时，卸载应当成功，而不是让 schtasks /Delete 的非零退出码失败。
    const existing = await this.dependencies.readTask()
    if (existing.exists) {
      await this.runOrFail(
        ['schtasks', '/Delete', '/TN', this.dependencies.taskName, '/F'],
        'schtasks /Delete failed',
      )
      // Delete 通常同步生效；任务态只在 Scheduler 滞后时才重试。
      let task = await this.dependencies.readTask()
      for (let attempt = 0; attempt < 20 && task.exists; attempt += 1) {
        await delay(100)
        task = await this.dependencies.readTask()
      }
      if (task.exists) {
        throw operationFailed('Windows daemon task did not unregister within 2 seconds')
      }
    }
    // 清掉本机服务端的局域网共享规则：桌面 App 被卸载后规则不能继续开着端口。
    await this.removeSharingRules()
    // 兜底进程清理：只按 runtime 文件的 pid 杀，不做安装目录进程枚举。
    await this.killRuntimeProcess()
    if (this.dependencies.removeDeploymentMarker) {
      await this.dependencies.removeDeploymentMarker()
    }
    return { service: this.dependencies.taskName, active: false }
  }

  /**
   * 卸载时清掉局域网共享规则（portproxy + 防火墙）。
   *
   * 侧车按部署隔离（sharing-<部署>.json），只读本部署那一份：同机另一个部署的共享不能被带走。
   * 侧车丢了也要清：按防火墙规则名 BeeCodeAI-<部署>-<端口> 找回实际端口。
   * 删规则失败留痕并保留侧车/选择文件，便于重试或手工清理。
   */
  /**
   * 卸载时清掉局域网共享规则（portproxy + 防火墙）。
   *
   * 实现搬到 sharing-rules.ts（只依赖 dependencies，不读实例状态）；这里保留方法名与调用点。
   */
  async removeSharingRules(): Promise<void> {
    await removeSharingRules(this.dependencies)
  }
  async status(options: { explicitPort?: number } = {}): Promise<WindowsDaemonServiceStatus> {
    const task = await this.dependencies.readTask()
    const localStatus = this.dependencies.readLocalStatus
      ? await this.dependencies.readLocalStatus(options.explicitPort)
      : EMPTY_LOCAL_STATUS
    const health = this.dependencies.readLocalStatus
      ? localStatus.body !== null
      : await this.dependencies.readHealth()
    const registered = this.dependencies.readLocalStatus
      ? registerStateFrom(localStatus.body) === 'registered'
      : this.dependencies.readRegistered
        ? await this.dependencies.readRegistered()
        : false
    // Running 只由本地 HTTP 健康决定；Disabled/Absent 优先，不解析 schtasks 本地化状态文本。
    const taskState: WindowsTaskState = !task.exists
      ? 'Absent'
      : !task.enabled
        ? 'Disabled'
        : health
          ? 'Running'
          : 'Ready'
    return {
      service: this.dependencies.taskName,
      active: taskState === 'Running' && health && registered,
      mode: 'scheduled-task',
      enabled: task.exists && task.enabled,
      taskState,
      health,
      registered,
      localStatus,
    }
  }

  async logs(lines = '50', follow = false): Promise<string> {
    const parsedLines = Number.parseInt(lines, 10)
    const lineCount = Number.isSafeInteger(parsedLines) && parsedLines > 0 ? parsedLines : 50
    if (follow) {
      if (!this.dependencies.followLogFile) {
        throw operationFailed('Windows log follow is unavailable in this service backend')
      }
      await this.dependencies.followLogFile(this.dependencies.logPath, lineCount)
      return ''
    }
    let text: string
    try {
      text = await readFile(this.dependencies.logPath, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
      throw error
    }
    const linesList = text.split(/\r?\n/)
    if (linesList.at(-1) === '') linesList.pop()
    const tail = linesList.slice(-lineCount)
    if (tail.length === 0) return ''
    return `${tail.join('\n')}\n`
  }

  private async stopIfInstalled(): Promise<void> {
    const task = await this.dependencies.readTask()
    if (task.exists) await this.stop()
  }

  /**
   * 启用计划任务，并清掉 .quit 退出标记。
   *
   * 为什么顺带清 .quit：启用任务等于“要它跑”，历史退出标记不该把它挡住。host 一起来
   * 看到 .quit 就立即退出，若不清就会变成“任务已启用 + 标记还在”——配上每分钟的周期
   * 触发，就是每分钟起一个立刻退出的 host，永久空转。
   *
   * 清理点有两处，找的时候别只看一处：
   *   1. CLI 侧只在这里（enableTask）；
   *   2. 客户端手动打开、非隐藏启动时（desktop 侧 manual_open_clears_quit_marker）。
   * 新增调用点前请确认语义同样是“要它跑”，否则会把用户的退出标记意外删掉。
   */
  private async enableTask(): Promise<void> {
    await rm(join(this.dependencies.workingDirectory, '.quit'), { force: true })
    await this.runOrFail(
      ['schtasks', '/Change', '/TN', this.dependencies.taskName, '/ENABLE'],
      'schtasks /Change /ENABLE failed',
    )
  }

  private async startTask(): Promise<WindowsDaemonServiceResult> {
    await this.enableTask()
    await this.runOrFail(
      ['schtasks', '/Run', '/TN', this.dependencies.taskName],
      'schtasks /Run failed',
    )
    return { service: this.dependencies.taskName, active: true }
  }

  /**
   * 生成 XML、写临时文件、schtasks /Create 后清理临时文件。
   *
   * `schtasks /Create /F` 覆盖已存在任务需要覆盖权限，而 Windows 只允许创建该任务的
   * logon session 修改它：跨会话（例如 SSH/CI 静默安装后用桌面 GUI 保存配置）会返回
   * 本地化的“拒绝访问”，原始 stderr 无上下文、用户无从下手。任务已存在时补上任务名与
   * 处置方式，让错误可操作。
   */
  private async registerTask(
    options: WindowsTaskScriptOptions,
    taskExisted: boolean,
  ): Promise<void> {
    const taskName = this.dependencies.taskName
    const xml = generateWindowsTaskXml(options)
    const writeTaskXml = this.dependencies.writeTaskXmlFile ?? writeTaskXmlFileDefault
    const path = await writeTaskXml(xml)
    // Windows 只允许创建该任务的 logon session 修改它：任务已存在时 /Create /F 会被拒绝。
    // 先导出旧定义 → 删除 → 重建；重建失败按旧定义回滚，回滚也失败则明确告知需要重装。
    let backupPath: string | null = null
    if (taskExisted) {
      try {
        backupPath = await this.exportTaskXml(taskName, writeTaskXml)
      } catch (error) {
        await removeTempFile(path)
        throw error
      }
    }
    // 已存在任务时先 /Delete 再 /Create，所以这里失败只可能是「删除后重建失败」，
    // 不能再提示「任务已存在，请先 /Delete」。
    const failureMessage =
      options.runLevel === 'Highest'
        ? '创建管理员计划任务需要管理员权限；请在控制面打开「以管理员权限运行」重试，或以管理员身份重新运行安装'
        : taskExisted
          ? `创建计划任务失败：已删除旧任务后无法重建“${taskName}”`
          : 'schtasks /Create failed'
    try {
      if (taskExisted) {
        await this.runOrFail(
          ['schtasks', '/Delete', '/TN', taskName, '/F'],
          `schtasks /Delete failed：无法删除已存在的计划任务“${taskName}”，请以管理员身份或在该任务所属会话重试`,
        )
      }
      try {
        await this.runOrFail(
          ['schtasks', '/Create', '/TN', taskName, '/XML', path, '/F'],
          failureMessage,
        )
      } catch (createError) {
        if (backupPath === null) throw createError
        const original = describeOperationError(createError)
        let restored = false
        try {
          await this.runOrFail(
            ['schtasks', '/Create', '/TN', taskName, '/XML', backupPath, '/F'],
            'schtasks /Create rollback failed',
          )
          restored = true
        } catch {
          restored = false
        }
        throw operationFailed(
          restored
            ? `${original}；已回滚到原来的任务定义`
            : `${original}；旧任务定义已被删除且回滚失败，需要重新安装`,
        )
      }
    } finally {
      await removeTempFile(path)
      if (backupPath !== null) await removeTempFile(backupPath)
    }
  }

  /** 导出已存在任务的完整 XML（备份用）：/Query /XML 的字节能被 decodeScheduledTaskOutput 正确解码。 */
  private async exportTaskXml(
    taskName: string,
    writeTaskXml: (xml: string) => Promise<string>,
  ): Promise<string> {
    const result = await this.dependencies.runCommand([
      'schtasks',
      '/Query',
      '/TN',
      taskName,
      '/XML',
    ])
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim()
      throw operationFailed(
        detail
          ? `schtasks /Query failed：导出已存在任务定义失败: ${detail}`
          : 'schtasks /Query failed：导出已存在任务定义失败',
      )
    }
    const xml = decodeScheduledTaskOutput(result.stdout)
    if (xml.trim().length === 0) {
      throw operationFailed('schtasks /Query failed：已存在任务的定义为空')
    }
    return writeTaskXml(xml)
  }

  /** 按 runtime 文件的 pid 杀进程树；缺失/失败都不抛错。 */
  private async killRuntimeProcess(): Promise<void> {
    const pid = this.dependencies.readRuntimeState()?.pid
    if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return
    await this.runBestEffort(['taskkill', '/PID', String(pid), '/T', '/F'])
  }

  private async runOrFail(argv: string[], failureMessage: string): Promise<void> {
    const result = await this.dependencies.runCommand(argv)
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim()
      throw operationFailed(detail ? `${failureMessage}: ${detail}` : failureMessage)
    }
  }

  private async runBestEffort(argv: string[]): Promise<void> {
    try {
      await this.dependencies.runCommand(argv)
    } catch {
      // best-effort：spawn/退出码失败都不影响调用方结果。
    }
  }
}
