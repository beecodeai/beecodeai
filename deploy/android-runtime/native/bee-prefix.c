#define _GNU_SOURCE

/*
 * BeeCodeAI：Termux 前缀重定向（见 bee-prefix.h）。
 *
 * 关键实现约束（真机 POC 得到）：libc 符号必须在 constructor 里解析。
 * 懒加载（第一次调用时 dlsym）会让 clang 这类程序的加载期路径走到我们自己的
 * 包装里，随后 dlsym 再进一次 libc，最终在 clang 前端/链接步骤崩溃。
 */

#include "bee-prefix.h"

#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static char gCorePrefix[PATH_MAX];
static char gUserPrefix[PATH_MAX];

static char *beeEnvValue(const char *name) {
	const char *value = getenv(name);
	if (value == NULL || value[0] == '\0') return NULL;
	return (char *)value;
}

/* prefix 本身或其子路径（避免 /a/bc 被当成 /a/b 的子路径）。 */
static int beeUnder(const char *path, const char *prefix) {
	if (path == NULL || prefix == NULL || prefix[0] == '\0') return 0;
	size_t length = strlen(prefix);
	if (strncmp(path, prefix, length) != 0) return 0;
	return path[length] == '\0' || path[length] == '/';
}

/*
 * 路径的规范写法：/data/data 开头统一成 /data/user/0 开头。
 *
 * 两者是同一个目录，但设备上 /proc/self/exe 的写法不同（Android 10 是软链，Android 15 是
 * 两份并列的 bind mount，realpath 各回各的、统一不了）。只用于比较与切片，不用于访问。
 */
const char *beeCanonicalPath(const char *path, char *buffer, size_t size) {
	if (path == NULL) return NULL;
	if (strncmp(path, "/data/data", 10) == 0 && (path[10] == '\0' || path[10] == '/')) {
		snprintf(buffer, size, "/data/user/0%s", path + 10);
		return buffer;
	}
	snprintf(buffer, size, "%s", path);
	return buffer;
}

/* 路径是否在 prefix 下；两侧先做写法归一（见 beeCanonicalPath）。 */
static int beeUnderNormalized(const char *path, const char *prefix) {
	if (path == NULL || prefix == NULL || prefix[0] == '\0') return 0;
	char left[PATH_MAX];
	char right[PATH_MAX];
	return beeUnder(beeCanonicalPath(path, left, sizeof(left)), beeCanonicalPath(prefix, right, sizeof(right)));
}

const char *beeCorePrefix(void) {
	if (gCorePrefix[0] != '\0') return gCorePrefix;
	/*
	 * 以预载库自身位置为准：它固定在 <core>/lib/ 下，和可执行文件在哪个子目录无关，
	 * 不像 /proc/self/exe 那样会被 opt/<包>/bin、lib/<组件>/bin 这类深层 helper 带偏。
	 */
	Dl_info info;
	if (dladdr((void *)beeCorePrefix, &info) != 0 && info.dli_fname != NULL) {
		char path[PATH_MAX];
		snprintf(path, sizeof(path), "%s", info.dli_fname);
		char *slash = strrchr(path, '/');
		if (slash != NULL) {
			*slash = '\0';
			slash = strrchr(path, '/');
			if (slash != NULL) {
				*slash = '\0';
				snprintf(gCorePrefix, sizeof(gCorePrefix), "%s", path);
				return gCorePrefix;
			}
		}
	}
	const char *value = beeEnvValue("PREFIX");
	if (value != NULL) {
		snprintf(gCorePrefix, sizeof(gCorePrefix), "%s", value);
		return gCorePrefix;
	}
	/* linux-run / 没有 PREFIX 的调用方：从自身位置反推（$PREFIX/bin/<program>）。 */
	char exe[PATH_MAX];
	ssize_t length = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
	if (length <= 0) return NULL;
	exe[length] = '\0';
	char *slash = strrchr(exe, '/');
	if (slash == NULL) return NULL;
	*slash = '\0';
	slash = strrchr(exe, '/');
	if (slash == NULL) return NULL;
	*slash = '\0';
	snprintf(gCorePrefix, sizeof(gCorePrefix), "%s", exe);
	return gCorePrefix;
}

const char *beeUserPrefix(void) {
	if (gUserPrefix[0] != '\0') return gUserPrefix;
	const char *value = beeEnvValue("BEE_TERMUX_USER_PREFIX");
	if (value == NULL) return NULL;
	snprintf(gUserPrefix, sizeof(gUserPrefix), "%s", value);
	return gUserPrefix;
}

const char *beeProcessPrefix(void) {
	static char cached[PATH_MAX];
	static int resolved;
	if (resolved) return cached;
	resolved = 1;
	char exe[PATH_MAX];
	ssize_t length = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
	if (length > 0) {
		exe[length] = '\0';
		const char *user = beeUserPrefix();
		const char *core = beeCorePrefix();
		if (user != NULL && beeUnderNormalized(exe, user)) {
			snprintf(cached, sizeof(cached), "%s", user);
			return cached;
		}
		if (core != NULL && beeUnderNormalized(exe, core)) {
			snprintf(cached, sizeof(cached), "%s", core);
			return cached;
		}
	}
	const char *core = beeCorePrefix();
	snprintf(cached, sizeof(cached), "%s", core == NULL ? "" : core);
	return cached;
}

int beePathUnderPrefix(const char *path, const char *prefix) {
	return beeUnderNormalized(path, prefix);
}

int beePathUnderUserPrefix(const char *path) {
	return beeUnderNormalized(path, beeUserPrefix());
}

/* ---------------- 路径映射 ---------------- */

static __thread char beePathBuffer[PATH_MAX * 2];

const char *beeMapPath(const char *path) {
	if (path == NULL || path[0] != '/') return path;
	/* 叶子先于根：files/usr 走进程前缀，files/home 走宿主 HOME，其余落到假前缀根。 */
	if (beeUnder(path, BEE_TERMUX_FAKE_PREFIX)) {
		const char *prefix = beeProcessPrefix();
		if (prefix == NULL || prefix[0] == '\0') return path;
		snprintf(beePathBuffer, sizeof(beePathBuffer), "%s%s", prefix, path + sizeof(BEE_TERMUX_FAKE_PREFIX) - 1);
		return beePathBuffer;
	}
	if (beeUnder(path, BEE_TERMUX_FAKE_HOME)) {
		const char *home = beeEnvValue("BEE_TERMUX_HOME");
		if (home != NULL) {
			snprintf(beePathBuffer, sizeof(beePathBuffer), "%s%s", home, path + sizeof(BEE_TERMUX_FAKE_HOME) - 1);
			return beePathBuffer;
		}
	}
	if (beeUnder(path, BEE_TERMUX_FAKE_ROOT)) {
		const char *rootfs = beeEnvValue("BEE_TERMUX_ROOTFS");
		if (rootfs != NULL) {
			snprintf(beePathBuffer, sizeof(beePathBuffer), "%s%s", rootfs, path);
			return beePathBuffer;
		}
	}
	return path;
}

int beeMapExecPath(const char *path, char *out, size_t size) {
	if (path == NULL || out == NULL || size == 0) return 0;
	snprintf(out, size, "%s", path);
	if (!beeUnder(path, BEE_TERMUX_FAKE_PREFIX)) return 1;
	const char *rest = path + sizeof(BEE_TERMUX_FAKE_PREFIX) - 1;
	const char *user = beeUserPrefix();
	if (user != NULL && user[0] != '\0') {
		char candidate[PATH_MAX * 2];
		snprintf(candidate, sizeof(candidate), "%s%s", user, rest);
		if (access(candidate, X_OK) == 0) {
			snprintf(out, size, "%s", candidate);
			return 1;
		}
	}
	const char *core = beeCorePrefix();
	if (core == NULL || core[0] == '\0') return 0;
	snprintf(out, size, "%s%s", core, rest);
	return 1;
}

/* ---------------- shebang ---------------- */

/*
 * 解析文件头行：解释器与可选参数。可选参数按内核语义整段保留（如 "-u"、"-S python3 -u"），
 * 不做拆词——拆了就和内核传给解释器的 argv 不一致。
 */
int beeReadShebangLine(const char *path, char *interp, size_t interpSize, char *args, size_t argsSize) {
	if (interp != NULL && interpSize > 0) interp[0] = '\0';
	if (args != NULL && argsSize > 0) args[0] = '\0';
	int fd = open(path, O_RDONLY | O_CLOEXEC);
	if (fd < 0) return 0;
	char buffer[1024];
	ssize_t length = read(fd, buffer, sizeof(buffer) - 1);
	close(fd);
	if (length < 3 || buffer[0] != '#' || buffer[1] != '!') return 0;
	buffer[length] = '\0';
	char *start = buffer + 2;
	while (*start == ' ' || *start == '\t') start++;
	char *end = start;
	while (*end != '\0' && *end != '\n' && *end != '\r' && *end != ' ' && *end != '\t') end++;
	if (end == start || (size_t)(end - start) >= interpSize) return 0;
	memcpy(interp, start, (size_t)(end - start));
	interp[end - start] = '\0';
	char *rest = end;
	while (*rest == ' ' || *rest == '\t') rest++;
	char *lineEnd = rest;
	while (*lineEnd != '\0' && *lineEnd != '\n' && *lineEnd != '\r') lineEnd++;
	size_t restLength = (size_t)(lineEnd - rest);
	if (args != NULL && argsSize > 0) {
		if (restLength >= argsSize) restLength = argsSize - 1;
		memcpy(args, rest, restLength);
		args[restLength] = '\0';
	}
	return 1;
}

int beeTermuxShebang(const char *path, char *interp, size_t size) {
	char args[PATH_MAX];
	if (!beeReadShebangLine(path, interp, size, args, sizeof(args))) return 0;
	if (!beeUnder(interp, BEE_TERMUX_FAKE_PREFIX)) {
		interp[0] = '\0';
		return 0;
	}
	return 1;
}

int beeRewriteShebang(const char *path, const char *realInterpreter, const char *optionalArgs) {
	if (path == NULL || realInterpreter == NULL) return -1;
	char resolved[PATH_MAX];
	if (realpath(path, resolved) == NULL) return -1;
	struct stat info;
	if (stat(resolved, &info) != 0 || !S_ISREG(info.st_mode) || info.st_size <= 0 || info.st_size > (1 << 20)) return -1;
	int fd = open(resolved, O_RDONLY | O_CLOEXEC);
	if (fd < 0) return -1;
	char *data = (char *)malloc((size_t)info.st_size + 1);
	if (data == NULL) {
		close(fd);
		return -1;
	}
	ssize_t length = read(fd, data, (size_t)info.st_size);
	close(fd);
	if (length != info.st_size) {
		free(data);
		return -1;
	}
	data[length] = '\0';
	char *newline = strchr(data, '\n');
	const char *rest = newline == NULL ? "" : newline;
	/* 可选参数原样保留：改写头行不能把 "#!/.../perl -w" 改成 "#!/.../perl"。 */
	const char *extra = optionalArgs == NULL ? "" : optionalArgs;
	char *content = (char *)malloc(strlen(realInterpreter) + strlen(extra) + strlen(rest) + 8);
	if (content == NULL) {
		free(data);
		return -1;
	}
	int header = sprintf(content, "#!%s", realInterpreter);
	if (extra[0] != '\0') header += sprintf(content + header, " %s", extra);
	memcpy(content + header, rest, strlen(rest) + 1);
	/* 真实前缀通常比假前缀长：必须整文件重写（临时文件 + rename），不能原地覆盖。 */
	char temporary[PATH_MAX];
	snprintf(temporary, sizeof(temporary), "%s.bee-tmp-%d", resolved, (int)getpid());
	int out = open(temporary, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, info.st_mode & 0777);
	if (out < 0) {
		free(data);
		free(content);
		return -1;
	}
	size_t contentLength = (size_t)header + strlen(rest);
	ssize_t written = write(out, content, contentLength);
	close(out);
	free(data);
	free(content);
	if (written != (ssize_t)contentLength || rename(temporary, resolved) != 0) {
		unlink(temporary);
		return -1;
	}
	return 0;
}

/* ---------------- 目标前缀环境 ---------------- */

static int beeDroppedForTarget(const char *entry, int userTarget) {
	static const char *userKeys[] = {
		"GIT_EXEC_PATH=", "GIT_SSH=", "OPENSSL_CONF=", "SSL_CERT_FILE=",
		"CURL_CA_BUNDLE=", "GIT_SSL_CAINFO=", "PREFIX=", "LD_LIBRARY_PATH=", "TERMUX__PREFIX=", NULL,
	};
	/* 核心目标：这些键下面会按核心前缀重建，先删掉调用方带来的（可能是用户前缀的值）。 */
	static const char *coreKeys[] = {
		"PREFIX=", "LD_LIBRARY_PATH=", "TERMUX__PREFIX=",
		"GIT_SSH=", "OPENSSL_CONF=", "SSL_CERT_FILE=",
		"CURL_CA_BUNDLE=", "GIT_SSL_CAINFO=", NULL,
	};
	const char **keys = userTarget ? userKeys : coreKeys;
	for (int index = 0; keys[index] != NULL; index++) {
		if (strncmp(entry, keys[index], strlen(keys[index])) == 0) return 1;
	}
	return 0;
}

/*
 * 按目标前缀重写环境：用户程序用用户 PREFIX/LD_LIBRARY_PATH，核心程序切回核心，
 * 两个方向都切（用户 shell 里跑核心 git/node 时不能带着用户前缀和用户库）。
 *
 * keepPrefix 只用于「核心 shell」这一种目标：shell 自己不读 PREFIX，但它的子命令/用户脚本
 * 会读；保留调用方的用户 PREFIX，用户脚本写 $PREFIX 才落到用户前缀。核心程序仍在自己
 * 的 exec 入口切回核心环境。核心 bash 的 -lic rc 仍用核心 PREFIX（登录 shell 用核心 seed 启动）。
 */
static int beeExecNativeInternal(const char *path, char *const argv[], char *const envp[],
	int userTarget, int keepPrefix) {
	if (path == NULL) return -1;
	const char *prefix = userTarget ? beeUserPrefix() : beeCorePrefix();
	if (prefix == NULL || prefix[0] == '\0') {
		syscall(SYS_execve, path, argv, envp);
		return -1;
	}
	size_t count = 0;
	if (envp != NULL) {
		while (envp[count] != NULL) count++;
	}
	char **next = (char **)calloc(count + 20, sizeof(char *));
	if (next == NULL) {
		errno = ENOMEM;
		return -1;
	}
	size_t index = 0;
	for (size_t source = 0; source < count; source++) {
		if (beeDroppedForTarget(envp[source], userTarget)) continue;
		next[index++] = envp[source];
	}
	char *libraryPath = (char *)malloc(PATH_MAX * 2);
	char *prefixEnv = (char *)malloc(PATH_MAX * 2);
	char *termuxEnv = (char *)malloc(PATH_MAX * 2);
	if (libraryPath == NULL || prefixEnv == NULL || termuxEnv == NULL) {
		free(next);
		free(libraryPath);
		free(prefixEnv);
		free(termuxEnv);
		errno = ENOMEM;
		return -1;
	}
	const char *prefixForEnv = prefix;
	if (!userTarget && keepPrefix) {
		/* 必须看 envp（被 exec 的目标环境），不能看当前进程的 getenv —— 父进程环境不一定是子进程的。 */
		const char *userPrefix = beeUserPrefix();
		if (userPrefix != NULL) {
			/*
			 * 引擎派生的 Agent shell 带 BEE_AGENT_SHELL=1：它给 Agent 执行用户命令，PREFIX 必须是
			 * 用户前缀。node 脚本引擎（Pi/DSH 等）自己是核心目标，exec 时 PREFIX 已被改回核心，
			 * 调用方 PREFIX 不能再当判据，只能靠这个标记。
			 */
			int agentShell = 0;
			for (size_t source = 0; source < count; source++) {
				if (strcmp(envp[source], "BEE_AGENT_SHELL=1") == 0) {
					agentShell = 1;
					break;
				}
			}
			if (agentShell) {
				prefixForEnv = userPrefix;
			} else {
				for (size_t source = 0; source < count; source++) {
					if (strncmp(envp[source], "PREFIX=", 7) != 0) continue;
					if (strcmp(envp[source] + 7, userPrefix) == 0) prefixForEnv = userPrefix;
					break;
				}
			}
		}
	}
	snprintf(libraryPath, PATH_MAX * 2, "LD_LIBRARY_PATH=%s/lib", prefix);
	snprintf(prefixEnv, PATH_MAX * 2, "PREFIX=%s", prefixForEnv);
	snprintf(termuxEnv, PATH_MAX * 2, "TERMUX__PREFIX=%s", prefix);
	next[index++] = libraryPath;
	next[index++] = prefixEnv;
	next[index++] = termuxEnv;
	/*
	 * 核心程序从用户进程（用户 bash 里的核心 node/git）执行时，用户目标的 exec 已经把
	 * GIT_SSH/OPENSSL_CONF/SSL_CERT_FILE/CURL_CA_BUNDLE/GIT_SSL_CAINFO 去掉了；不补回来
	 * https 握手没有 CA。GIT_EXEC_PATH 不在这里补：核心 `bin/git` 是安装期生成的包装脚本，
	 * 自己按核心前缀给（见 RuntimeInstaller.ensureGitShim），补在这里会变成第二个来源，
	 * 并且会盖掉包装里的值。
	 * 路径模板与 App 的 RuntimeEnvironment.build 同一套（核心前缀 + 固定子路径）。
	 */
	if (!userTarget) {
		static const char *coreEnvEntries[] = {
			"GIT_SSH=bin/ssh-git",
			"OPENSSL_CONF=etc/tls/openssl.cnf",
			"SSL_CERT_FILE=etc/tls/cert.pem",
			"CURL_CA_BUNDLE=etc/tls/cert.pem",
			"GIT_SSL_CAINFO=etc/tls/cert.pem",
			NULL,
		};
		for (int slot = 0; coreEnvEntries[slot] != NULL; slot++) {
			const char *entry = coreEnvEntries[slot];
			const char *equals = strchr(entry, '=');
			if (equals == NULL) continue;
			size_t keyLength = (size_t)(equals - entry);
			size_t size = keyLength + 1 + strlen(prefix) + 1 + strlen(equals + 1) + 1;
			char *value = (char *)malloc(size);
			if (value == NULL) continue;
			snprintf(value, size, "%.*s=%s/%s", (int)keyLength, entry, prefix, equals + 1);
			next[index++] = value;
		}
	}
	next[index] = NULL;
	syscall(SYS_execve, path, argv, next);
	return -1;
}

int beeExecNative(const char *path, char *const argv[], char *const envp[], int userTarget) {
	return beeExecNativeInternal(path, argv, envp, userTarget, 0);
}

int beeExecNativePreservePrefix(const char *path, char *const argv[], char *const envp[], int userTarget) {
	return beeExecNativeInternal(path, argv, envp, userTarget, 1);
}

/* ---------------- libc 符号拦截 ---------------- */

static int (*real_open)(const char *, int, ...);
static int (*real_open64)(const char *, int, ...);
static int (*real_openat)(int, const char *, int, ...);
static int (*real_openat64)(int, const char *, int, ...);
static FILE *(*real_fopen)(const char *, const char *);
static FILE *(*real_fopen64)(const char *, const char *);
static int (*real_stat)(const char *, struct stat *);
static int (*real_stat64)(const char *, struct stat64 *);
static int (*real_lstat)(const char *, struct stat *);
static int (*real_lstat64)(const char *, struct stat64 *);
static int (*real_fstatat)(int, const char *, struct stat *, int);
static int (*real_fstatat64)(int, const char *, struct stat64 *, int);
static int (*real_statx)(int, const char *, int, unsigned int, void *);
static int (*real_access)(const char *, int);
static int (*real_faccessat)(int, const char *, int, int);
static ssize_t (*real_readlink)(const char *, char *, size_t);
static ssize_t (*real_readlinkat)(int, const char *, char *, size_t);
static DIR *(*real_opendir)(const char *);

__attribute__((constructor)) static void beePrefixConstructor(void) {
	real_open = (__typeof__(open) *)dlsym(RTLD_NEXT, "open");
	real_open64 = (__typeof__(open64) *)dlsym(RTLD_NEXT, "open64");
	real_openat = (__typeof__(openat) *)dlsym(RTLD_NEXT, "openat");
	real_openat64 = (__typeof__(openat64) *)dlsym(RTLD_NEXT, "openat64");
	real_fopen = (__typeof__(fopen) *)dlsym(RTLD_NEXT, "fopen");
	real_fopen64 = (__typeof__(fopen64) *)dlsym(RTLD_NEXT, "fopen64");
	real_stat = (__typeof__(stat) *)dlsym(RTLD_NEXT, "stat");
	real_stat64 = (__typeof__(stat64) *)dlsym(RTLD_NEXT, "stat64");
	real_lstat = (__typeof__(lstat) *)dlsym(RTLD_NEXT, "lstat");
	real_lstat64 = (__typeof__(lstat64) *)dlsym(RTLD_NEXT, "lstat64");
	real_fstatat = (__typeof__(fstatat) *)dlsym(RTLD_NEXT, "fstatat");
	real_fstatat64 = (__typeof__(fstatat64) *)dlsym(RTLD_NEXT, "fstatat64");
	real_statx = (int (*)(int, const char *, int, unsigned int, void *))dlsym(RTLD_NEXT, "statx");
	real_access = (__typeof__(access) *)dlsym(RTLD_NEXT, "access");
	real_faccessat = (__typeof__(faccessat) *)dlsym(RTLD_NEXT, "faccessat");
	real_readlink = (__typeof__(readlink) *)dlsym(RTLD_NEXT, "readlink");
	real_readlinkat = (__typeof__(readlinkat) *)dlsym(RTLD_NEXT, "readlinkat");
	real_opendir = (__typeof__(opendir) *)dlsym(RTLD_NEXT, "opendir");
	if (real_open64 == NULL) real_open64 = real_open;
	if (real_openat64 == NULL) real_openat64 = real_openat;
	if (real_fopen64 == NULL) real_fopen64 = real_fopen;
	if (real_stat64 == NULL) real_stat64 = (__typeof__(stat64) *)real_stat;
	if (real_lstat64 == NULL) real_lstat64 = (__typeof__(lstat64) *)real_lstat;
	if (real_fstatat64 == NULL) real_fstatat64 = (__typeof__(fstatat64) *)real_fstatat;
}

int open(const char *path, int flags, ...) {
	mode_t mode = 0;
	if (flags & (O_CREAT | O_TMPFILE)) { va_list args; va_start(args, flags); mode = va_arg(args, int); va_end(args); }
	if (real_open == NULL) { errno = ENOSYS; return -1; }
	return real_open(beeMapPath(path), flags, mode);
}

int open64(const char *path, int flags, ...) {
	mode_t mode = 0;
	if (flags & (O_CREAT | O_TMPFILE)) { va_list args; va_start(args, flags); mode = va_arg(args, int); va_end(args); }
	if (real_open64 == NULL) { errno = ENOSYS; return -1; }
	return real_open64(beeMapPath(path), flags, mode);
}

int openat(int dirfd, const char *path, int flags, ...) {
	mode_t mode = 0;
	if (flags & (O_CREAT | O_TMPFILE)) { va_list args; va_start(args, flags); mode = va_arg(args, int); va_end(args); }
	if (real_openat == NULL) { errno = ENOSYS; return -1; }
	const char *target = (path != NULL && path[0] == '/') ? beeMapPath(path) : path;
	return real_openat(dirfd, target, flags, mode);
}

int openat64(int dirfd, const char *path, int flags, ...) {
	mode_t mode = 0;
	if (flags & (O_CREAT | O_TMPFILE)) { va_list args; va_start(args, flags); mode = va_arg(args, int); va_end(args); }
	if (real_openat64 == NULL) { errno = ENOSYS; return -1; }
	const char *target = (path != NULL && path[0] == '/') ? beeMapPath(path) : path;
	return real_openat64(dirfd, target, flags, mode);
}

FILE *fopen(const char *path, const char *mode) {
	if (real_fopen == NULL) { errno = ENOSYS; return NULL; }
	return real_fopen(beeMapPath(path), mode);
}

FILE *fopen64(const char *path, const char *mode) {
	if (real_fopen64 == NULL) { errno = ENOSYS; return NULL; }
	return real_fopen64(beeMapPath(path), mode);
}

int stat(const char *path, struct stat *info) {
	if (real_stat == NULL) { errno = ENOSYS; return -1; }
	return real_stat(beeMapPath(path), info);
}

int stat64(const char *path, struct stat64 *info) {
	if (real_stat64 == NULL) { errno = ENOSYS; return -1; }
	return real_stat64(beeMapPath(path), info);
}

int lstat(const char *path, struct stat *info) {
	if (real_lstat == NULL) { errno = ENOSYS; return -1; }
	return real_lstat(beeMapPath(path), info);
}

int lstat64(const char *path, struct stat64 *info) {
	if (real_lstat64 == NULL) { errno = ENOSYS; return -1; }
	return real_lstat64(beeMapPath(path), info);
}

int access(const char *path, int mode) {
	if (real_access == NULL) { errno = ENOSYS; return -1; }
	return real_access(beeMapPath(path), mode);
}

int faccessat(int dirfd, const char *path, int mode, int flags) {
	if (real_faccessat == NULL) { errno = ENOSYS; return -1; }
	const char *target = (path != NULL && path[0] == '/') ? beeMapPath(path) : path;
	return real_faccessat(dirfd, target, mode, flags);
}

ssize_t readlink(const char *path, char *out, size_t size) {
	if (real_readlink == NULL) { errno = ENOSYS; return -1; }
	return real_readlink(beeMapPath(path), out, size);
}

ssize_t readlinkat(int dirfd, const char *path, char *out, size_t size) {
	if (real_readlinkat == NULL) { errno = ENOSYS; return -1; }
	const char *target = (path != NULL && path[0] == '/') ? beeMapPath(path) : path;
	return real_readlinkat(dirfd, target, out, size);
}

DIR *opendir(const char *path) {
	if (real_opendir == NULL) { errno = ENOSYS; return NULL; }
	return real_opendir(beeMapPath(path));
}
/* find(1)/coreutils 用 fstatat 而不是 stat：不拦会让 pkg 选镜像时看不到 $PREFIX 下的目录。 */
int fstatat(int dirfd, const char *path, struct stat *info, int flags) {
	if (real_fstatat == NULL) { errno = ENOSYS; return -1; }
	const char *target = (path != NULL && path[0] == '/') ? beeMapPath(path) : path;
	return real_fstatat(dirfd, target, info, flags);
}

int fstatat64(int dirfd, const char *path, struct stat64 *info, int flags) {
	if (real_fstatat64 == NULL) { errno = ENOSYS; return -1; }
	const char *target = (path != NULL && path[0] == '/') ? beeMapPath(path) : path;
	return real_fstatat64(dirfd, target, info, flags);
}

int statx(int dirfd, const char *path, int flags, unsigned int mask, void *info) {
	if (real_statx == NULL) { errno = ENOSYS; return -1; }
	const char *target = (path != NULL && path[0] == '/') ? beeMapPath(path) : path;
	return real_statx(dirfd, target, flags, mask, info);
}
