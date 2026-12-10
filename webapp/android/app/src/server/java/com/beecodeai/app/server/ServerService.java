package com.beecodeai.app.server;

/**
 * 在独立受管进程 {@code :server} 里用 libbun 跑 Server bundle。
 *
 * <p>为什么必须单独一个进程：libbun 一个进程只能起一次 VM，而且停止 VM 会结束整个进程
 * （真机实测：请求退出后进程 exit(0)）。放进 :supervisor 会把前台服务、备份、接入器绑定
 * 一起带走，备份导出「停服务 → 导出 → 恢复服务」也起不来第二个 VM。
 *
 * <p>为什么由 {@link RuntimeSupervisorService} bind：绑定方是前台服务，{@code :server} 进程
 * 随之获得前台优先级；进程被杀/崩溃时绑定方立刻收到 onServiceDisconnected，可以按
 * 「只重拉一次」处理，与 :daemon / :search / :browser 同一条规则。
 *
 * <p>argv/env 由绑定方算好传进来：端口、PUBLIC_URL、数据库地址都以 :supervisor 的
 * {@code RuntimePorts.current()} 为准，在 VM 进程里重算会拿到首选值。
 */
public class ServerService extends LibbunVmService {
    @Override
    String processLabel() {
        return "server";
    }

    @Override
    String logTag() {
        return "BeeServerVm";
    }
}
