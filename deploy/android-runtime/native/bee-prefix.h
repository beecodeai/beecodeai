#ifndef BEE_PREFIX_H
#define BEE_PREFIX_H

/*
 * BeeCodeAI：Termux 前缀重定向。
 *
 * Termux 包在编译期把 /data/data/com.termux/files/usr 写死；装进 App 私有目录后这些
 * 路径不存在。这里在进程内把假前缀映射到"当前可执行文件自己的真实前缀"：
 *   - 核心运行时程序（node/drill/...）→ 核心前缀；
 *   - 用户用 pkg/apt 装的 Termux 包     → 用户前缀。
 *
 * 假前缀根（/data/data/com.termux，cache、files/home 都在它下面）映射到用户 Termux 根
 * （BEE_TERMUX_ROOTFS）；files/home 映射到 BEE_TERMUX_HOME。其它路径原样放行，动态链接器/
 * 静态程序的库路径另由 LD_LIBRARY_PATH 与 proot 处理。实现挂在 termux-exec 的单一 exec
 * 入口上，不新增第二个拦截层。
 */

#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* 假前缀（Termux 编译期常量）。 */
#define BEE_TERMUX_FAKE_PREFIX "/data/data/com.termux/files/usr"

/*
 * 假前缀根：guest 里的 /data/data/com.termux（cache/apt、files/home 等都在它下面）。
 * 映射到用户 Termux 根（BEE_TERMUX_ROOTFS）；files/usr 仍走进程前缀。
 */
#define BEE_TERMUX_FAKE_ROOT "/data/data/com.termux"
#define BEE_TERMUX_FAKE_HOME "/data/data/com.termux/files/home"

/* 核心运行时前缀（环境变量 PREFIX）。 */
const char *beeCorePrefix(void);
/* 用户 Termux 前缀（环境变量 BEE_TERMUX_USER_PREFIX），未配置返回 NULL。 */
const char *beeUserPrefix(void);
/* 当前进程自己的真实前缀：可执行文件在哪个前缀下就用哪个，判断不出时用核心前缀。 */
const char *beeProcessPrefix(void);

/*
 * 把假前缀开头的路径映射到当前进程前缀；假前缀根 / files/home 映射到持久 rootfs / HOME。
 * 不需要映射时原样返回 path。
 */
const char *beeMapPath(const char *path);

/*
 * exec 用的映射：假前缀 → 真实前缀；用户前缀存在优先（PATH 语义），否则核心前缀。
 * 返回 1 表示写入了 out（或 path 本身不需要映射），0 表示出错。
 */
int beeMapExecPath(const char *path, char *out, size_t size);

/* path 是否在 prefix 下（含 prefix 本身）。 */
int beePathUnderPrefix(const char *path, const char *prefix);

/* 目标是否用户前缀下的路径。 */
int beePathUnderUserPrefix(const char *path);

/* 路径的规范写法（/data/data ↔ /data/user/0 是同一个目录的两种写法）；返回 buffer 或原 path。 */
const char *beeCanonicalPath(const char *path, char *buffer, size_t size);

/*
 * 读取脚本 shebang 行：解释器写入 interp，可选参数（如 -u、-S ...）按内核语义整段写入 args。
 * 没有 shebang 返回 0；args 没有内容时写入空串。
 */
int beeReadShebangLine(const char *path, char *interp, size_t interpSize, char *args, size_t argsSize);

/* 读取 shebang 解释器；解释器是 Termux 假前缀时返回 1 并写入 interp，否则 0。 */
int beeTermuxShebang(const char *path, char *interp, size_t size);

/*
 * 把脚本头行的假前缀就地改成真实解释器（可选参数原样保留）；成功返回 0。
 * 只对用户前缀脚本调用：核心脚本在安装期已改写过，运行期直接 exec 解释器、不改文件。
 */
int beeRewriteShebang(const char *path, const char *realInterpreter, const char *optionalArgs);

/*
 * 原生执行：按目标前缀调整环境后 execve；成功不返回，失败返回 -1。
 * userTarget=1 时用用户前缀的 PREFIX/LD_LIBRARY_PATH，并去掉核心运行时专属的路径变量。
 */
int beeExecNative(const char *path, char *const argv[], char *const envp[], int userTarget);

/*
 * 同 beeExecNative，但对「核心 shell」保留调用方的用户 PREFIX：shell 的子命令/用户脚本
 * 读 $PREFIX 时才落到用户前缀；核心程序仍在自己 exec 时切回核心。
 */
int beeExecNativePreservePrefix(const char *path, char *const argv[], char *const envp[], int userTarget);

#ifdef __cplusplus
}
#endif

#endif
