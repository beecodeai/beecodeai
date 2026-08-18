export interface WindowsServiceResult {
  service: 'unavailable'
  message: string
}

export interface WindowsServiceStatus {
  service: 'unavailable'
  active: boolean
  mode: 'foreground'
}

export class WindowsDaemonService {
  constructor(private readonly foregroundReachable: () => Promise<boolean>) {}

  install(): Promise<WindowsServiceResult> {
    return this.unavailable('Windows 不安装系统服务；请使用 beecodeai daemon run 前台运行。')
  }

  start(): Promise<WindowsServiceResult> {
    return this.unavailable('Windows 不提供系统服务启动；请使用 beecodeai daemon run。')
  }

  stop(): Promise<WindowsServiceResult> {
    return this.unavailable('Windows 不提供系统服务停止；请结束前台 Daemon 进程。')
  }

  restart(): Promise<WindowsServiceResult> {
    return this.unavailable('Windows 不提供系统服务重启；请重新启动前台 Daemon 进程。')
  }

  uninstall(): Promise<WindowsServiceResult> {
    return this.unavailable('Windows 当前没有可卸载的系统服务。')
  }

  async status(): Promise<WindowsServiceStatus> {
    return {
      service: 'unavailable',
      active: await this.foregroundReachable(),
      mode: 'foreground',
    }
  }

  logs(): Promise<WindowsServiceResult> {
    return this.unavailable('Windows 前台 Daemon 日志输出到 stdout/stderr。')
  }

  private async unavailable(message: string): Promise<WindowsServiceResult> {
    return { service: 'unavailable', message }
  }
}
