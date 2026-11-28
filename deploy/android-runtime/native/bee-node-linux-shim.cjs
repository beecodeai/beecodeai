/*
 * BeeCodeAI：安装期把 Node 伪装成 Linux/arm64/glibc（仅 Android）。
 *
 * 为什么需要：npm 按 process.platform/arch/libc 过滤可选平台包，Android 上被判成
 * `android`，引擎发布的 linux-arm64 原生包会被跳过，装完只剩一个报错 stub。
 * process.platform 是 Node 编译期字符串，syscall 层（uname/LD_PRELOAD）改不了，
 * 但它是 configurable 属性，所以在 Node 层改。
 *
 * 只用于「安装那一次」的子进程（daemon 通过 NODE_OPTIONS 注入），运行期不注入：
 * 引擎以 linux ELF 形态运行时不需要这层伪装。
 *
 * report 里补 glibcVersionRuntime 是必需的：npm 与引擎的安装脚本在没有 /usr/bin/ldd、
 * report 也没有标记时把 libc 判成 musl（实测会装成 -linux-arm64-musl 平台包）。
 */

if (process.platform === 'android') {
  Object.defineProperty(process, 'platform', {
    value: 'linux',
    configurable: true,
    enumerable: true,
  })
  Object.defineProperty(process, 'arch', {
    value: 'arm64',
    configurable: true,
    enumerable: true,
  })
  const report = process.report
  if (report === undefined || typeof report.getReport !== 'function') {
    throw new Error(
      'BeeCodeAI: 该 Node 运行时没有 process.report，无法伪装 Linux 平台（引擎安装需要它来选择平台包）',
    )
  }
  const getReport = report.getReport.bind(report)
  report.getReport = (...args) => {
    const original = getReport(...args)
    // 只补这一个字段；用版本号格式，有的工具会按版本解析。
    return {
      ...original,
      header: { ...(original.header ?? {}), glibcVersionRuntime: '2.41' },
    }
  }
}
