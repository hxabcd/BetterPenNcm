/*
 * bridge 内部头文件 —— 只在 native/csrc 内共用，不随 .so 导出。
 *
 * 组织：bridge.c 是唯一导出入口（custom_init_jsapis）与模块注册；能力实现按
 * Datas / Fetch / Shell / 任务队列 分文件（bridge_fs.c / bridge_http.c /
 * bridge_exec.c / bridge_common.c / bridge_job.c / bridge_db.c），第三方库的
 * 运行时定位与函数表在 bridge_loader.c，跨文件符号在此声明。
 *
 * 编译带 -fvisibility=hidden：本文件里声明的非 static 符号不会进 .dynsym
 * （native/tools/inspect_elf.py 会断言无内部符号泄漏）。
 */
#ifndef BRIDGE_INTERNAL_H
#define BRIDGE_INTERNAL_H

#include <jquick_config.h>
#include <jsmodules/JSCModuleExtension.h>
#include <quickjs/quickjs.h>

#include <dirent.h>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

struct resp_buf {
    char *data;
    size_t len;
    size_t cap;
};

struct exec_result {
    int code;
    int timedOut;
    char *stdoutBuf;
    size_t stdoutLen;
    char *stderrBuf;
    size_t stderrLen;
};

struct http_result {
    long status;
    int curlCode;
    char *errMsg;
    struct resp_buf body;
    struct resp_buf headers;
    int insecure;
};

/* download：整文件落盘（原子：tmp + rename）；JS 侧进度轮询走 Datas.stat */
struct dl_result {
    int ok;
    long status;
    long long size;
    char *errMsg;
    int insecure;
};

struct job {
    int id;
    int state;      /* 0=进行中 1=完成 */
    int cancelled;
    int kind;
    /* req / dl */
    char *url;
    char *method;
    char *headers;
    char *body;
    long bodyLen;
    long timeoutMs;
    char *outPath;  /* dl */
    /* exec */
    char *cmd;
    int maxBuffer;
    char *result;   /* 完成后的 JSON 字符串 */
    struct job *next;
};

#define BRIDGE_JOB_REQ 1
#define BRIDGE_JOB_DL 2
#define BRIDGE_JOB_EXEC 3

/* ---------------- 第三方库运行时表 ---------------- */

/* sqlite 句柄只在指针层面传递，字段由 vendor 库自己解释（不 include 它的头文件） */
struct sqlite3;
struct sqlite3_stmt;

/* 函数指针表而不是 extern 声明：本 .so 的 DT_NEEDED 只允许 libc / libpthread / libdl，
 * curl 与 sqlite3 都不在里面（宿主设备三个族上的库版本参差，包内自带原件由 bridge_loader.c
 * 在运行期 dlopen）。下面这些常量与返回码在三个 vendor 版本上一致：
 * curl 7.58（X3S）/ 7.77（S6P、X5）/ 7.79（A6P），sqlite 3.21 / 3.33 / 3.39。
 * curl_easy_setopt / curl_easy_getinfo 是变参函数，函数指针照原样声明。 */
struct curl_api {
    void *(*easy_init)(void);
    void (*easy_cleanup)(void *handle);
    int (*easy_setopt)(void *handle, int option, ...);
    int (*easy_perform)(void *handle);
    int (*easy_getinfo)(void *handle, int info, ...);
    const char *(*easy_strerror)(int code);
    void *(*slist_append)(void *list, const char *s);
    void (*slist_free_all)(void *list);
};

struct sqlite_api {
    const char *(*libversion)(void);
    int (*open)(const char *path, struct sqlite3 **db);
    int (*close)(struct sqlite3 *db);
    const char *(*errmsg)(struct sqlite3 *db);
    int (*busy_timeout)(struct sqlite3 *db, int ms);
    int (*exec)(struct sqlite3 *db, const char *sql,
                int (*cb)(void *, int, char **, char **), void *arg, char **err);
    void (*free_)(void *p);
    int (*prepare_v2)(struct sqlite3 *db, const char *sql, int n,
                      struct sqlite3_stmt **st, const char **tail);
    int (*finalize)(struct sqlite3_stmt *st);
    int (*step)(struct sqlite3_stmt *st);
    int (*reset)(struct sqlite3_stmt *st);
    int (*bind_null)(struct sqlite3_stmt *st, int idx);
    int (*bind_int)(struct sqlite3_stmt *st, int idx, int v);
    int (*bind_int64)(struct sqlite3_stmt *st, int idx, long long v);
    int (*bind_double)(struct sqlite3_stmt *st, int idx, double v);
    int (*bind_text)(struct sqlite3_stmt *st, int idx, const char *s, int n,
                     void (*destructor)(void *));
    int (*column_type)(struct sqlite3_stmt *st, int col);
    long long (*column_int64)(struct sqlite3_stmt *st, int col);
    double (*column_double)(struct sqlite3_stmt *st, int col);
    const void *(*column_blob)(struct sqlite3_stmt *st, int col);
    int (*column_bytes)(struct sqlite3_stmt *st, int col);
    const unsigned char *(*column_text)(struct sqlite3_stmt *st, int col);
    int (*column_count)(struct sqlite3_stmt *st);
    const char *(*column_name)(struct sqlite3_stmt *st, int col);
};

/* sqlite 的 SQLITE_TRANSIENT：让库自己复制写入的文本，调用方随后即可释放（值 -1） */
#define BRIDGE_SQLITE_TRANSIENT ((void (*)(void *))-1)
#define BRIDGE_SQLITE_OK 0
#define BRIDGE_SQLITE_ROW 100
#define BRIDGE_SQLITE_DONE 101
#define BRIDGE_SQLITE_NULL 5
#define BRIDGE_SQLITE_INTEGER 1
#define BRIDGE_SQLITE_FLOAT 2
#define BRIDGE_SQLITE_BLOB 4
#define BRIDGE_SQLITE_TEXT 3

/* ---------------- 跨文件函数 ---------------- */

/* 跨文件符号一律 hidden：本模块对外只导出 custom_init_jsapis（见 bridge.c），
 * 这里显式标注，避免依赖编译参数、也避免 -fPIC 下多余的 GOT 间接寻址。 */
#define BRIDGE_INTERNAL __attribute__((visibility("hidden")))

/* 宿主（libfalcon）提供的注册入口；libquickjs 的 JS_* 符号同样由宿主进程的全局符号域
 * 解析，本 .so 不链接任何桩库（PStore 的 bridge 也是这个形态）。 */
JQUICK_EXPORT void custom_init_jsapis(void);

/* bridge_common.c */
BRIDGE_INTERNAL long long bridge_now_ms(void);
BRIDGE_INTERNAL char *bridge_dup_str(const char *s);
BRIDGE_INTERNAL size_t bridge_buf_reserve(struct resp_buf *b, size_t need);
BRIDGE_INTERNAL void bridge_jbuf_put(struct resp_buf *b, const char *s, size_t n);
BRIDGE_INTERNAL void bridge_jbuf_puts(struct resp_buf *b, const char *s);
BRIDGE_INTERNAL void bridge_jbuf_putc(struct resp_buf *b, char ch);
BRIDGE_INTERNAL void bridge_jbuf_put_int(struct resp_buf *b, long long v);
BRIDGE_INTERNAL void bridge_jbuf_put_jstr(struct resp_buf *b, const char *s, size_t n);

/* bridge_loader.c */
BRIDGE_INTERNAL void bridge_runtime_init(void);
BRIDGE_INTERNAL const struct curl_api *bridge_curl(void);
BRIDGE_INTERNAL const struct sqlite_api *bridge_sqlite(void);
BRIDGE_INTERNAL const char *bridge_runtime_version(void);

/* bridge_fs.c */
BRIDGE_INTERNAL int bridge_fs_stat(const char *p, long long *size, double *mtimeMs, int *isDir);
BRIDGE_INTERNAL char *bridge_ensure_parent(const char *path);

/* bridge_exec.c */
BRIDGE_INTERNAL void bridge_run_command(const char *cmd, int timeoutMs, int maxBuffer,
                                        struct exec_result *out);

/* bridge_http.c */
BRIDGE_INTERNAL void bridge_do_http(const char *url, const char *method, const char *headersText,
                                    const char *body, long bodyLen, long timeoutMs, int insecure,
                                    struct http_result *out);
BRIDGE_INTERNAL void bridge_do_download(const char *url, const char *outPath,
                                        const char *headersText, long timeoutMs, int insecure,
                                        struct dl_result *out);

/* bridge_job.c */
BRIDGE_INTERNAL int bridge_start_job(struct job *j);
BRIDGE_INTERNAL void bridge_job_free(struct job *j);

/* 命名空间构造：四个都是普通对象，Dbase 在 sqlite 加载失败时给 JS_NULL */
BRIDGE_INTERNAL JSValue bridge_shell_object(JSContext *ctx);
BRIDGE_INTERNAL JSValue bridge_fetch_object(JSContext *ctx);
BRIDGE_INTERNAL JSValue bridge_datas_object(JSContext *ctx);
BRIDGE_INTERNAL JSValue bridge_dbase_object(JSContext *ctx);

/* 模块根上的两个作业接口：bridge_job.c 定义，bridge.c 挂到模块对象 */
BRIDGE_INTERNAL JSValue bridge_js_take_result(JSContext *ctx, JSValueConst this_val,
                                              int argc, JSValueConst *argv);
BRIDGE_INTERNAL JSValue bridge_js_cancel_all(JSContext *ctx, JSValueConst this_val,
                                             int argc, JSValueConst *argv);

#endif /* BRIDGE_INTERNAL_H */
