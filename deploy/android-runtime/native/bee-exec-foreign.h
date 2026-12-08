#ifndef BEE_EXEC_FOREIGN_H
#define BEE_EXEC_FOREIGN_H

/*
 * BeeCodeAI：把外部 Linux（arm64）程序交给 proot + 最小 glibc 运行库执行。
 *
 * 挂在 termux-exec 的单一 exec 入口上，也供 linux-run 显式入口复用。
 * 判定与执行细节见 bee-exec-foreign.c 顶部注释。
 */

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/*
 * 如果 path 是需要兼容层的外来 Linux 程序，就替换成 proot 执行，成功时不返回。
 * 不是外来程序返回 0，调用方继续原来的执行逻辑。
 * 判定为外来程序但运行时缺文件 / 拿不到系统 DNS 状态时打印原因、errno=ENOEXEC 并返回 -1，
 * 由调用方按普通 exec 失败处理（不能在这里 _exit：拦截发生在调用方进程里，会把 shell 杀掉）。
 */
int beeExecForeignExec(const char *path, char *const argv[], char *const envp[]);

/*
 * 软链目标是 proot 里的假路径（/data/data/com.termux/...）且原生解析不到时，
 * 把它映射成真实路径写进 out；返回 1 表示已替换。
 *
 * 必须在 termux-exec 的 `access(X_OK)` 检查之前调用：那条检查失败会直接返回，
 * 走不到 beeExecForeignExec，修复也就没有落点。
 */
int beeResolveGuestSymlink(const char *path, char *out, size_t size);

/* linux-run 的 main 实现：解析路径、判定、必要时进 proot；不是外来程序就直接执行。 */
int beeLinuxRunMain(int argc, char **argv);

#ifdef __cplusplus
}
#endif

#endif
