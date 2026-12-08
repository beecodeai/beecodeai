#include <jni.h>
#include <android/log.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define TAG "ProdCoreJni"
#define STATE_IDLE 0
#define STATE_STARTING 1
#define STATE_RUNNING 2
#define STATE_EXITED 3
#define STATE_FAILED 4

extern int bun_embed_run(int argc, const char *const *argv, const char *const *envp,
                         void (*on_exit)(int code, void *user), void *user);
extern void bun_embed_request_exit(int code);
extern const char *bun_embed_version(void);

struct run_args {
    int argc;
    char **argv;
    char *log_path;
};

static atomic_int g_state = STATE_IDLE;
static char g_error[256];

static void set_error(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(g_error, sizeof(g_error), fmt, ap);
    va_end(ap);
}

static void on_exit_cb(int code, void *user) {
    (void)user;
    __android_log_print(ANDROID_LOG_INFO, TAG, "bun_embed on_exit code=%d", code);
}

static void *run_bun(void *p) {
    struct run_args *ra = (struct run_args *)p;
    int fd = open(ra->log_path, O_WRONLY | O_CREAT | O_APPEND, 0666);
    if (fd >= 0) {
        dup2(fd, 1);
        dup2(fd, 2);
        close(fd);
    }
    __android_log_print(ANDROID_LOG_INFO, TAG, "embed run pid=%d argc=%d version=%s",
                        getpid(), ra->argc, bun_embed_version());
    atomic_store(&g_state, STATE_RUNNING);
    int code = bun_embed_run(ra->argc, (const char *const *)ra->argv, NULL, on_exit_cb, NULL);
    if (code < 0) {
        set_error("bun_embed_run returned %d", code);
        atomic_store(&g_state, STATE_FAILED);
    } else {
        atomic_store(&g_state, STATE_EXITED);
    }
    __android_log_print(ANDROID_LOG_INFO, TAG, "embed run returned %d pid=%d", code, getpid());
    return NULL;
}

JNIEXPORT jint JNICALL
Java_com_beecodeai_prodcore_NativeHost_start(JNIEnv *env, jclass cls, jobjectArray jargv, jstring jlog) {
    (void)cls;
    int expected = STATE_IDLE;
    if (!atomic_compare_exchange_strong(&g_state, &expected, STATE_STARTING)) {
        __android_log_print(ANDROID_LOG_WARN, TAG, "duplicate start refused, state=%d", atomic_load(&g_state));
        return -EEXIST;
    }
    int argc = (*env)->GetArrayLength(env, jargv);
    struct run_args *ra = calloc(1, sizeof(*ra));
    if (!ra) {
        set_error("calloc failed");
        atomic_store(&g_state, STATE_FAILED);
        return -ENOMEM;
    }
    ra->argc = argc;
    ra->argv = calloc((size_t)argc + 1, sizeof(char *));
    if (!ra->argv) {
        set_error("calloc argv failed");
        atomic_store(&g_state, STATE_FAILED);
        return -ENOMEM;
    }
    for (int i = 0; i < argc; i++) {
        jstring s = (jstring)(*env)->GetObjectArrayElement(env, jargv, i);
        const char *u = (*env)->GetStringUTFChars(env, s, NULL);
        ra->argv[i] = strdup(u);
        (*env)->ReleaseStringUTFChars(env, s, u);
        (*env)->DeleteLocalRef(env, s);
    }
    const char *log = (*env)->GetStringUTFChars(env, jlog, NULL);
    ra->log_path = strdup(log);
    (*env)->ReleaseStringUTFChars(env, jlog, log);
    __android_log_print(ANDROID_LOG_INFO, TAG, "nativeStart pid=%d argc=%d log=%s",
                        getpid(), argc, ra->log_path);

    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setstacksize(&attr, 18 * 1024 * 1024);
    pthread_t th;
    int rc = pthread_create(&th, &attr, run_bun, ra);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        set_error("pthread_create failed: %d", rc);
        atomic_store(&g_state, STATE_FAILED);
        return -rc;
    }
    pthread_detach(th);
    return 0;
}

JNIEXPORT jint JNICALL
Java_com_beecodeai_prodcore_NativeHost_status(JNIEnv *env, jclass cls) {
    (void)env; (void)cls;
    return atomic_load(&g_state);
}

JNIEXPORT void JNICALL
Java_com_beecodeai_prodcore_NativeHost_stop(JNIEnv *env, jclass cls, jint code) {
    (void)env; (void)cls;
    __android_log_print(ANDROID_LOG_INFO, TAG, "nativeStop code=%d pid=%d", (int)code, getpid());
    bun_embed_request_exit((int)code);
}

JNIEXPORT jstring JNICALL
Java_com_beecodeai_prodcore_NativeHost_lastError(JNIEnv *env, jclass cls) {
    (void)cls;
    return (*env)->NewStringUTF(env, g_error);
}
