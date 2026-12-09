package com.beecodeai.app.server;

/**
 * 在独立受管进程 {@code :daemon} 里用 libbun 跑 daemon bundle。
 *
 * <p>为什么单独一个进程：Android 12+ 的幽灵进程清理只杀 App 拉起的原生子进程；声明进程由 AMS
 * 管理，不计入幽灵进程。Bun 运行时（libbun.so）在这个进程里 dlopen，daemon 因此没有可被清理的
 * 原生父进程。
 *
 * <p>为什么由 {@link RuntimeSupervisorService} bind：绑定方是前台服务，{@code :daemon} 进程随之
 * 获得前台优先级；绑定也是生命周期边——监护人进程被杀时接入器一起消失，不会留下拿着旧 env/端口
 * 的孤儿。进程被系统回收后不自动重建：重建出来没有 argv/env，只能起一个空进程。
 *
 * <p>drain 预算 1.5s：必须在 onDestroy 里同步等完，进程一旦被 stopService 变成「没有组件」，
 * AMS 会很快杀掉整个进程，daemon 连 shutdown 日志都来不及写。
 */
public class DaemonService extends LibbunVmService {
    @Override
    String processLabel() {
        return "daemon";
    }

    @Override
    String logTag() {
        return "BeeDaemon";
    }

    @Override
    long stopTimeoutMs() {
        return 1_500L;
    }
}
