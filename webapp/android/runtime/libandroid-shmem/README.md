# libandroid-shmem（Android 共享内存适配层）

Android 内核可能没有编 `CONFIG_SYSVIPC`（本任务的目标机就没有），而 PostgreSQL 的
主共享段必须用 `shmget/shmctl/shmat/shmdt`。Termux 的 PostgreSQL 二进制被 patch 成
直接调用 `libandroid_shm*`（`readelf --dyn-syms` 可见 UND 符号），所以这里提供同名导出，
作为 `libandroid-shmem.so` 放进 runtime，PG 不需要改。

实现用 `memfd_create` + `mmap`：

- keyed segment（`shmget(key != IPC_PRIVATE)`）落成 `$SYSVSHM_DIR/pgshm-<key>` 文件，跨进程共享；
- `IPC_PRIVATE` 用进程内表，fork 后继承；
- `shmctl` 支持 `IPC_STAT/IPC_RMID/SHM_STAT/SHM_INFO/SHM_LOCK/SHM_UNLOCK/IPC_SET`；
- `shmdt` 按地址回收 private/keyed 两种映射。

## 构建

```bash
./build.sh
```

必须带 `-Wl,-z,max-page-size=16384`：Android 15 的 16KB page 设备加载不了 4KB 对齐的 .so，
脚本会检查 `readelf -lW` 的 LOAD Align 必须是 `0x4000`。

## 已知限制（产品化前）

- `SHM_STAT` 只按索引枚举 private 段，keyed 段不参与索引；
- `SHM_LOCK/SHM_UNLOCK` 只是返回成功，不真正锁定；
- 只验证过单实例、TCP 127.0.0.1；并行查询、VACUUM、dump/restore、重启持久化已实测，长压和 16KB 真机未覆盖；
- 替换 Termux 的 `libandroid-shmem.so` 意味着我们维护这份实现，要跟 PG 版本回归。
