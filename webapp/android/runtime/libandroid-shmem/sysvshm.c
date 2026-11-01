/* Minimal SysV shared-memory shim for Android kernels without CONFIG_SYSVIPC.
 * Keyed segments live as files (shared across processes); IPC_PRIVATE segments
 * stay in a per-process registry inherited by fork. POC only. */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdarg.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/shm.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#define MAX_SEG 64
#define KEY_BASE 0x40000000

struct seg {
    int used;
    int id;
    int fd;
    size_t size;
    void *addr;
};

struct kmap {
    void *addr;
    size_t size;
};
static struct kmap kmaps[64];

static struct seg segs[MAX_SEG];
static int next_id = 1;

static void dbg(const char *fmt, ...) {
    const char *path = getenv("SYSVSHM_DEBUG");
    if (!path) return;
    FILE *f = fopen(path, "a");
    if (!f) return;
    fprintf(f, "%d ", (int)getpid());
    va_list ap;
    va_start(ap, fmt);
    vfprintf(f, fmt, ap);
    va_end(ap);
    fputc('\n', f);
    fclose(f);
}

static const char *seg_dir(void) {
    const char *dir = getenv("SYSVSHM_DIR");
    if (dir && *dir) return dir;
    // App 沙箱没有 /tmp；退回 TMPDIR，再退回 /tmp（失败时调用方会报错）。
    const char *tmp = getenv("TMPDIR");
    return (tmp && *tmp) ? tmp : "/tmp";
}

static void key_path(int key, char *buf, size_t len) {
    snprintf(buf, len, "%s/pgshm-%d", seg_dir(), key);
}

static struct seg *find_id(int id) {
    for (int i = 0; i < MAX_SEG; i++)
        if (segs[i].used && segs[i].id == id) return &segs[i];
    return NULL;
}

static struct seg *find_addr(const void *addr) {
    for (int i = 0; i < MAX_SEG; i++)
        if (segs[i].used && segs[i].addr == addr) return &segs[i];
    return NULL;
}

static int make_fd(size_t size) {
    int fd = (int)syscall(SYS_memfd_create, "pgshm", 0);
    if (fd < 0) return -1;
    if (ftruncate(fd, (off_t)size) != 0) {
        close(fd);
        return -1;
    }
    return fd;
}

static int x_shmget(key_t key, size_t size, int shmflg) {
    if (size == 0) {
        // 附加到已存在的 keyed segment：PG 用 shmget(key, 0, 0600) 取已有段。
        if (key != IPC_PRIVATE) {
            char path[256];
            key_path((int)key, path, sizeof(path));
            struct stat st;
            if (stat(path, &st) == 0) {
                dbg("shmget attach key=%d size=%zu", (int)key, (size_t)st.st_size);
                return (int)key;
            }
        }
        dbg("shmget size=0 key=%d flags=%d -> EINVAL", (int)key, shmflg);
        errno = EINVAL;
        return -1;
    }
    if (key != IPC_PRIVATE) {
        char path[256];
        key_path((int)key, path, sizeof(path));
        int fd = open(path, O_CREAT | O_RDWR, 0600);
        if (fd < 0) {
            dbg("shmget open failed key=%d path=%s errno=%d", (int)key, path, errno);
            errno = ENOMEM;
            return -1;
        }
        struct stat st;
        if (fstat(fd, &st) == 0 && (size_t)st.st_size < size) {
            if (ftruncate(fd, (off_t)size) != 0) {
                close(fd);
                errno = ENOMEM;
                return -1;
            }
        }
        close(fd);
        int id = (int)key;
        dbg("shmget key=%d size=%zu -> keyed id=%d", (int)key, size, id);
        return id;
    }
    for (int i = 0; i < MAX_SEG; i++) {
        if (segs[i].used) continue;
        int fd = make_fd(size);
        if (fd < 0) {
            errno = ENOMEM;
            return -1;
        }
        segs[i].used = 1;
        segs[i].id = -next_id++;
        segs[i].fd = fd;
        segs[i].size = size;
        segs[i].addr = NULL;
        dbg("shmget private size=%zu -> id=%d fd=%d", size, segs[i].id, fd);
        (void)shmflg;
        return segs[i].id;
    }
    errno = ENOSPC;
    return -1;
}

static void *x_shmat(int shmid, const void *shmaddr, int shmflg) {
    int prot = (shmflg & SHM_RDONLY) ? PROT_READ : (PROT_READ | PROT_WRITE);
    int flags = MAP_SHARED | (shmaddr ? MAP_FIXED : 0);
    int fd = -1;
    size_t size = 0;
    struct seg *s = find_id(shmid);
    if (s) {
        fd = s->fd;
        size = s->size;
    } else if (shmid > 0) {
        char path[256];
        key_path(shmid, path, sizeof(path));
        fd = open(path, O_RDWR);
        if (fd >= 0) {
            struct stat st;
            if (fstat(fd, &st) == 0) size = (size_t)st.st_size;
        }
    }
    dbg("shmat id=%d addr=%p fd=%d size=%zu", shmid, shmaddr, fd, size);
    if (fd < 0 || size == 0) {
        errno = EINVAL;
        return (void *)-1;
    }
    void *p = mmap((void *)shmaddr, size, prot, flags, fd, 0);
    if (p == MAP_FAILED) {
        if (!s) close(fd);
        return (void *)-1;
    }
    if (s) {
        s->addr = p;
    } else {
        for (int i = 0; i < 64; i++) {
            if (kmaps[i].addr == NULL) {
                kmaps[i].addr = p;
                kmaps[i].size = size;
                break;
            }
        }
    }
    return p;
}

static int x_shmdt(const void *shmaddr) {
    struct seg *s = find_addr(shmaddr);
    if (s) {
        if (munmap((void *)shmaddr, s->size) != 0) return -1;
        s->addr = NULL;
        return 0;
    }
    for (int i = 0; i < 64; i++) {
        if (kmaps[i].addr == (void *)shmaddr) {
            size_t size = kmaps[i].size;
            if (munmap((void *)shmaddr, size) != 0) return -1;
            kmaps[i].addr = NULL;
            kmaps[i].size = 0;
            return 0;
        }
    }
    errno = EINVAL;
    return -1;
}

static int x_shmctl(int shmid, int cmd, struct shmid_ds *buf) {
    struct seg *s = find_id(shmid);
    if (cmd == IPC_STAT) {
        if (!buf) {
            errno = EFAULT;
            return -1;
        }
        memset(buf, 0, sizeof(*buf));
        buf->shm_perm.mode = 0600;
        if (s) {
            buf->shm_segsz = s->size;
            buf->shm_nattch = s->addr ? 1 : 0;
            dbg("shmctl stat private id=%d size=%zu", shmid, s->size);
            return 0;
        }
        if (shmid > 0) {
            char path[256];
            key_path(shmid, path, sizeof(path));
            struct stat st;
            if (stat(path, &st) == 0) {
                buf->shm_segsz = (size_t)st.st_size;
                dbg("shmctl stat keyed id=%d size=%zu", shmid, (size_t)st.st_size);
                return 0;
            }
        }
        dbg("shmctl stat id=%d not found", shmid);
        errno = EINVAL;
        return -1;
    }
    if (cmd == IPC_RMID) {
        if (s) {
            if (s->addr) munmap(s->addr, s->size);
            close(s->fd);
            memset(s, 0, sizeof(*s));
            return 0;
        }
        if (shmid > 0) {
            char path[256];
            key_path(shmid, path, sizeof(path));
            unlink(path);
            return 0;
        }
        errno = EINVAL;
        return -1;
    }
    if (cmd == SHM_STAT) {
        // 这里 shmid 是索引：返回对应 private segment 的 id。
        int index = shmid;
        if (index >= 0) {
            int seen = 0;
            for (int i = 0; i < MAX_SEG; i++) {
                if (!segs[i].used) continue;
                if (seen == index) {
                    if (buf) {
                        memset(buf, 0, sizeof(*buf));
                        buf->shm_segsz = segs[i].size;
                        buf->shm_nattch = segs[i].addr ? 1 : 0;
                        buf->shm_perm.mode = 0600;
                    }
                    return segs[i].id;
                }
                seen++;
            }
        }
        errno = EINVAL;
        return -1;
    }
    if (cmd == SHM_INFO) {
        struct shm_info info;
        memset(&info, 0, sizeof(info));
        unsigned long total = 0;
        for (int i = 0; i < MAX_SEG; i++) {
            if (!segs[i].used) continue;
            info.used_ids++;
            total += segs[i].size;
        }
        info.shm_tot = (unsigned long)(total / 4096);
        if (buf) memcpy(buf, &info, sizeof(info));
        return 0;
    }
    if (cmd == IPC_SET || cmd == IPC_INFO || cmd == SHM_LOCK || cmd == SHM_UNLOCK) return 0;
    errno = EINVAL;
    return -1;
}

/* Termux 的 PG 二进制直接调用 libandroid_shm*（源码被 patch 过），
 * 所以除了 libc 符号外还要导出同名包装，LD_PRELOAD 才能接管。 */
int shmget(key_t key, size_t size, int shmflg) { return x_shmget(key, size, shmflg); }
void *shmat(int shmid, const void *shmaddr, int shmflg) { return x_shmat(shmid, shmaddr, shmflg); }
int shmdt(const void *shmaddr) { return x_shmdt(shmaddr); }
int shmctl(int shmid, int cmd, struct shmid_ds *buf) { return x_shmctl(shmid, cmd, buf); }
int libandroid_shmget(key_t key, size_t size, int shmflg) { return x_shmget(key, size, shmflg); }
void *libandroid_shmat(int shmid, const void *shmaddr, int shmflg) { return x_shmat(shmid, shmaddr, shmflg); }
int libandroid_shmdt(const void *shmaddr) { return x_shmdt(shmaddr); }
int libandroid_shmctl(int shmid, int cmd, struct shmid_ds *buf) { return x_shmctl(shmid, cmd, buf); }
