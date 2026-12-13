#define _GNU_SOURCE

/*
 * BeeCodeAI：把外部 Linux（arm64）程序交给 proot + 最小 glibc 运行库执行。
 *
 * 程序四类、跑法四种（完整说明见 deploy/android-runtime/README.md 的「兼容层」一节）：
 *   内置核心程序（随 APK）   → 原生（不套 proot）
 *   用户装的 Termux 包      → 用户前缀跑法（带假前缀 RUNPATH 的动态程序）；apt/dpkg、静态 ELF 走 Termux 根
 *   用户自带的 Linux 程序    → 外部程序跑法（proot + 最小运行库）
 *   Android 系统程序         → 原样
 * 判断一个进程在哪：readlink /proc/$$/exe；BEE_EXEC_DEBUG=1 的预载日志（user-class=、
 * exec proot(user-prefix|termux-root|external)）；grep TracerPid /proc/$$/status（非 0 再看
 * /proc/<TracerPid>/cmdline 是不是 proot）；grep com.termux /proc/$$/mountinfo 看挂载。
 *
 * 背景：Android 没有 /etc/resolv.conf，静态 Go 只读这个文件，于是回退到
 * 127.0.0.1:53 / [::1]:53 连接被拒；glibc 程序在 App 域还会撞 seccomp
 * （Bad system call）。运行时给 App 数据目录里的外来 Linux 程序补两件事：
 * 本次解析出的 resolv.conf，以及 proot 的 SIGSYS 盾 / 最小运行库。
 *
 * 判定只认正向线索（命中即停，原生优先）：
 *   1. 内置根（$PREFIX）与 /system /apex /vendor /product → 原样；
 *   2. 带 .note.android.ident 的 Android 原生制品（含放进 Linux 目录的）→ 原样；
 *   3. PT_INTERP 精确等于 /lib/ld-linux-aarch64.so.1 → glibc 动态；
 *      精确等于 /lib/ld-musl-aarch64.so.1 → musl 动态（与 glibc 同一条 sysroot 路径）；
 *   4. .go.buildinfo 里 GOOS=linux / GOARCH=arm64 / CGO_ENABLED=0 → Go 静态；
 *   5. 无解释器 + 无 Android 标记 + .rodata 含 /etc/resolv.conf → 需要 DNS 的静态 Linux；
 *   6. $HOME/.local/linux/bin 下、无 Android 标记的 aarch64 程序 → 用户显式选择；
 *   7. 其余 → 原样。
 *
 * 判定结果按「文件身份（dev/ino/size/mtime/ctime）+ 判定版本」缓存在
 * $PREFIX/var/bee-exec-cache；文件一换、原地更新、运行时升级都会重测。
 * 缓存只记「是不是外来程序、要哪种映射」。
 *
 * DNS 契约（42244 定，45384 调整为 best-effort）：
 *   - 主刷新来自 App 的网络回调与服务启动，不属于这里；
 *   - 进入外部程序跑法与用户前缀跑法前各问一次 App（`snap`），只是确认，
 *     超时 1 秒；拿不到只记 debug，**不阻断执行**；
 *   - 拒绝执行的条件只有「该层没有可用的 resolv.conf」：绑定前用 access 判断，
 *     缺失就跳过绑定，让程序自己报 DNS 错误；
 *   - Termux 根跑法不询问：apt/dpkg 走 netd，静态 ELF 读的 rootfs/etc 由 App 写好。
 */

#include "bee-exec-foreign.h"
#include "bee-prefix.h"

#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#define BEE_GLIBC_INTERP "/lib/ld-linux-aarch64.so.1"
#define BEE_MUSL_INTERP "/lib/ld-musl-aarch64.so.1"
#define BEE_CACHE_REL "var/bee-exec-cache"
#define BEE_CACHE_MAX_BYTES (64 * 1024)
#define BEE_SOCKET_NAME_FILE "var/bee-dns.name"
#define BEE_PROOT_NAME "bin/proot"
#define BEE_LOADER_NAME "libexec/proot/loader"
#define BEE_SYSROOT_NAME "lib/bee-sysroot"

typedef enum {
	BEE_NONE = 0,
	BEE_GLIBC = 1,
	BEE_GO_STATIC = 2,
	BEE_STATIC = 3,
	/* 用户 Termux 前缀下的程序：apt/dpkg 与静态 ELF 走 proot，动态程序原生。 */
	BEE_USER_PKG = 4,
	BEE_USER_STATIC = 5,
	/* musl 动态程序：loader 由 sysroot 提供，执行路径与 glibc 相同。 */
	BEE_MUSL = 6,
	/* 用户前缀下、RUNPATH 写死假前缀的 bionic 程序：走用户前缀跑法（不 -r）。 */
	BEE_USER_PREFIX = 7,
} BeeKind;

/* 缓存里连「为什么是 NONE」一起记：约定目录只覆盖 no-clue，不能覆盖 android-note / 其它解释器。 */
typedef enum {
	BEE_CODE_GLIBC = 1,
	BEE_CODE_GO = 2,
	BEE_CODE_STATIC = 3,
	BEE_CODE_NONE_ANDROID_NOTE = 4,
	BEE_CODE_NONE_OTHER_INTERP = 5,
	BEE_CODE_NONE_NO_CLUE = 6,
	BEE_CODE_USER_PKG = 7,
	BEE_CODE_USER_STATIC = 8,
	BEE_CODE_USER_DYNAMIC = 9,
	BEE_CODE_MUSL = 10,
	BEE_CODE_USER_PREFIX = 11,
} BeeCacheCode;

static int beeCodeFrom(BeeKind kind, const char *reason) {
	if (kind == BEE_GLIBC) return BEE_CODE_GLIBC;
	if (kind == BEE_MUSL) return BEE_CODE_MUSL;
	if (kind == BEE_GO_STATIC) return BEE_CODE_GO;
	if (kind == BEE_STATIC) return BEE_CODE_STATIC;
	if (kind == BEE_USER_PKG) return BEE_CODE_USER_PKG;
	if (kind == BEE_USER_STATIC) return BEE_CODE_USER_STATIC;
	if (kind == BEE_USER_PREFIX) return BEE_CODE_USER_PREFIX;
	if (kind == BEE_NONE && reason != NULL && strcmp(reason, "user-dynamic") == 0) return BEE_CODE_USER_DYNAMIC;
	if (reason != NULL && strcmp(reason, "android-note") == 0) return BEE_CODE_NONE_ANDROID_NOTE;
	if (reason != NULL && strcmp(reason, "other-interp") == 0) return BEE_CODE_NONE_OTHER_INTERP;
	return BEE_CODE_NONE_NO_CLUE;
}

static BeeKind beeKindFromCode(int code) {
	if (code == BEE_CODE_GLIBC) return BEE_GLIBC;
	if (code == BEE_CODE_MUSL) return BEE_MUSL;
	if (code == BEE_CODE_GO) return BEE_GO_STATIC;
	if (code == BEE_CODE_STATIC) return BEE_STATIC;
	if (code == BEE_CODE_USER_PKG) return BEE_USER_PKG;
	if (code == BEE_CODE_USER_STATIC) return BEE_USER_STATIC;
	if (code == BEE_CODE_USER_PREFIX) return BEE_USER_PREFIX;
	return BEE_NONE;
}

typedef struct {
	int fd;
	const unsigned char *map;
	size_t size;
	const Elf64_Ehdr *eh;
} BeeElf;

static const char *beeEnv(const char *name) {
	const char *value = getenv(name);
	if (value == NULL || value[0] == '\0') return NULL;
	return value;
}

static bool beeDebugEnabled(void) {
	return beeEnv("BEE_EXEC_DEBUG") != NULL;
}

static void beeDebug(const char *format, ...) {
	if (!beeDebugEnabled()) return;
	va_list args;
	va_start(args, format);
	fputs("bee-exec: ", stderr);
	vfprintf(stderr, format, args);
	fputc('\n', stderr);
	va_end(args);
}

/* 只打印原因，不退出：termux-exec 是在调用方进程里拦截 exec 的，直接 _exit 会把 shell 杀掉。 */
static void beeError(const char *format, ...) {
	va_list args;
	va_start(args, format);
	fputs("bee-exec: ", stderr);
	vfprintf(stderr, format, args);
	fputc('\n', stderr);
	va_end(args);
}

/* proot 会把 PROOT_LOADER 传给 guest：它就是「已经在兼容层里」的判据。 */
static bool beeInLayer(void) {
	return beeEnv("PROOT_LOADER") != NULL;
}

static bool beeExecutableExists(const char *path) {
	return path != NULL && access(path, X_OK) == 0;
}


static bool beeIsSystemPath(const char *path) {
	static const char *roots[] = {"/system", "/apex", "/vendor", "/product", NULL};
	for (int index = 0; roots[index] != NULL; index++) {
		if (beePathUnderPrefix(path, roots[index])) return true;
	}
	return false;
}

/*
 * 运行时前缀（核心）：proot/loader/sysroot/DNS socket/判定缓存都挂在这里。
 * 不能直接读 PREFIX：用户程序被 exec 入口切换成用户前缀后，PREFIX 就是用户路径，
 * 再拿它拼 proot 会拼到用户 rootfs 里。beeCorePrefix 用预载库自身位置定位，优先可信。
 */
static const char *beePrefix(void) {
	const char *core = beeCorePrefix();
	if (core != NULL && core[0] != '\0') return core;
	const char *prefix = beeEnv("PREFIX");
	if (prefix != NULL) return prefix;
	/* linux-run 在 $PREFIX/bin 下，按自身位置反推，避免依赖调用方导出 PREFIX。 */
	static char derived[PATH_MAX];
	ssize_t length = readlink("/proc/self/exe", derived, sizeof(derived) - 1);
	if (length <= 0) return NULL;
	derived[length] = '\0';
	char *slash = strrchr(derived, '/');
	if (slash == NULL) return NULL;
	*slash = '\0';
	slash = strrchr(derived, '/');
	if (slash == NULL) return NULL;
	*slash = '\0';
	return derived;
}

static const char *beeHome(void) {
	const char *home = beeEnv("HOME");
	if (home != NULL) return home;
	return NULL;
}

static bool beeUnderLinuxDir(const char *path) {
	const char *home = beeHome();
	if (home == NULL) return false;
	char dir[PATH_MAX];
	snprintf(dir, sizeof(dir), "%s/.local/linux/bin", home);
	return beePathUnderPrefix(path, dir);
}

/* ---------------- ELF 解析 ---------------- */

static bool beeElfOpen(const char *path, BeeElf *elf) {
	memset(elf, 0, sizeof(*elf));
	elf->fd = -1;
	int fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0) return false;
	struct stat info;
	if (fstat(fd, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size < (off_t)sizeof(Elf64_Ehdr)) {
		close(fd);
		return false;
	}
	if (info.st_size > (off_t)(1 << 30)) {
		close(fd);
		return false;
	}
	void *map = mmap(NULL, (size_t)info.st_size, PROT_READ, MAP_PRIVATE, fd, 0);
	if (map == MAP_FAILED) {
		close(fd);
		return false;
	}
	elf->fd = fd;
	elf->map = (const unsigned char *)map;
	elf->size = (size_t)info.st_size;
	elf->eh = (const Elf64_Ehdr *)map;
	if (elf->eh->e_ident[EI_MAG0] != ELFMAG0 || elf->eh->e_ident[EI_MAG1] != ELFMAG1
		|| elf->eh->e_ident[EI_MAG2] != ELFMAG2 || elf->eh->e_ident[EI_MAG3] != ELFMAG3
		|| elf->eh->e_ident[EI_CLASS] != ELFCLASS64
		|| elf->eh->e_ident[EI_DATA] != ELFDATA2LSB
		|| elf->eh->e_machine != EM_AARCH64) {
		munmap((void *)elf->map, elf->size);
		close(fd);
		memset(elf, 0, sizeof(*elf));
		elf->fd = -1;
		return false;
	}
	return true;
}

static void beeElfClose(BeeElf *elf) {
	if (elf->map != NULL) munmap((void *)elf->map, elf->size);
	if (elf->fd >= 0) close(elf->fd);
	memset(elf, 0, sizeof(*elf));
	elf->fd = -1;
}

static const Elf64_Shdr *beeElfSectionAt(const BeeElf *elf, size_t index) {
	if (elf->eh->e_shoff == 0 || elf->eh->e_shentsize != sizeof(Elf64_Shdr)) return NULL;
	if (index >= elf->eh->e_shnum) return NULL;
	size_t offset = (size_t)elf->eh->e_shoff + index * sizeof(Elf64_Shdr);
	if (offset + sizeof(Elf64_Shdr) > elf->size) return NULL;
	return (const Elf64_Shdr *)(elf->map + offset);
}

static const char *beeElfSectionName(const BeeElf *elf, const Elf64_Shdr *section) {
	const Elf64_Shdr *shstr = beeElfSectionAt(elf, elf->eh->e_shstrndx);
	if (shstr == NULL || shstr->sh_offset >= elf->size) return NULL;
	size_t offset = (size_t)shstr->sh_offset + section->sh_name;
	if (offset >= elf->size) return NULL;
	return (const char *)(elf->map + offset);
}

static bool beeElfSection(const BeeElf *elf, const char *name, const unsigned char **data, size_t *size) {
	for (size_t index = 0; index < elf->eh->e_shnum; index++) {
		const Elf64_Shdr *section = beeElfSectionAt(elf, index);
		if (section == NULL || section->sh_type == SHT_NOBITS) continue;
		const char *sectionName = beeElfSectionName(elf, section);
		if (sectionName == NULL || strcmp(sectionName, name) != 0) continue;
		if (section->sh_offset >= elf->size) return false;
		size_t available = elf->size - (size_t)section->sh_offset;
		size_t length = section->sh_size < available ? (size_t)section->sh_size : available;
		if (data != NULL) *data = elf->map + section->sh_offset;
		if (size != NULL) *size = length;
		return true;
	}
	return false;
}

static bool beeElfHasAndroidNote(const BeeElf *elf) {
	const unsigned char *data = NULL;
	size_t size = 0;
	return beeElfSection(elf, ".note.android.ident", &data, &size) && size > 0;
}

static const char *beeElfInterp(const BeeElf *elf, char *buffer, size_t bufferSize) {
	if (elf->eh->e_phoff == 0 || elf->eh->e_phentsize != sizeof(Elf64_Phdr)) return NULL;
	for (size_t index = 0; index < elf->eh->e_phnum; index++) {
		size_t offset = (size_t)elf->eh->e_phoff + index * sizeof(Elf64_Phdr);
		if (offset + sizeof(Elf64_Phdr) > elf->size) return NULL;
		const Elf64_Phdr *header = (const Elf64_Phdr *)(elf->map + offset);
		if (header->p_type != PT_INTERP) continue;
		if (header->p_offset >= elf->size) return NULL;
		size_t available = elf->size - (size_t)header->p_offset;
		size_t length = header->p_filesz < available ? (size_t)header->p_filesz : available;
		if (length == 0 || length >= bufferSize) return NULL;
		memcpy(buffer, elf->map + header->p_offset, length);
		buffer[length] = '\0';
		return buffer;
	}
	return NULL;
}

/*
 * 动态段 DT_RUNPATH / DT_RPATH 是否写死假前缀。
 *
 * bionic 链接器在 libc 加载前解析 RUNPATH，预载库拦不到；这类程序只有走用户前缀跑法
 * （把假前缀绑到真实用户前缀）才能起来，Termux 装的 openjdk 就是这种。
 */
static bool beeElfHasFakeRunpath(const BeeElf *elf) {
	const unsigned char *dynamic = NULL;
	size_t dynamicSize = 0;
	if (!beeElfSection(elf, ".dynamic", &dynamic, &dynamicSize)) return false;
	const Elf64_Shdr *section = NULL;
	for (size_t index = 0; index < elf->eh->e_shnum; index++) {
		const Elf64_Shdr *candidate = beeElfSectionAt(elf, index);
		if (candidate == NULL || candidate->sh_type != SHT_DYNAMIC) continue;
		section = candidate;
		break;
	}
	if (section == NULL) return false;
	const Elf64_Shdr *strings = beeElfSectionAt(elf, section->sh_link);
	if (strings == NULL || strings->sh_offset >= elf->size) return false;
	const char *data = (const char *)(elf->map + strings->sh_offset);
	size_t size = strings->sh_size < elf->size - strings->sh_offset
		? (size_t)strings->sh_size : elf->size - (size_t)strings->sh_offset;
	for (size_t offset = 0; offset + sizeof(Elf64_Dyn) <= dynamicSize; offset += sizeof(Elf64_Dyn)) {
		const Elf64_Dyn *entry = (const Elf64_Dyn *)(dynamic + offset);
		if (entry->d_tag != DT_RUNPATH && entry->d_tag != DT_RPATH) continue;
		size_t at = (size_t)entry->d_un.d_val;
		if (at >= size) continue;
		size_t length = strnlen(data + at, size - at);
		if (length < size - at && strstr(data + at, BEE_TERMUX_FAKE_PREFIX) != NULL) return true;
	}
	return false;
}

static bool beeContains(const unsigned char *data, size_t size, const char *needle) {
	size_t needleSize = strlen(needle);
	if (size < needleSize) return false;
	const unsigned char *end = data + size - needleSize;
	for (const unsigned char *cursor = data; cursor <= end; cursor++) {
		if (memcmp(cursor, needle, needleSize) == 0) return true;
	}
	return false;
}

static bool beeElfGoLinux(const BeeElf *elf) {
	const unsigned char *data = NULL;
	size_t size = 0;
	if (!beeElfSection(elf, ".go.buildinfo", &data, &size)) return false;
	return beeContains(data, size, "GOOS=linux") && beeContains(data, size, "GOARCH=arm64")
		&& beeContains(data, size, "CGO_ENABLED=0");
}

static bool beeElfNeedsResolv(const BeeElf *elf) {
	const unsigned char *data = NULL;
	size_t size = 0;
	if (!beeElfSection(elf, ".rodata", &data, &size)) return false;
	return beeContains(data, size, "/etc/resolv.conf");
}

/* ---------------- 判定缓存 ---------------- */

/*
 * 判定版本：取随包 shim 自身的大小 + mtime。APK 升级装了新的 shim，版本自动变化，
 * 旧缓存全部失效重测；不需要每次发版手改常量。
 */
static bool beeIdentity(const char *path, char *buffer, size_t size) {
	struct stat info;
	if (stat(path, &info) != 0) return false;
	unsigned long long mtime = (unsigned long long)info.st_mtim.tv_sec * 1000000000ull
		+ (unsigned long long)info.st_mtim.tv_nsec;
	snprintf(buffer, size, "%llu-%llu", (unsigned long long)info.st_size, mtime);
	return true;
}

static void beeRuleVersion(char *buffer, size_t size) {
	const char *prefix = beePrefix();
	char shim[64] = "unknown";
	char sysroot[64] = "unknown";
	if (prefix != NULL) {
		char path[PATH_MAX];
		snprintf(path, sizeof(path), "%s/lib/libtermux-exec-direct-ld-preload.so", prefix);
		beeIdentity(path, shim, sizeof(shim));
		snprintf(path, sizeof(path), "%s/lib/bee-sysroot/usr/lib/ld-linux-aarch64.so.1", prefix);
		beeIdentity(path, sysroot, sizeof(sysroot));
	}
	/* 判定版本：shim（termux-exec 补丁）与 sysroot 任一变化都让旧缓存失效。 */
	snprintf(buffer, size, "%s/%s", shim, sysroot);
}

static void beeCachePath(char *buffer, size_t size) {
	const char *prefix = beePrefix();
	if (prefix == NULL) {
		buffer[0] = '\0';
		return;
	}
	snprintf(buffer, size, "%s/%s", prefix, BEE_CACHE_REL);
}

static bool beeStatKey(const struct stat *info, unsigned long long *dev, unsigned long long *ino,
	unsigned long long *size, unsigned long long *mtime, unsigned long long *ctime) {
	*dev = (unsigned long long)info->st_dev;
	*ino = (unsigned long long)info->st_ino;
	*size = (unsigned long long)info->st_size;
	*mtime = (unsigned long long)info->st_mtim.tv_sec * 1000000000ull + (unsigned long long)info->st_mtim.tv_nsec;
	*ctime = (unsigned long long)info->st_ctim.tv_sec * 1000000000ull + (unsigned long long)info->st_ctim.tv_nsec;
	return true;
}

static int beeCacheLookup(const struct stat *info) {
	char path[PATH_MAX];
	beeCachePath(path, sizeof(path));
	if (path[0] == '\0') return -1;
	int fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0) return -1;
	char *data = (char *)malloc(BEE_CACHE_MAX_BYTES + 1);
	if (data == NULL) {
		close(fd);
		return -1;
	}
	ssize_t length = read(fd, data, BEE_CACHE_MAX_BYTES);
	close(fd);
	if (length <= 0) {
		free(data);
		return -1;
	}
	data[length] = '\0';
	unsigned long long dev, ino, size, mtime, ctime;
	beeStatKey(info, &dev, &ino, &size, &mtime, &ctime);
	char currentVersion[64];
	beeRuleVersion(currentVersion, sizeof(currentVersion));
	int result = -1;
	char *line = data;
	while (line != NULL && *line != '\0') {
		char *next = strchr(line, '\n');
		if (next != NULL) *next = '\0';
		unsigned long long lineDev, lineIno, lineSize, lineMtime, lineCtime;
		char version[64];
		int kind = 0;
		if (sscanf(line, "%llu %llu %llu %llu %llu %63s %d",
				&lineDev, &lineIno, &lineSize, &lineMtime, &lineCtime, version, &kind) == 7
			&& lineDev == dev && lineIno == ino && lineSize == size
			&& lineMtime == mtime && lineCtime == ctime
			&& strcmp(version, currentVersion) == 0) {
			result = kind;
			break;
		}
		line = next == NULL ? NULL : next + 1;
	}
	free(data);
	return result;
}

static void beeCacheStore(const struct stat *info, int code) {
	char path[PATH_MAX];
	beeCachePath(path, sizeof(path));
	if (path[0] == '\0') return;
	char *slash = strrchr(path, '/');
	if (slash != NULL) {
		*slash = '\0';
		mkdir(path, 0700);
		*slash = '/';
	}
	int fd = open(path, O_WRONLY | O_CREAT | O_CLOEXEC | O_APPEND, 0600);
	if (fd < 0) return;
	struct stat cacheInfo;
	if (fstat(fd, &cacheInfo) == 0 && cacheInfo.st_size > BEE_CACHE_MAX_BYTES) {
		ftruncate(fd, 0);
	}
	unsigned long long dev, ino, size, mtime, ctime;
	beeStatKey(info, &dev, &ino, &size, &mtime, &ctime);
	char currentVersion[64];
	beeRuleVersion(currentVersion, sizeof(currentVersion));
	char line[256];
	int length = snprintf(line, sizeof(line), "%llu %llu %llu %llu %llu %s %d\n",
		dev, ino, size, mtime, ctime, currentVersion, code);
	if (length > 0) {
		ssize_t ignored = write(fd, line, (size_t)length);
		(void)ignored;
	}
	close(fd);
}

/* ---------------- 运行时状态（App 是唯一写者） ---------------- */

/* App 把本地 socket 的抽象命名空间名字写在这个文件里（见 RuntimeDns.java）。 */
static bool beeRuntimeSocketName(char *buffer, size_t size) {
	const char *prefix = beePrefix();
	if (prefix == NULL) return false;
	char path[PATH_MAX];
	snprintf(path, sizeof(path), "%s/%s", prefix, BEE_SOCKET_NAME_FILE);
	int fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0) return false;
	char data[128];
	ssize_t length = read(fd, data, sizeof(data) - 1);
	close(fd);
	if (length <= 0) return false;
	data[length] = '\0';
	char *newline = strchr(data, '\n');
	if (newline != NULL) *newline = '\0';
	if (data[0] == '\0' || strlen(data) >= size) return false;
	snprintf(buffer, size, "%s", data);
	return true;
}

/*
 * 让 App 串行刷新一次 resolv.conf，并读取当前状态（严格 Private DNS 只记录、不拦截）。
 *
 * 永远是 best-effort：拿不到状态只记 debug、继续执行。拒绝执行的条件只有「这种跑法没有
 * 文件可用」，由各层自己在绑定前判断（`beeBindResolvIfPresent`），不在这里做门禁。
 * 读名字文件和连接都设 1 秒超时：服务卡住不能把每条命令拖住。
 */
static bool beeRefreshRuntime(void) {
	char name[108];
	if (!beeRuntimeSocketName(name, sizeof(name))) {
		beeDebug("runtime state: 名字文件不可用，跳过刷新");
		return false;
	}
	int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
	if (fd < 0) {
		beeDebug("runtime state: socket 创建失败 %s", strerror(errno));
		return false;
	}
	/* 1 秒上限：服务卡住或应答慢时按「这次没刷新成功」处理，不拖住命令。 */
	struct timeval limit = {1, 0};
	setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit));
	setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof(limit));
	struct sockaddr_un address;
	memset(&address, 0, sizeof(address));
	address.sun_family = AF_UNIX;
	/* 抽象命名空间：sun_path[0] = 0，名字紧跟其后，不含结尾 NUL 计入长度。 */
	size_t nameLength = strlen(name);
	memcpy(address.sun_path + 1, name, nameLength);
	socklen_t addressLength = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + 1 + nameLength);
	if (connect(fd, (struct sockaddr *)&address, addressLength) != 0) {
		beeDebug("runtime state: 连接失败 %s", strerror(errno));
		close(fd);
		return false;
	}
	const char request[] = "snap\n";
	ssize_t ignored = write(fd, request, sizeof(request) - 1);
	(void)ignored;
	char response[1024];
	ssize_t length = read(fd, response, sizeof(response) - 1);
	close(fd);
	if (length <= 0) {
		beeDebug("runtime state: 无应答");
		return false;
	}
	response[length] = '\0';
	beeDebug("runtime state: %s", response);
	return strncmp(response, "ok ", 3) == 0;
}

/* ---------------- 分类 ---------------- */

static BeeKind beeClassifyWithElf(const BeeElf *elf, const char **reason) {
	if (beeElfHasAndroidNote(elf)) {
		if (reason != NULL) *reason = "android-note";
		return BEE_NONE;
	}
	char interp[PATH_MAX];
	const char *interpreter = beeElfInterp(elf, interp, sizeof(interp));
	if (interpreter != NULL) {
		if (strcmp(interpreter, BEE_GLIBC_INTERP) == 0) {
			if (reason != NULL) *reason = "glibc-interp";
			return BEE_GLIBC;
		}
		if (strcmp(interpreter, BEE_MUSL_INTERP) == 0) {
			if (reason != NULL) *reason = "musl-interp";
			return BEE_MUSL;
		}
		if (reason != NULL) *reason = "other-interp";
		return BEE_NONE;
	}
	if (beeElfGoLinux(elf)) {
		if (reason != NULL) *reason = "go-buildinfo";
		return BEE_GO_STATIC;
	}
	if (beeElfNeedsResolv(elf)) {
		if (reason != NULL) *reason = "resolv-clue";
		return BEE_STATIC;
	}
	if (reason != NULL) *reason = "no-clue";
	return BEE_NONE;
}

/* apt/dpkg 要写文件、跑 maintainer 脚本：只能在用户 rootfs 里执行。 */
static bool beeIsPackageManager(const char *path) {
	static const char *names[] = {"apt", "apt-get", "dpkg", "dpkg-deb", NULL};
	const char *slash = strrchr(path, '/');
	const char *name = slash == NULL ? path : slash + 1;
	for (int index = 0; names[index] != NULL; index++) {
		if (strcmp(name, names[index]) == 0) return true;
	}
	return false;
}

/*
 * 用户前缀分类：脚本与动态程序原生（路径由前缀重定向、库由 LD_LIBRARY_PATH 处理），
 * apt/dpkg 与静态 ELF 进 proot。结果按文件身份缓存，判定版本变化整体失效。
 */
static BeeKind beeClassifyUser(const char *path) {
	if (beeIsPackageManager(path)) return BEE_USER_PKG;
	struct stat info;
	if (stat(path, &info) != 0 || !S_ISREG(info.st_mode)) return BEE_NONE;
	int code = beeCacheLookup(&info);
	if (code >= 0) {
		beeDebug("%s user-cache=%d", path, code);
		return beeKindFromCode(code);
	}
	BeeElf elf;
	if (!beeElfOpen(path, &elf)) {
		/* 脚本等非 ELF：shebang 在 exec 入口处理，按原生走。 */
		beeDebug("%s user-script", path);
		beeCacheStore(&info, BEE_CODE_USER_DYNAMIC);
		return BEE_NONE;
	}
	char interp[PATH_MAX];
	const char *interpreter = beeElfInterp(&elf, interp, sizeof(interp));
	BeeKind kind;
	const char *reason;
	if (interpreter == NULL) {
		kind = BEE_USER_STATIC;
		reason = "user-static";
	} else if (strcmp(interpreter, BEE_GLIBC_INTERP) == 0) {
		/* 用户前缀下的 glibc：必须有 sysroot 的 loader，走外部程序跑法。 */
		kind = BEE_GLIBC;
		reason = "glibc-interp";
	} else if (strcmp(interpreter, BEE_MUSL_INTERP) == 0) {
		kind = BEE_MUSL;
		reason = "musl-interp";
	} else if (beeElfHasFakeRunpath(&elf)) {
		/* bionic 程序，但 RUNPATH 写死假前缀：走用户前缀跑法。 */
		kind = BEE_USER_PREFIX;
		reason = "user-prefix";
	} else {
		kind = BEE_NONE;
		reason = "user-dynamic";
	}
	beeElfClose(&elf);
	beeDebug("%s user-class=%d (%s)", path, (int)kind, reason);
	beeCacheStore(&info, beeCodeFrom(kind, reason));
	return kind;
}

/* 字面前缀比较：软链目标要按它自己的字符串切片，不能像 beePathUnderPrefix 那样先归一
 * （/data/data -> /data/user/0），否则判断通过、切片按字面长度就会错位，拼出垃圾路径。 */
static int beeLiteralUnder(const char *path, const char *prefix) {
	if (path == NULL || prefix == NULL || prefix[0] == '\0') return 0;
	size_t length = strlen(prefix);
	if (strncmp(path, prefix, length) != 0) return 0;
	return path[length] == '\0' || path[length] == '/';
}

/*
 * 软链里记的目标可能是 proot 里写下的假路径（install.sh 在用户前缀跑法里 `ln -sf` 就是这种）：
 * 目标在原生面解析不到，execve/access/stat 都会失败。这里把目标映射回真实路径。
 *
 * 调用点在 termux-exec 的 `access(X_OK)` 检查**之前**（见 termux-exec-bee.patch）：那条检查一旦失败，
 * 我们的 exec 入口根本不会被调用，所以修复必须发生在它之前。
 *
 * 只在「目标确实解析不到」时改写：正常软链保持原样，不改变它们的解析结果。
 */
int beeResolveGuestSymlink(const char *path, char *out, size_t size) {
	if (path == NULL || out == NULL || size == 0 || path[0] != '/') return 0;
	struct stat info;
	if (lstat(path, &info) != 0 || !S_ISLNK(info.st_mode)) return 0;
	/* 目标已经能解析：不动它，避免把正常软链改成另一条路径。 */
	if (stat(path, &info) == 0) return 0;
	/* 先存下 stat 的失败原因：后面 lstat/readlink 可能覆盖 errno。 */
	int resolution = errno;
	char target[PATH_MAX];
	ssize_t length = readlink(path, target, sizeof(target) - 1);
	if (length <= 0) return 0;
	target[length] = '\0';
	char mapped[PATH_MAX];
	if (beeLiteralUnder(target, BEE_TERMUX_FAKE_HOME)) {
		const char *home = beeEnv("BEE_TERMUX_HOME");
		if (home == NULL || home[0] == '\0') return 0;
		/*
		 * 收敛判据按软链自身位置：落在 home 下或用户前缀下是已知位置，直接映射；
		 * 其余位置无法判断属于哪个 home，映射过去可能执行另一个 home 的同名文件，
		 * 宁可失败也不执行错文件。
		 */
		if (!beePathUnderPrefix(path, home) && !beePathUnderUserPrefix(path)) {
			beeError("软链不在 home 或用户前缀下，不映射：%s -> %s", path, target);
			return 0;
		}
		snprintf(mapped, sizeof(mapped), "%s%s", home, target + sizeof(BEE_TERMUX_FAKE_HOME) - 1);
	} else if (beeLiteralUnder(target, BEE_TERMUX_FAKE_PREFIX)) {
		if (!beeMapExecPath(target, mapped, sizeof(mapped))) return 0;
	} else {
		/*
		 * 目标不是 proot 假路径，但整条软链确实解析不到（例如父目录不可搜索）。
		 * 改前这种情况完全静默，用户只拿到 shell 的 Permission denied，无从判断是哪条路径。
		 */
		if (resolution == 0) resolution = ENOENT;
		if (beePathUnderPrefix(target, BEE_TERMUX_FAKE_HOME) || beePathUnderPrefix(target, BEE_TERMUX_FAKE_PREFIX)) {
			/* 归一写法（/data/user/0/...）判断能过，但切片按字面长度会错位，所以只诊断、不映射。 */
			beeError("软链目标写成了 /data/user/0 形式，不映射（应写 /data/data/...）：%s -> %s", path, target);
		} else {
			beeError("软链目标不可达：%s -> %s（errno=%d: %s）", path, target, resolution, strerror(resolution));
		}
		return 0;
	}
	if (strcmp(mapped, target) == 0) return 0;
	if (stat(mapped, &info) != 0 || !S_ISREG(info.st_mode)) {
		/* 映射后依然不可达：把 errno 和目标写出来，别让用户只看到 shell 的原始报错。 */
		int failure = errno;
		beeError("软链目标不可达：%s -> %s，映射到 %s 后仍失败（errno=%d: %s）",
			path, target, mapped, failure, strerror(failure));
		return 0;
	}
	snprintf(out, size, "%s", mapped);
	beeDebug("%s symlink-target mapped: %s", path, mapped);
	return 1;
}

static BeeKind beeClassify(const char *path) {
	const char *prefix = beePrefix();
	if (beeIsSystemPath(path)) return BEE_NONE;
	if (prefix != NULL && beePathUnderPrefix(path, prefix)) return BEE_NONE;
	if (beePathUnderUserPrefix(path)) return beeClassifyUser(path);

	bool inLinuxDir = beeUnderLinuxDir(path);
	struct stat info;
	if (stat(path, &info) != 0 || !S_ISREG(info.st_mode)) return BEE_NONE;

	/* 缓存只存与路径无关的 ELF 判定（含「为什么是 NONE」）；专用目录的覆盖在查完缓存之后再做。 */
	int code = beeCacheLookup(&info);
	if (code >= 0) beeDebug("%s cache=%d", path, code);
	if (code < 0) {
		BeeElf elf;
		if (!beeElfOpen(path, &elf)) {
			/* 脚本等非 ELF 不写缓存：否则真实工作区会把大程序的条目挤出 64KB 上限。 */
			beeDebug("%s not-elf", path);
			return BEE_NONE;
		}
		const char *reason = "unknown";
		BeeKind kind = beeClassifyWithElf(&elf, &reason);
		beeElfClose(&elf);
		code = beeCodeFrom(kind, reason);
		beeDebug("%s class=%d (%s)", path, (int)kind, reason);
		beeCacheStore(&info, code);
	}
	if (inLinuxDir && code == BEE_CODE_NONE_NO_CLUE) {
		/* 约定目录只覆盖「无线索的静态 Linux」；Android 标记 / 其它解释器仍然原样。 */
		beeDebug("%s class=3 (linux-dir)", path);
		return BEE_STATIC;
	}
	return beeKindFromCode(code);
}

/* ---------------- 执行 ---------------- */

/* 核心 shell 目标（bash/sh/dash/zsh）：它们的子命令会读 PREFIX，按 shell 处理。 */
static bool beeShellTarget(const char *path) {
	static const char *names[] = {"bash", "sh", "dash", "zsh", NULL};
	const char *slash = strrchr(path, '/');
	const char *name = slash == NULL ? path : slash + 1;
	for (int index = 0; names[index] != NULL; index++) {
		if (strcmp(name, names[index]) == 0) return true;
	}
	return false;
}

static bool beeFileExists(const char *path) {
	struct stat info;
	return stat(path, &info) == 0 && S_ISREG(info.st_mode);
}

/* 目录判断单独一个函数：beeFileExists 只认普通文件，拿它判 home 会恒为假。 */
static bool beeDirectoryExists(const char *path) {
	struct stat info;
	return path != NULL && stat(path, &info) == 0 && S_ISDIR(info.st_mode);
}

/*
 * proot 的 PROOT_TMP_DIR 必须是已存在、可写的宿主目录；缺了就建 <core>/tmp。
 * 三个 proot 入口统一走这里，避免「新装运行时第一次走用户前缀跑法就起不来」。
 */
static bool beeProotTempDir(char *out, size_t size) {
	const char *tmp = beeEnv("TMPDIR");
	struct stat info;
	if (tmp != NULL && stat(tmp, &info) == 0 && S_ISDIR(info.st_mode) && access(tmp, W_OK) == 0) {
		snprintf(out, size, "%s", tmp);
		return true;
	}
	const char *core = beePrefix();
	if (core == NULL || core[0] == '\0') return false;
	snprintf(out, size, "%s/tmp", core);
	if (mkdir(out, 0700) != 0 && errno != EEXIST) return false;
	if (stat(out, &info) != 0 || !S_ISDIR(info.st_mode)) return false;
	return true;
}

/*
 * guest 的 /tmp：在 PROOT_TMP_DIR 下开专用子目录，proot 自己建的在途文件留在父目录，
 * guest 里清空 /tmp 不会删到它们。
 */
static bool beeGuestTempDir(char *out, size_t size) {
	char root[PATH_MAX];
	if (!beeProotTempDir(root, sizeof(root))) return false;
	int written = snprintf(out, size, "%s/guest-tmp", root);
	if (written < 0 || (size_t)written >= size) return false;
	if (mkdir(out, 0700) != 0 && errno != EEXIST) return false;
	return true;
}

/* ---------------- guest 环境构造 ---------------- */

/* 复制 envp，去掉 bionic 的预载与库路径：glibc/musl 进程不能带这两个。 */
static char **beeGuestEnv(char *const envp[], size_t capacity, size_t *countOut) {
	char **next = (char **)calloc(capacity, sizeof(char *));
	if (next == NULL) return NULL;
	size_t count = 0;
	for (size_t index = 0; envp != NULL && envp[index] != NULL && count + 1 < capacity; index++) {
		if (strncmp(envp[index], "LD_PRELOAD=", 11) == 0) continue;
		if (strncmp(envp[index], "LD_LIBRARY_PATH=", 16) == 0) continue;
		next[count++] = envp[index];
	}
	next[count] = NULL;
	*countOut = count;
	return next;
}

static bool beeGuestEnvSet(char **env, size_t *count, size_t capacity, const char *key, const char *value) {
	if (value == NULL || *count + 2 > capacity) return false;
	size_t keyLength = strlen(key);
	for (size_t index = 0; index < *count; index++) {
		if (strncmp(env[index], key, keyLength) != 0 || env[index][keyLength] != '=') continue;
		size_t size = keyLength + 1 + strlen(value) + 1;
		char *entry = (char *)malloc(size);
		if (entry == NULL) return false;
		snprintf(entry, size, "%s=%s", key, value);
		env[index] = entry;
		return true;
	}
	size_t size = keyLength + 1 + strlen(value) + 1;
	char *entry = (char *)malloc(size);
	if (entry == NULL) return false;
	snprintf(entry, size, "%s=%s", key, value);
	env[(*count)++] = entry;
	return true;
}

static const char *beeGuestEnvGet(char *const env[], size_t count, const char *key) {
	size_t keyLength = strlen(key);
	for (size_t index = 0; index < count; index++) {
		if (strncmp(env[index], key, keyLength) == 0 && env[index][keyLength] == '=') return env[index] + keyLength + 1;
	}
	return NULL;
}

/* 目录存在且可写；不满足就换成 fallback（fallback 由调用方保证存在）。 */
static void beeGuestEnvNormalizeDir(char **env, size_t *count, size_t capacity, const char *key, const char *fallback) {
	const char *value = beeGuestEnvGet(env, *count, key);
	struct stat info;
	if (value != NULL && stat(value, &info) == 0 && S_ISDIR(info.st_mode) && access(value, W_OK) == 0) return;
	beeGuestEnvSet(env, count, capacity, key, fallback);
}

/*
 * 外部程序跑法的 PATH 把 /usr/bin 放最前，并按路径段去重（不能用子串判重：
 * 真实 PATH 里的 ".../runtime/usr/bin" 会让 strstr("/usr/bin") 假命中）。
 *
 * 为什么放最前而不是末尾：外部程序跑法绑的是 sysroot 的 /lib，bionic 可执行在这里本来就
 * 跑不起来（缺 libandroid-support 等）；让 bionic 目录优先只会让 gcc 按名字找到
 * bionic 的 ld/as 然后 CANNOT LINK。bionic 自己的编译链在 Agent shell 里用，不受影响。
 */
static void beeGuestEnvPrependPath(char **env, size_t *count, size_t capacity, const char *first) {
	const char *value = beeGuestEnvGet(env, *count, "PATH");
	char result[PATH_MAX * 2];
	size_t used = 0;
	size_t firstLength = strlen(first);
	int written = snprintf(result, sizeof(result), "%s", first);
	if (written < 0) return;
	used = (size_t)written;
	const char *cursor = value != NULL ? value : "";
	while (*cursor != '\0' && used + 1 < sizeof(result)) {
		const char *colon = strchr(cursor, ':');
		size_t length = colon == NULL ? strlen(cursor) : (size_t)(colon - cursor);
		if (length > 0 && (length != firstLength || strncmp(cursor, first, length) != 0)) {
			written = snprintf(result + used, sizeof(result) - used, ":%.*s", (int)length, cursor);
			if (written < 0) break;
			used += (size_t)written;
		}
		if (colon == NULL) break;
		cursor = colon + 1;
	}
	beeGuestEnvSet(env, count, capacity, "PATH", result);
}

/** 启动 proot 执行 target；成功时不返回，失败返回 false（原因已打印）。 */
static void beeBindResolvIfPresent(char **next, size_t *count, const char *prefix);

static bool beeRunProotExternal(BeeKind kind, const char *path, char *const argv[], char *const envp[]) {
	const char *prefix = beePrefix();
	if (prefix == NULL) {
		beeError("运行时前缀未知（缺少 PREFIX），无法启动兼容层。");
		return false;
	}

	char proot[PATH_MAX], loader[PATH_MAX], sysroot[PATH_MAX];
	snprintf(proot, sizeof(proot), "%s/%s", prefix, BEE_PROOT_NAME);
	snprintf(loader, sizeof(loader), "%s/%s", prefix, BEE_LOADER_NAME);
	snprintf(sysroot, sizeof(sysroot), "%s/%s", prefix, BEE_SYSROOT_NAME);
	if (!beeFileExists(proot)) {
		beeError("运行时缺少兼容层程序（%s），请升级 App。", proot);
		return false;
	}
	if (!beeFileExists(loader)) {
		beeError("运行时缺少兼容层加载器（%s），请升级 App。", loader);
		return false;
	}
	/* best-effort：拿不到状态只记 debug，拒绝执行的条件只有「没有文件可用」。 */
	beeRefreshRuntime();

	size_t argc = 0;
	while (argv[argc] != NULL) argc++;
	/* 槽位：目标 + 参数 + 绑定。加了 /bin/bash 与既有 bind 后留出余量，别卡在边界上。 */
	size_t capacity = argc + 56;
	char **next = (char **)calloc(capacity, sizeof(char *));
	if (next == NULL) {
		beeError("内存不足，无法启动兼容层。");
		return false;
	}
	size_t count = 0;
	next[count++] = proot;
	next[count++] = "--kill-on-exit";
	char bindUsr[PATH_MAX + 16], bindLib[PATH_MAX + 16], bindEtc[PATH_MAX + 8];
	char bindEnv[PATH_MAX + 32], bindFakePrefix[PATH_MAX + 64], envHost[PATH_MAX];
	char bindBash[PATH_MAX + 32], bashHost[PATH_MAX];
	char bindRoot[PATH_MAX * 3 + 32], bindHome[PATH_MAX * 2 + 32];
	/*
	 * 合并 /usr（Debian 13 本来就是）：sysroot 的真实文件全在 usr/ 下，/lib 也指向 usr/lib。
	 * 先绑 /usr，再绑单独文件——proot 后绑覆盖前绑，否则 /usr/bin/env 会被 /usr 盖掉。
	 */
	snprintf(bindUsr, sizeof(bindUsr), "%s/usr:/usr", sysroot);
	snprintf(bindLib, sizeof(bindLib), "%s/usr/lib:/lib", sysroot);
	snprintf(bindEtc, sizeof(bindEtc), "%s/etc:/etc", sysroot);
	next[count++] = "-b";
	next[count++] = bindUsr;
	next[count++] = "-b";
	next[count++] = bindLib;
	next[count++] = "-b";
	next[count++] = bindEtc;
	/*
	 * 视图前缀：假前缀、/usr/bin/env、/bin/bash 同取这一个前缀。
	 * 默认核心前缀；用户前缀就绪（bin/env 与 bin/bash 都可执行）时取用户前缀，
	 * 让 pkg/apt 和写死假前缀的脚本落到用户前缀。任一项缺失回退核心，保证引擎还能起。
	 */
	const char *view = prefix;
	const char *userPrefix = beeUserPrefix();
	if (userPrefix != NULL && userPrefix[0] != '\0') {
		char userEnv[PATH_MAX], userBash[PATH_MAX];
		snprintf(userEnv, sizeof(userEnv), "%s/bin/env", userPrefix);
		snprintf(userBash, sizeof(userBash), "%s/bin/bash", userPrefix);
		if (beeExecutableExists(userEnv) && beeExecutableExists(userBash)) view = userPrefix;
	}
	/*
	 * 所有外来程序分类都要这条：scripts 用 #!/usr/bin/env X 或 Termux 假前缀 shebang。
	 * proot 会给不存在的 guest 目录建 glue，所以宿主机有 env 就够；必须排在 /usr 之后。
	 */
	snprintf(envHost, sizeof(envHost), "%s/bin/env", view);
	if (!beeFileExists(envHost)) {
		beeError("运行时缺少 /usr/bin/env 的替代程序（%s），请升级 App。", envHost);
		return false;
	}
	snprintf(bindEnv, sizeof(bindEnv), "%s:/usr/bin/env", envHost);
	next[count++] = "-b";
	next[count++] = bindEnv;
	/*
	 * /bin/bash：内核按 shebang 显式找这个路径，guest 的 /bin 是 Android 的 /bin -> /system/bin，
	 * 里面没有 bash。绑视图前缀这一份；它的库解析靠 RUNPATH 里的假前缀兜底（构建期 patchElfRpaths
	 * 给 bionic ELF 加的那条），所以不能用「裸绑」的旧结论判断它跑不起来。
	 */
	snprintf(bashHost, sizeof(bashHost), "%s/bin/bash", view);
	if (beeFileExists(bashHost)) {
		snprintf(bindBash, sizeof(bindBash), "%s:/bin/bash", bashHost);
		next[count++] = "-b";
		next[count++] = bindBash;
	}
	/*
	 * 假前缀根绑到持久 rootfs：cache/apt、files/home 都在 /data/data/com.termux 下，
	 * 不绑这一条 proot 会给它们建临时 glue，写进去的内容随进程退出消失。
	 * 根在前、叶子在后（proot 后绑覆盖前绑）。
	 */
	const char *rootfs = beeEnv("BEE_TERMUX_ROOTFS");
	if (rootfs != NULL && beeDirectoryExists(rootfs)) {
		snprintf(bindRoot, sizeof(bindRoot), "%s%s:%s", rootfs, BEE_TERMUX_FAKE_ROOT, BEE_TERMUX_FAKE_ROOT);
		next[count++] = "-b";
		next[count++] = bindRoot;
	}
	snprintf(bindFakePrefix, sizeof(bindFakePrefix), "%s:%s", view, BEE_TERMUX_FAKE_PREFIX);
	next[count++] = "-b";
	next[count++] = bindFakePrefix;
	/*
	 * 外部程序原来没有 HOME 绑定：有了根绑定后，写假 home 会落到 rootfs 里的空 home，
	 * 用户在 App 的 data/home 看不到。宿主 HOME 存在就绑上去。
	 */
	const char *externalHome = beeEnv("BEE_TERMUX_HOME");
	if (externalHome != NULL && beeDirectoryExists(externalHome)) {
		snprintf(bindHome, sizeof(bindHome), "%s:%s", externalHome, BEE_TERMUX_FAKE_HOME);
		next[count++] = "-b";
		next[count++] = bindHome;
	}
	/*
	 * Debian 的 gcc 元包只给 /usr/bin/gcc，没有 cc；build script 按名字调 cc 时会落到
	 * 用户前缀的 bionic cc（CANNOT LINK libclang-cpp.so）。装了工具链就把 gcc 绑成 cc。
	 */
	char bindCc[PATH_MAX + 32], ccHost[PATH_MAX];
	snprintf(ccHost, sizeof(ccHost), "%s/usr/bin/gcc", sysroot);
	if (beeFileExists(ccHost)) {
		snprintf(bindCc, sizeof(bindCc), "%s:/usr/bin/cc", ccHost);
		next[count++] = "-b";
		next[count++] = bindCc;
	}
	char bindTmp[PATH_MAX * 2 + 16], guestTmp[PATH_MAX];
	if (!beeGuestTempDir(guestTmp, sizeof(guestTmp))) {
		beeError("无法准备兼容层临时目录（guest-tmp）。");
		return false;
	}
	snprintf(bindTmp, sizeof(bindTmp), "%s:/tmp", guestTmp);
	next[count++] = "-b";
	next[count++] = bindTmp;
	beeBindResolvIfPresent(next, &count, prefix);
	// proot 5.1 不支持 `--` 分隔符：选项之后直接跟目标程序（绝对路径，不会被当成选项）。
	next[count++] = (char *)path;
	for (size_t index = 1; index < argc; index++) next[count++] = argv[index];
	next[count] = NULL;

	/*
	 * guest 环境：去掉 bionic 的 LD_PRELOAD/LD_LIBRARY_PATH；TMPDIR/HOME 必须是真实
	 * 可写目录；PATH 末尾补 /usr/bin（gcc/as 这类工具在这个位置）。
	 * 注意 proot 必须用裸 syscall 启动：libc execve 会被 termux-exec 拦截，把环境按 core
	 * 目标重写一遍（LD_LIBRARY_PATH 指回 <core>/lib，glibc 的 cc1 会拿到 bionic libz）。
	 */
	char loaderEnv[PATH_MAX + 16], tmpEnv[PATH_MAX + 16];
	size_t envCount = 0;
	char **nextEnv = beeGuestEnv(envp, 96, &envCount);
	if (nextEnv == NULL) {
		beeError("内存不足，无法启动兼容层。");
		return false;
	}
	char tmpDir[PATH_MAX];
	if (!beeProotTempDir(tmpDir, sizeof(tmpDir))) {
		beeError("无法准备兼容层临时目录（PROOT_TMP_DIR）。");
		return false;
	}
	const char *home = beeEnv("BEE_TERMUX_HOME");
	const char *homeFallback = (home != NULL && beeDirectoryExists(home)) ? home : tmpDir;
	beeGuestEnvSet(nextEnv, &envCount, 96, "TMPDIR", "/tmp");
	beeGuestEnvNormalizeDir(nextEnv, &envCount, 96, "HOME", homeFallback);
	beeGuestEnvPrependPath(nextEnv, &envCount, 96, "/usr/bin");
	snprintf(loaderEnv, sizeof(loaderEnv), "%s", loader);
	snprintf(tmpEnv, sizeof(tmpEnv), "%s", tmpDir);
	beeGuestEnvSet(nextEnv, &envCount, 96, "PROOT_LOADER", loaderEnv);
	beeGuestEnvSet(nextEnv, &envCount, 96, "PROOT_TMP_DIR", tmpEnv);
	/*
	 * glue 的建立条件不能依赖宿主根目录 mkdir 的 errno：安卓 SELinux 让 stat 别的应用的
	 * data 目录返回 EACCES、同路径 mkdir 返回 EEXIST，proot 把「已存在」当成有 glue，
	 * 绑定装上但占位目录没建，运行时落回被拒目录（not found）。该变量让 proot 直接用
	 * 自己的 glue 目录，不再往宿主根造占位。
	 */
	beeGuestEnvSet(nextEnv, &envCount, 96, "PROOT_DONT_POLLUTE_ROOTFS", "1");
	nextEnv[envCount] = NULL;

	beeDebug("exec proot(external): target=%s kind=%d", path, (int)kind);
	syscall(SYS_execve, proot, next, nextEnv);
	beeError("无法启动兼容层（proot）：%s", strerror(errno));
	return false;
}

static char *beeResolveCommand(const char *command, char *buffer, size_t size);

/*
 * 用户 rootfs 里的 proot：用户用 pkg/apt 装的包、包内脚本都是按 Termux 根
 * （/data/data/com.termux/files/...）写的，只有把 rootfs 当 / 才成立。
 * 只用于安装（apt/dpkg）和静态程序；普通动态程序走原生快路径。
 */
static bool beeRunProotTermuxRoot(BeeKind kind, const char *path, char *const argv[], char *const envp[]) {
	const char *rootfs = beeEnv("BEE_TERMUX_ROOTFS");
	const char *core = beePrefix();
	const char *termuxPrefix = "/data/data/com.termux/files/usr";
	const char *termuxHome = "/data/data/com.termux/files/home";
	if (rootfs == NULL) {
		beeError("用户 Termux 环境未就绪（缺少 BEE_TERMUX_ROOTFS），请重新打开 App。");
		return false;
	}
	if (core == NULL) {
		beeError("运行时前缀未知（缺少 PREFIX），无法启动兼容层。");
		return false;
	}
	if (!beePathUnderPrefix(path, rootfs)) {
		beeError("程序不在用户 Termux 根目录里：%s", path);
		return false;
	}
	char proot[PATH_MAX], loader[PATH_MAX];
	snprintf(proot, sizeof(proot), "%s/%s", core, BEE_PROOT_NAME);
	snprintf(loader, sizeof(loader), "%s/%s", core, BEE_LOADER_NAME);
	if (!beeFileExists(proot)) {
		beeError("运行时缺少兼容层程序（%s），请升级 App。", proot);
		return false;
	}
	if (!beeFileExists(loader)) {
		beeError("运行时缺少兼容层加载器（%s），请升级 App。", loader);
		return false;
	}
	/* 这种跑法不需要刷新：apt/dpkg 走 netd，静态 ELF 读的 rootfs/etc 由 RuntimeDns 写好。 */

	/* 用户 rootfs 里的 tmp；home 优先把宿主的 data/home 绑进去，工具配置两边一致。 */
	char homePath[PATH_MAX], homeBind[PATH_MAX * 2], tmpPath[PATH_MAX];
	char homeAlias[PATH_MAX * 2 + 16], prefixAlias[PATH_MAX * 3 + 32], bashAlias[PATH_MAX * 3 + 32];
	const char *hostHome = beeEnv("BEE_TERMUX_HOME");
	int bindHome = beeDirectoryExists(hostHome) ? 1 : 0;
	if (bindHome) {
		snprintf(homeBind, sizeof(homeBind), "%s:%s", hostHome, termuxHome);
	} else {
		snprintf(homePath, sizeof(homePath), "%s%s", rootfs, termuxHome);
		mkdir(homePath, 0700);
	}
	snprintf(tmpPath, sizeof(tmpPath), "%s%s/tmp", rootfs, termuxPrefix);
	mkdir(tmpPath, 0700);
	/* apt 的 Dir::Cache 在 /data/data/com.termux/cache，由 App 侧 ensureBaseDirs 建好。 */

	size_t argc = 0;
	while (argv[argc] != NULL) argc++;
	/* 槽位：目标 + 参数 + 绑定（含 L2 两条与 /bin/bash）。 */
	size_t capacity = argc + 56;
	char **next = (char **)calloc(capacity, sizeof(char *));
	if (next == NULL) {
		beeError("内存不足，无法启动兼容层。");
		return false;
	}
	size_t count = 0;
	next[count++] = proot;
	next[count++] = "--kill-on-exit";
	next[count++] = "-r";
	next[count++] = (char *)rootfs;
	/* 不指定工作目录时 proot 每次 apt/dpkg 都打一行 can't chdir 警告。 */
	next[count++] = "-w";
	next[count++] = (char *)"/";
	static const char *bindDirs[] = {"/system", "/dev", "/proc", "/sys", "/apex", "/vendor", "/product", "/odm", NULL};
	for (int index = 0; bindDirs[index] != NULL; index++) {
		char *bind = (char *)malloc(PATH_MAX + 8);
		if (bind == NULL) continue;
		snprintf(bind, PATH_MAX + 8, "%s:%s", bindDirs[index], bindDirs[index]);
		next[count++] = "-b";
		next[count++] = bind;
	}
	/*
	 * Android 12+ 的 linker 要读 /linkerconfig/ld.config.txt；目录本身对 App 不可读，
	 * 直接绑文件才成立（否则 guest 里每个进程都往 stderr 打一行 linker 警告）。
	 */
	if (access("/linkerconfig/ld.config.txt", R_OK) == 0) {
		next[count++] = "-b";
		next[count++] = (char *)"/linkerconfig/ld.config.txt:/linkerconfig/ld.config.txt";
	}
	if (bindHome) {
		next[count++] = "-b";
		next[count++] = homeBind;
	}
	/*
	 * L2：真实路径也要在 guest 里可见。A′ 之后 $HOME 派生的产物、以及 rewrite 过的 shebang，
	 * 记的都是真实宿主路径；-r 的 guest 根是 rootfs，没有这些目录，不绑就解析不到。
	 * 只加同路径别名，不动既有绑定（假 home / 假前缀仍指向原来的地方）。
	 */
	if (bindHome) {
		snprintf(homeAlias, sizeof(homeAlias), "%s:%s", hostHome, hostHome);
		next[count++] = "-b";
		next[count++] = homeAlias;
		beeDebug("bind host view: %s", homeAlias);
	}
	snprintf(prefixAlias, sizeof(prefixAlias), "%s%s:%s%s", rootfs, termuxPrefix, rootfs, termuxPrefix);
	next[count++] = "-b";
	next[count++] = prefixAlias;
	beeDebug("bind host view: %s", prefixAlias);
	/*
	 * /bin/bash 绑 rootfs 里 Termux 前缀的那份：-r 的 guest 根是 rootfs，核心真实路径在这里不可见，
	 * 绑核心 bash 会 ENOENT；rootfs bash 的 RUNPATH 是假前缀绝对路径，在 guest 里就指向它自己。
	 */
	char bashSource[PATH_MAX * 2 + 32];
	snprintf(bashSource, sizeof(bashSource), "%s%s/bin/bash", rootfs, termuxPrefix);
	if (beeFileExists(bashSource)) {
		snprintf(bashAlias, sizeof(bashAlias), "%s:/bin/bash", bashSource);
		next[count++] = "-b";
		next[count++] = bashAlias;
	}
	char bindTmp[PATH_MAX * 2 + 16], guestTmp[PATH_MAX];
	if (!beeGuestTempDir(guestTmp, sizeof(guestTmp))) {
		beeError("无法准备兼容层临时目录（guest-tmp）。");
		return false;
	}
	snprintf(bindTmp, sizeof(bindTmp), "%s:/tmp", guestTmp);
	next[count++] = "-b";
	next[count++] = bindTmp;
	/* rootfs 里的路径：proot 起来后看到的就是 /data/data/...。两种等价写法长度差 2，
	 * 先把 path 与 rootfs 都归一再切，不能直接用原串长度偏移。 */
	char canonPath[PATH_MAX], canonRootfs[PATH_MAX];
	const char *guest = beeCanonicalPath(path, canonPath, sizeof(canonPath))
			+ strlen(beeCanonicalPath(rootfs, canonRootfs, sizeof(canonRootfs)));
	next[count++] = (char *)guest;
	for (size_t index = 1; index < argc; index++) next[count++] = argv[index];
	next[count] = NULL;

	char **nextEnv = (char **)calloc(24, sizeof(char *));
	if (nextEnv == NULL) {
		beeError("内存不足，无法启动兼容层。");
		return false;
	}
	size_t envCount = 0;
	char loaderEnv[PATH_MAX + 16], tmpEnv[PATH_MAX + 16];
	snprintf(loaderEnv, sizeof(loaderEnv), "PROOT_LOADER=%s", loader);
	char prootTmpDir[PATH_MAX];
	if (!beeProotTempDir(prootTmpDir, sizeof(prootTmpDir))) {
		beeError("无法准备兼容层临时目录（PROOT_TMP_DIR）。");
		return false;
	}
	snprintf(tmpEnv, sizeof(tmpEnv), "PROOT_TMP_DIR=%s", prootTmpDir);
	char homeEnv[PATH_MAX + 8];
	nextEnv[envCount++] = loaderEnv;
	nextEnv[envCount++] = tmpEnv;
	nextEnv[envCount++] = (char *)"PATH=/data/data/com.termux/files/usr/bin:/system/bin";
	nextEnv[envCount++] = (char *)"PREFIX=/data/data/com.termux/files/usr";
	/*
	 * HOME 用真实宿主 home（v8.4 A′）：$HOME 会进入工具产出的持久文件（install.sh 的 ln -sf、
	 * pip/npm 配置、postinst 写的绝对路径）。记成假 home 的话这些文件出了 proot 就解析不到——
	 * 软链执行表现为 ENOENT(127)，名字被别的应用占着时是 EACCES(126)。
	 * 假 home 的 bind 保留，程序里写死假路径的场景照常；PREFIX 仍是假前缀。
	 */
	const char *guestHome = termuxHome;
	if (bindHome) guestHome = hostHome;
	snprintf(homeEnv, sizeof(homeEnv), "HOME=%s", guestHome);
	nextEnv[envCount++] = homeEnv;
	nextEnv[envCount++] = (char *)"TMPDIR=/tmp";
	nextEnv[envCount++] = (char *)"TERMUX__PREFIX=/data/data/com.termux/files/usr";
	const char *lang = beeEnv("LANG");
	if (lang != NULL) {
		char *entry = (char *)malloc(strlen(lang) + 8);
		if (entry != NULL) {
			snprintf(entry, strlen(lang) + 8, "LANG=%s", lang);
			nextEnv[envCount++] = entry;
		}
	}
	nextEnv[envCount] = NULL;

	beeDebug("exec proot(termux-root): target=%s kind=%d", path, (int)kind);
	syscall(SYS_execve, proot, next, nextEnv);
	beeError("无法启动用户 Termux 环境（proot）：%s", strerror(errno));
	return false;
}

/*
 * 把本次刷新的 resolv.conf 绑进 guest 的 /etc：源文件不存在时跳过。
 *
 * 源文件缺失时 proot 会因为绑定源不存在直接报错；跳过才能保证「文件缺失也放行」，
 * 让程序自己报 DNS 错误。
 */
static void beeBindResolvIfPresent(char **next, size_t *count, const char *prefix) {
	static const char target[] = "/etc/resolv.conf";
	char source[PATH_MAX];
	snprintf(source, sizeof(source), "%s/etc/resolv.conf", prefix);
	if (access(source, R_OK) != 0) {
		beeDebug("resolv.conf 不存在，跳过绑定：%s", source);
		return;
	}
	char *bind = (char *)malloc(PATH_MAX + sizeof(target) + 2);
	if (bind == NULL) return;
	snprintf(bind, PATH_MAX + sizeof(target) + 2, "%s:%s", source, target);
	next[(*count)++] = "-b";
	next[(*count)++] = bind;
}
/*
 * 用户前缀跑法：不 -r（guest 的根仍是宿主 /），把真实用户前缀绑到 Termux 假前缀。
 *
 * 用户前缀的 bionic 程序（例如核心 bash）会从这里再起 glibc 子进程（java/rustc），
 * 所以除了假前缀与宿主路径，还要绑 sysroot 的 loader/libc/NSS 与 guest 的 /tmp。
 */
static bool beeRunProotUserPrefix(BeeKind kind, const char *path, char *const argv[], char *const envp[]) {
	static const char *fakeHome = "/data/data/com.termux/files/home";
	const char *core = beePrefix();
	const char *user = beeUserPrefix();
	const char *hostHome = beeEnv("BEE_TERMUX_HOME");
	if (core == NULL) {
		beeError("运行时前缀未知（缺少 PREFIX），无法启动兼容层。");
		return false;
	}
	if (user == NULL || user[0] == '\0') {
		beeError("用户 Termux 环境未就绪（缺少 BEE_TERMUX_USER_PREFIX），请重新打开 App。");
		return false;
	}
	if (!beePathUnderPrefix(path, user)) {
		beeError("程序不在用户 Termux 前缀里：%s", path);
		return false;
	}
	char proot[PATH_MAX], loader[PATH_MAX];
	snprintf(proot, sizeof(proot), "%s/%s", core, BEE_PROOT_NAME);
	snprintf(loader, sizeof(loader), "%s/%s", core, BEE_LOADER_NAME);
	if (!beeFileExists(proot)) {
		beeError("运行时缺少兼容层程序（%s），请升级 App。", proot);
		return false;
	}
	if (!beeFileExists(loader)) {
		beeError("运行时缺少兼容层加载器（%s），请升级 App。", loader);
		return false;
	}
	/* 用户前缀跑法的消费者是 Termux 编译、写死 $PREFIX 的库（c-ares/ldns）：进 proot 前刷一次；
	 * 失败只记 debug、继续执行（bionic 程序本身走 netd）。 */
	beeRefreshRuntime();

	size_t argc = 0;
	while (argv[argc] != NULL) argc++;
	size_t capacity = argc + 56;
	char **next = (char **)calloc(capacity, sizeof(char *));
	if (next == NULL) {
		beeError("内存不足，无法启动兼容层。");
		return false;
	}
	size_t count = 0;
	next[count++] = proot;
	next[count++] = "--kill-on-exit";
	static const char *bindDirs[] = {"/system", "/dev", "/proc", "/sys", "/apex", "/vendor", "/product", "/odm", NULL};
	for (int index = 0; bindDirs[index] != NULL; index++) {
		char *bind = (char *)malloc(PATH_MAX + 8);
		if (bind == NULL) continue;
		snprintf(bind, PATH_MAX + 8, "%s:%s", bindDirs[index], bindDirs[index]);
		next[count++] = "-b";
		next[count++] = bind;
	}
	if (access("/linkerconfig/ld.config.txt", R_OK) == 0) {
		next[count++] = "-b";
		next[count++] = (char *)"/linkerconfig/ld.config.txt:/linkerconfig/ld.config.txt";
	}
	char sysroot[PATH_MAX], guestTmp[PATH_MAX];
	char bindUsr[PATH_MAX + 16], bindLib[PATH_MAX + 16], bindEtc[PATH_MAX + 16];
	char bindEnv[PATH_MAX + 32], bindBash[PATH_MAX + 32], bashHost[PATH_MAX], bindTmp[PATH_MAX * 2 + 16];
	snprintf(sysroot, sizeof(sysroot), "%s/%s", core, BEE_SYSROOT_NAME);
	if (!beeGuestTempDir(guestTmp, sizeof(guestTmp))) {
		beeError("无法准备兼容层临时目录（guest-tmp）。");
		return false;
	}
	/*
	 * 这种跑法也会跑 glibc 子进程（核心 bash -> java/rustc）与 #!/usr/bin/env 脚本：
	 * 绑 loader/libc、NSS/CA 和用户前缀的 env，再给 guest 一个可写的 /tmp。
	 */
	snprintf(bindUsr, sizeof(bindUsr), "%s/usr:/usr", sysroot);
	snprintf(bindLib, sizeof(bindLib), "%s/usr/lib:/lib", sysroot);
	snprintf(bindEtc, sizeof(bindEtc), "%s/etc:/etc", sysroot);
	next[count++] = "-b";
	next[count++] = bindUsr;
	next[count++] = "-b";
	next[count++] = bindLib;
	next[count++] = "-b";
	next[count++] = bindEtc;
	/* 读 /etc/resolv.conf 的程序也覆盖一份（宿主 /etc 本来没有这个文件）。 */
	beeBindResolvIfPresent(next, &count, core);
	char bindUser[PATH_MAX * 2 + 64], bindHome[PATH_MAX * 2 + 64];
	/*
	 * 假前缀根绑到持久 rootfs：用户前缀下的程序读 /data/data/com.termux/cache 等路径时，
	 * 拿到的是 rootfs 里的持久文件，而不是每次会话新建的 glue。
	 */
	char bindRoot[PATH_MAX * 3 + 32];
	const char *rootfs = beeEnv("BEE_TERMUX_ROOTFS");
	if (rootfs != NULL && beeDirectoryExists(rootfs)) {
		snprintf(bindRoot, sizeof(bindRoot), "%s%s:%s", rootfs, BEE_TERMUX_FAKE_ROOT, BEE_TERMUX_FAKE_ROOT);
		next[count++] = "-b";
		next[count++] = bindRoot;
	}
	snprintf(bindUser, sizeof(bindUser), "%s:%s", user, BEE_TERMUX_FAKE_PREFIX);
	next[count++] = "-b";
	next[count++] = bindUser;
	if (hostHome != NULL && beeDirectoryExists(hostHome)) {
		snprintf(bindHome, sizeof(bindHome), "%s:%s", hostHome, fakeHome);
		next[count++] = "-b";
		next[count++] = bindHome;
	}
	/* env 必须取用户前缀的 coreutils：它的 RUNPATH 是假前缀绝对值，在这种跑法里解析到用户 lib；
	 * 核心前缀的 coreutils 用 $ORIGIN，在 proot 里拿不到核心 lib。 */
	snprintf(bindEnv, sizeof(bindEnv), "%s/bin/env:/usr/bin/env", user);
	char envHost[PATH_MAX];
	snprintf(envHost, sizeof(envHost), "%s/bin/env", user);
	if (beeFileExists(envHost)) {
		next[count++] = "-b";
		next[count++] = bindEnv;
	}
	/*
	 * /bin/bash 绑用户前缀这一份，不能绑核心那份：这种跑法里假前缀映射到用户前缀，
	 * 核心 bash 会拿到用户的库（跨前缀混配）。用户前缀 bash 的 RUNPATH 是假前缀绝对路径，
	 * 在 proot 里解析到用户 lib。
	 */
	snprintf(bashHost, sizeof(bashHost), "%s/bin/bash", user);
	if (beeFileExists(bashHost)) {
		snprintf(bindBash, sizeof(bindBash), "%s:/bin/bash", bashHost);
		next[count++] = "-b";
		next[count++] = bindBash;
	}
	snprintf(bindTmp, sizeof(bindTmp), "%s:/tmp", guestTmp);
	next[count++] = "-b";
	next[count++] = bindTmp;
	/* guest 里按假前缀路径执行；宿主路径仍然可见，cwd 不变。 */
	/* 同上：/data/data 与 /data/user/0 长度差 2，先归一取相对部分再拼假前缀。 */
	char guestPath[PATH_MAX], canonPath[PATH_MAX], canonUser[PATH_MAX];
	const char *guestRest = beeCanonicalPath(path, canonPath, sizeof(canonPath))
			+ strlen(beeCanonicalPath(user, canonUser, sizeof(canonUser)));
	snprintf(guestPath, sizeof(guestPath), "%s%s", BEE_TERMUX_FAKE_PREFIX, guestRest);
	next[count++] = guestPath;
	for (size_t index = 1; index < argc; index++) next[count++] = argv[index];
	next[count] = NULL;

	/*
	 * 从调用方环境复制，再覆盖 proot 里必须变的键（PREFIX/TERMUX__PREFIX/HOME/TMPDIR/PROOT_*）。
	 * PATH 原样继承：这条跑法不切根（proot 里的 / 就是宿主 /），调用方 PATH 在里面仍然成立；
	 * 重建会丢掉会话 wrappers 等目录（守卫失效），还会注入调用方没有的目录。
	 * 不能从零拼白名单：App 注入的 GIT_SSL_CAINFO/SSL_CERT_FILE/TZDIR/OPENSSL_CONF/镜像变量会在
	 * proot 里整体丢失。git 的 exec-path 不在这个名单里：核心 `bin/git` 是安装期生成的包装脚本，
	 * 自己按核心前缀给（见 RuntimeInstaller.ensureGitShim），不依赖调用方继承。
	 * beeGuestEnv 会去掉 LD_PRELOAD/LD_LIBRARY_PATH。
	 */
	size_t envCount = 0;
	char **nextEnv = beeGuestEnv(envp, 96, &envCount);
	if (nextEnv == NULL) {
		beeError("内存不足，无法启动兼容层。");
		return false;
	}
	char loaderEnv[PATH_MAX + 16], prootTmp[PATH_MAX + 16];
	snprintf(loaderEnv, sizeof(loaderEnv), "%s", loader);
	char prootTmpDir[PATH_MAX];
	if (!beeProotTempDir(prootTmpDir, sizeof(prootTmpDir))) {
		beeError("无法准备兼容层临时目录（PROOT_TMP_DIR）。");
		return false;
	}
	beeGuestEnvSet(nextEnv, &envCount, 96, "PREFIX", BEE_TERMUX_FAKE_PREFIX);
	beeGuestEnvSet(nextEnv, &envCount, 96, "TERMUX__PREFIX", BEE_TERMUX_FAKE_PREFIX);
	/*
	 * 同 A′：HOME 用真实宿主 home，$HOME 派生的持久文件才在原生面可解析。
	 * 假 home 的 bind 保留，写死假路径的程序照常；PREFIX 仍是假前缀。
	 */
	const char *guestHome = fakeHome;
	if (hostHome != NULL && beeDirectoryExists(hostHome)) guestHome = hostHome;
	beeGuestEnvSet(nextEnv, &envCount, 96, "HOME", guestHome);
	beeGuestEnvSet(nextEnv, &envCount, 96, "TMPDIR", "/tmp");
	beeGuestEnvSet(nextEnv, &envCount, 96, "PROOT_LOADER", loaderEnv);
	beeGuestEnvSet(nextEnv, &envCount, 96, "PROOT_TMP_DIR", prootTmpDir);
	/* 同 beeRunProotExternal：guest 目录不能依赖宿主根目录 mkdir 的 errno。 */
	beeGuestEnvSet(nextEnv, &envCount, 96, "PROOT_DONT_POLLUTE_ROOTFS", "1");
	nextEnv[envCount] = NULL;

	beeDebug("exec proot(user-prefix): target=%s kind=%d", guestPath, (int)kind);
	syscall(SYS_execve, proot, next, nextEnv);
	beeError("无法启动用户 Termux 兼容层（proot）：%s", strerror(errno));
	return false;
}

/* 假前缀解释器按脚本自身所在前缀换成真实路径。 */
static bool beeScriptInterpreter(const char *path, const char *interp, char *real, size_t size) {
	const char *base = NULL;
	const char *user = beeUserPrefix();
	const char *core = beeCorePrefix();
	if (user != NULL && beePathUnderPrefix(path, user)) base = user;
	else if (core != NULL && beePathUnderPrefix(path, core)) base = core;
	if (base != NULL) {
		snprintf(real, size, "%s%s", base, interp + sizeof(BEE_TERMUX_FAKE_PREFIX) - 1);
		return true;
	}
	return beeMapExecPath(interp, real, size) != 0;
}

/* 用真实解释器执行脚本；可选参数作为单个 argv 传入（和内核语义一致）。 */
static int beeExecScriptWith(const char *script, const char *real, const char *optionalArgs,
	char *const argv[], char *const envp[]) {
	size_t argc = 0;
	while (argv != NULL && argv[argc] != NULL) argc++;
	int extra = optionalArgs != NULL && optionalArgs[0] != '\0' ? 1 : 0;
	char **next = (char **)calloc(argc + 3 + (size_t)extra, sizeof(char *));
	if (next == NULL) return -1;
	size_t index = 0;
	next[index++] = (char *)real;
	if (extra) next[index++] = (char *)optionalArgs;
	next[index++] = (char *)script;
	for (size_t source = 1; source < argc; source++) next[index++] = argv[source];
	next[index] = NULL;
	beeExecNative(real, next, envp, beePathUnderUserPrefix(real));
	return -1;
}

/*
 * 假前缀 shebang：换真实解释器执行。
 * 只改写用户前缀脚本（用户可写、改完以后内核直接能跑）；核心脚本在安装期已改写过，
 * 核心脚本每次直接 exec 解释器，不落盘。可选参数两条路径都保留。
 */
static int beeExecScript(const char *path, char *const argv[], char *const envp[]) {
	char interp[PATH_MAX], optional[PATH_MAX];
	if (!beeReadShebangLine(path, interp, sizeof(interp), optional, sizeof(optional))) return 0;
	if (!beePathUnderPrefix(interp, BEE_TERMUX_FAKE_PREFIX)) return 0;
	char real[PATH_MAX];
	if (!beeScriptInterpreter(path, interp, real, sizeof(real))) return 0;
	if (beePathUnderUserPrefix(path)) beeRewriteShebang(path, real, optional);
	return beeExecScriptWith(path, real, optional, argv, envp);
}

/*
 * 脚本头行 #!/usr/bin/env <参数>：Android 没有 /usr/bin/env，内核直接 exec 会 ENOENT。
 * 这里直接 exec 目标前缀的 bin/env，把 shebang 余下部分按内核语义整段交给它：
 * -S 拆词、VAR=... 赋值、-i 这些都由 env 自己处理，不在我们这里再实现一套解析。
 */
static int beeExecEnvShebang(const char *path, char *const argv[], char *const envp[]) {
	char interp[PATH_MAX], optional[PATH_MAX];
	if (!beeReadShebangLine(path, interp, sizeof(interp), optional, sizeof(optional))) return 0;
	if (strcmp(interp, "/usr/bin/env") != 0) return 0;
	const char *user = beeUserPrefix();
	const char *core = beeCorePrefix();
	const char *first = core;
	const char *second = user;
	if (user != NULL && beePathUnderPrefix(path, user)) {
		first = user;
		second = core;
	}
	char envPath[PATH_MAX];
	envPath[0] = '\0';
	const char *bases[2] = {first, second};
	for (int slot = 0; slot < 2 && envPath[0] == '\0'; slot++) {
		if (bases[slot] == NULL) continue;
		snprintf(envPath, sizeof(envPath), "%s/bin/env", bases[slot]);
		if (access(envPath, X_OK) != 0) envPath[0] = '\0';
	}
	if (envPath[0] == '\0') return 0;
	size_t argc = 0;
	while (argv != NULL && argv[argc] != NULL) argc++;
	int extra = optional[0] != '\0' ? 1 : 0;
	char **next = (char **)calloc(argc + 4 + (size_t)extra, sizeof(char *));
	if (next == NULL) return -1;
	size_t index = 0;
	next[index++] = envPath;
	if (extra) next[index++] = optional;
	next[index++] = (char *)path;
	for (size_t source = 1; source < argc; source++) next[index++] = argv[source];
	next[index] = NULL;
	beeExecNative(envPath, next, envp, beePathUnderUserPrefix(envPath));
	return -1;
}

/*
 * `#!/bin/bash` 脚本（只在原生面调用）：宿主的 /bin 是 Android 的 /bin -> /system/bin，里面没有
 * bash，内核按 shebang 找 /bin/bash 会 ENOENT。这里换成「当前脚本所属前缀」的 bash 执行：
 *
 * - 用户前缀脚本（可写、属于 Termux 用户环境）→ 用户前缀 bash：`beeExecNative(userTarget=1)`
 *   会注入 `LD_LIBRARY_PATH=<userPrefix>/lib` 与 `PREFIX=<userPrefix>`，与用户前缀里的动态程序
 *   跑法一致；
 * - 其它位置（核心前缀、data/home、~/.local、/tmp）→ 核心 bash。
 *
 * proot 里不要走这个分支：三种跑法各自把「自己前缀的 bash」绑到 guest `/bin/bash`，在这里改写
 * 会拿错前缀的 bash（根跑法里核心真实路径不可见、用户前缀跑法会命中 core bash）。
 * 只处理 /bin/bash；`#!/usr/bin/env bash` 走 beeExecEnvShebang。
 */
static int beeExecBashShebang(const char *path, char *const argv[], char *const envp[]) {
	char interp[PATH_MAX], optional[PATH_MAX];
	if (!beeReadShebangLine(path, interp, sizeof(interp), optional, sizeof(optional))) return 0;
	if (strcmp(interp, "/bin/bash") != 0) return 0;
	int userTarget = beePathUnderUserPrefix(path);
	const char *prefix = userTarget ? beeUserPrefix() : beeCorePrefix();
	if (prefix == NULL || prefix[0] == '\0') return 0;
	char bash[PATH_MAX];
	snprintf(bash, sizeof(bash), "%s/bin/bash", prefix);
	if (!beeFileExists(bash)) {
		beeError("运行时缺少 %s，无法执行 %s；请升级 App。", bash, path);
		return 0;
	}
	return beeExecScriptWith(path, bash, optional, argv, envp);
}

/* 已经在兼容层里：直接 exec，不能再起 proot。 */
static bool beeExecInLayer(const char *path, char *const argv[], char *const envp[]) {
	BeeElf elf;
	if (beeElfOpen(path, &elf)) {
		char interp[PATH_MAX];
		const char *interpreter = beeElfInterp(&elf, interp, sizeof(interp));
		if (interpreter != NULL
			&& (strcmp(interpreter, BEE_GLIBC_INTERP) == 0 || strcmp(interpreter, BEE_MUSL_INTERP) == 0)
			&& !beeExecutableExists(interpreter)) {
			beeError("当前兼容层里没有 %s，无法执行 %s；请回到 Agent shell 执行。", interpreter, path);
			beeElfClose(&elf);
			errno = ENOEXEC;
			return false;
		}
		beeElfClose(&elf);
	}
	size_t count = 0;
	while (envp != NULL && envp[count] != NULL) count++;
	char **next = (char **)calloc(count + 1, sizeof(char *));
	if (next == NULL) {
		errno = ENOMEM;
		return false;
	}
	size_t out = 0;
	for (size_t index = 0; index < count; index++) {
		if (strncmp(envp[index], "LD_PRELOAD=", 11) == 0) continue;
		if (strncmp(envp[index], "LD_LIBRARY_PATH=", 16) == 0) continue;
		next[out++] = envp[index];
	}
	next[out] = NULL;
	beeDebug("exec in-layer: %s", path);
	syscall(SYS_execve, path, argv, next);
	beeError("proot 里执行失败（%s）：%s", path, strerror(errno));
	return false;
}

int beeExecForeignExec(const char *path, char *const argv[], char *const envp[]) {
	if (path == NULL) return 0;
	char resolved[PATH_MAX];
	if (path[0] != '/') {
		if (realpath(path, resolved) == NULL) return 0;
		path = resolved;
	}
	char target[PATH_MAX];
	if (!beeMapExecPath(path, target, sizeof(target))) return 0;
	int mapped = strcmp(target, path) != 0;
	path = target;
	beeDebug("candidate: %s%s", path, mapped ? " (mapped)" : "");

	/* 1. 假前缀 shebang 的脚本：换成真实解释器执行（用户前缀脚本顺带改写头行）。 */
	if (beeExecScript(path, argv, envp) != 0) return -1;

	/* 2. #!/usr/bin/env 脚本：交给目标前缀的 env，-S / 赋值形式都按 env 语义走。 */
	if (beeExecEnvShebang(path, argv, envp) != 0) return -1;

	/* 3. 已经在兼容层里（三种 proot 跑法都算）：直接 exec，不再套 proot。 */
	if (beeInLayer()) {
		if (!beeExecInLayer(path, argv, envp)) {
			errno = ENOEXEC;
			return -1;
		}
		return -1;
	}

	/*
	 * 3.5 原生面的 `#!/bin/bash`：只在 compat 层外面改写，理由见 beeExecBashShebang 的注释。
	 * 必须放在 beeInLayer() 之后，否则 proot 里会被改写成另一个前缀的 bash。
	 */
	if (beeExecBashShebang(path, argv, envp) != 0) return -1;

	/* 4. 用户前缀：apt/dpkg 与静态 ELF 走 Termux 根；假前缀 RUNPATH 的 bionic 走用户前缀跑法；
	 * glibc/musl 走外部程序跑法；其余动态程序原生。 */
	if (beePathUnderUserPrefix(path)) {
		BeeKind userKind = beeClassifyUser(path);
		if (userKind == BEE_USER_PKG || userKind == BEE_USER_STATIC) {
			if (!beeRunProotTermuxRoot(userKind, path, argv, envp)) {
				errno = ENOEXEC;
				return -1;
			}
			return -1;
		}
		if (userKind == BEE_USER_PREFIX) {
			if (!beeRunProotUserPrefix(userKind, path, argv, envp)) {
				errno = ENOEXEC;
				return -1;
			}
			return -1;
		}
		if (userKind == BEE_GLIBC || userKind == BEE_MUSL) {
			if (!beeRunProotExternal(userKind, path, argv, envp)) {
				errno = ENOEXEC;
				return -1;
			}
			return -1;
		}
		beeExecNative(path, argv, envp, 1);
		errno = ENOEXEC;
		return -1;
	}

	/*
	 * 4. 核心前缀（脚本已在前两步处理，这里只剩 ELF）。
	 * 必须显式走 beeExecNative(core)：用户 bash 里 exec 核心 git/node 时，调用方环境是
	 * 用户前缀（LD_LIBRARY_PATH 指向用户 lib；git 的 exec-path 由 `bin/git` 包装自带），
	 * 直接放行会让核心程序带着用户库运行；beeExecNative 会把 PREFIX/TERMUX__PREFIX/LD_LIBRARY_PATH
	 * 与核心专属变量一起切回核心。核心进程里执行是同一套值，无行为变化。
	 */
	const char *corePrefix = beeCorePrefix();
	if (corePrefix != NULL && beePathUnderPrefix(path, corePrefix)) {
		/*
		 * shell 是例外：保留调用方的用户 PREFIX，让 shell 里的用户脚本写 $PREFIX 落到用户前缀。
		 * 登录 shell 的 rc 仍在核心 seed 下启动（此时 PREFIX 是核心），不受影响。
		 */
		if (beeShellTarget(path)) {
			beeExecNativePreservePrefix(path, argv, envp, 0);
		} else {
			beeExecNative(path, argv, envp, 0);
		}
		errno = ENOEXEC;
		return -1;
	}

	/* 6. 原有外来 Linux 判定保持不变。 */
	BeeKind kind = beeClassify(path);
	if (kind == BEE_NONE) return 0;
	if (!beeRunProotExternal(kind, path, argv, envp)) {
		/* 不退出调用方进程：返回失败让 shell 拿到 -1，和普通 exec 失败一样可处理。 */
		errno = ENOEXEC;
		return -1;
	}
	return -1;
}

static char *beeResolveCommand(const char *command, char *buffer, size_t size) {
	if (strchr(command, '/') != NULL) {
		snprintf(buffer, size, "%s", command);
		return buffer;
	}
	const char *path = beeEnv("PATH");
	if (path == NULL) path = "/system/bin";
	const char *cursor = path;
	while (cursor != NULL) {
		const char *colon = strchr(cursor, ':');
		size_t length = colon == NULL ? strlen(cursor) : (size_t)(colon - cursor);
		if (length > 0 && length + strlen(command) + 2 <= size) {
			snprintf(buffer, size, "%.*s/%s", (int)length, cursor, command);
			if (access(buffer, X_OK) == 0) return buffer;
		}
		cursor = colon == NULL ? NULL : colon + 1;
	}
	return NULL;
}

int beeLinuxRunMain(int argc, char **argv) {
	if (argc < 2) {
		fputs("bee-exec: 用法：linux-run <命令> [参数...]\n", stderr);
		return 126;
	}
	int start = 1;
	if (strcmp(argv[1], "--") == 0) start = 2;
	if (start >= argc) {
		fputs("bee-exec: 用法：linux-run <命令> [参数...]\n", stderr);
		return 126;
	}
	char resolved[PATH_MAX];
	char *command = beeResolveCommand(argv[start], resolved, sizeof(resolved));
	if (command == NULL) {
		fprintf(stderr, "bee-exec: 找不到命令：%s\n", argv[start]);
		return 127;
	}
	char **childArgv = (char **)calloc((size_t)(argc - start + 1), sizeof(char *));
	if (childArgv == NULL) {
		fputs("bee-exec: 内存不足\n", stderr);
		return 126;
	}
	for (int index = start; index < argc; index++) childArgv[index - start] = argv[index];
	childArgv[argc - start] = NULL;
	childArgv[0] = command;
	char mapped[PATH_MAX];
	if (beeMapExecPath(command, mapped, sizeof(mapped))) command = mapped;
	childArgv[0] = command;
	if (beeInLayer()) {
		if (!beeExecInLayer(command, childArgv, environ)) return 126;
		return 126;
	}
	if (beePathUnderUserPrefix(command)) {
		BeeKind userKind = beeClassifyUser(command);
		if (userKind == BEE_USER_PKG || userKind == BEE_USER_STATIC) {
			beeRunProotTermuxRoot(userKind, command, childArgv, environ);
			return 126;
		}
		if (userKind == BEE_USER_PREFIX) {
			beeRunProotUserPrefix(userKind, command, childArgv, environ);
			return 126;
		}
		if (userKind == BEE_GLIBC || userKind == BEE_MUSL) {
			beeRunProotExternal(userKind, command, childArgv, environ);
			return 126;
		}
		beeExecNative(command, childArgv, environ, 1);
		return errno == ENOENT ? 127 : 126;
	}
	BeeKind kind = beeClassify(command);
	if (kind != BEE_NONE) {
		beeRunProotExternal(kind, command, childArgv, environ);
		return 126;
	}
	/*
	 * 原生目标：先走与预载入口同一套「脚本 / 前缀」处理，不是外来程序时再 execv 兜底。
	 *
	 * 不能直接 execv：`#!/usr/bin/env node` 这类脚本（npm -g 装的引擎 CLI 就是）在 Android 上
	 * 找不到 /usr/bin/env，内核直接 ENOENT（127）；`#!/bin/bash`、假前缀 shebang 同理。
	 * beeExecForeignExec 会把 shebang 换成目标前缀的解释器、给核心前缀程序切回核心环境，
	 * 判定为原生程序时返回 0。这样 linux-run 与「没有预载库的调用方」那条入口行为一致。
	 */
	if (beeExecForeignExec(command, childArgv, environ) != 0) return 126;
	execv(command, childArgv);
	return errno == ENOENT ? 127 : 126;
}
