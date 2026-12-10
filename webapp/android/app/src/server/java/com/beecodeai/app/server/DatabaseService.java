package com.beecodeai.app.server;

/**
 * 数据库进程 {@code :database}：libbun 跑 PGlite + 官方 PG wire，只监听 127.0.0.1。
 *
 * <p>为什么独立进程：PGlite 的查询在 WASM 里同步执行，跑在 Server 线程上会把 HTTP/WS/心跳
 * 一起冻住；放到独立进程后慢查询只占自己的线程，卡死由 :supervisor 的心跳看护杀掉重拉。
 *
 * <p>生命周期与 :server 同一条边：只有 :supervisor bind，不 startService；监护人被杀时
 * 绑定消失，AMS 销毁本进程，不留孤儿。
 */
public class DatabaseService extends LibbunVmService {
    @Override
    String processLabel() {
        return "database";
    }

    @Override
    String logTag() {
        return "BeeDatabaseVm";
    }
}
