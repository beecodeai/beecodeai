package com.beecodeai.app.server;

import android.content.Context;

/**
 * 运行时收口：按依赖顺序停掉组件，服务销毁时统一清场。
 *
 * <p>停止顺序是合同的一部分：接入器 → Server → Search → Database → 浏览器；每一步只动自己的
 * 组件，谁没在跑就跳过。抽出来是为了让控制器只表达「想要什么」，不再重复停组件。
 */
final class RuntimeTeardown {
    private final DatabaseRuntime database;
    private final SearchRuntime search;
    private final ServerRuntime server;
    private final DaemonRuntime daemon;
    private final DeviceRuntime device;
    private final Runnable onStateChanged;

    RuntimeTeardown(DatabaseRuntime database, SearchRuntime search, ServerRuntime server,
                    DaemonRuntime daemon, DeviceRuntime device, Runnable onStateChanged) {
        this.database = database;
        this.search = search;
        this.server = server;
        this.daemon = daemon;
        this.device = device;
        this.onStateChanged = onStateChanged;
    }

    void stopDaemonIfNeeded() {
        if (daemon.isAlive() || daemon.isBound() || RuntimeState.hasDaemon()) {
            daemon.stopForReconcile();
            onStateChanged.run();
        }
    }

    void stopServerIfNeeded() {
        boolean stopped = false;
        if (server.isAlive() || server.isBound()) {
            server.stop();
            stopped = true;
        }
        if (search.isAlive()) {
            search.stop();
            stopped = true;
        }
        if (database.isAlive()) {
            database.stop();
            stopped = true;
        }
        if (device != null) device.stopBrowser();
        RuntimeExec.killChildren();
        if (stopped || !RuntimeState.SERVER_IDLE.equals(RuntimeState.serverState())) {
            RuntimeState.markServerStopped();
            onStateChanged.run();
        }
    }

    /** 服务销毁：不再考虑期望状态，所有组件与控件的资源一起收口。 */
    void shutdown() {
        daemon.stop();
        server.stop();
        search.stop();
        database.stop();
        if (device != null) device.shutdown();
        RuntimeExec.killChildren();
    }
}
