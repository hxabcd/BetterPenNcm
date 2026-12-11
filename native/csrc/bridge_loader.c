/*
 * bridge_loader.c —— curl / sqlite3 的运行期定位与函数表填充
 *
 * 本 .so 不把这两个库写进 DT_NEEDED：三个设备族的库版本与路径各不相同，包内自带的原件
 * 装机后还会被 PMS 改名（同一包内所有 .so 加同一个 9 位后缀，X5 真机实证：四件均为
 * _883858045，SONAME 一并改写）。所以按 PStore 的做法在启动时 dlopen，顺序是宿主优先：
 *
 *   1. dlsym(RTLD_DEFAULT, "sqlite3_open") / "curl_easy_init" 命中，或 dlopen("<SONAME>")
 *      成功 → 用宿主那份；宿主已加载时 dlopen 同一 SONAME 返回的是同一个对象，不新增副本
 *   2. 宿主没有才用包内副本：dladdr(&custom_init_jsapis) 取自身目录（装机后即
 *      <pkg>/<appid>/<slot>/libs/），从自身文件名取后缀
 *      （libjsapi_bridge_883858045.so → _883858045），候选名 <stem><后缀>.so → <stem>.so，
 *      目录依次为自身目录 → $LOLIAPP_JSAPI_LIBDIR → $LOLIAPP_DEVICE
 *   3. 第一个成功的即用，dlsym 填表；全失败不崩：Fetch 的方法仍注册但返回 0，
 *      Dbase 在 sqlite 缺失时给 null（JS 侧判 typeof Database !== 'function' 降级）
 *
 * 顺序不能反过来。S7 / X7 / X8 的 libfalcon.so 自己 DT_NEEDED libsqlite3.so.0（libcurl.so.4
 * 同理），进程里已经有一份；此时再加载包内副本，同一个符号名就在进程里出现两份，后加载那份
 * 的内部全局调用被先加载那份抢走，它自己的 VFS 函数指针表停在 0，首次 osOpen 就跳空
 * （pc=0，SIGSEGV），整个 miniapp 被 guardian 重启——表现为点开应用后卡死、黑屏、回主页。
 * PMS 改名只改 SONAME、改不掉 sqlite3_* / curl_* 符号名，靠改名绕不过这种冲突。
 *
 * 两个环境变量是 PStore 的 bridge 也认的（适配机制记载的 .rodata 候选列表）；设备上通常都没设。
 */
#include "bridge_internal.h"

#define BRIDGE_LIB_PATH_MAX 512

static struct curl_api g_curl_api;
static struct sqlite_api g_sqlite_api;
static char g_curl_path[BRIDGE_LIB_PATH_MAX] = "none";
static char g_sqlite_path[BRIDGE_LIB_PATH_MAX] = "none";
static char g_version[BRIDGE_LIB_PATH_MAX * 2 + 32];
static int g_curl_ok = 0;
static int g_sqlite_ok = 0;
static int g_ready = 0;
static int g_has_self = 0;

/* ---------------- 自身路径与 PMS 后缀 ---------------- */

static void self_suffix(const char *base, char *out, size_t cap) {
    size_t n = strlen(base);
    size_t plen = strlen("libjsapi_bridge");
    size_t mid;
    out[0] = '\0';
    if (n < plen + 3) return;
    if (strncmp(base, "libjsapi_bridge", plen) != 0) return;
    if (strcmp(base + n - 3, ".so") != 0) return;
    mid = n - 3 - plen;
    if (mid + 1 > cap) return;
    memcpy(out, base + plen, mid);
    out[mid] = '\0';
}

static void self_location(char *dir, size_t dcap, char *suffix, size_t scap) {
    Dl_info info;
    const char *p;
    const char *slash;
    size_t n;

    dir[0] = '\0';
    suffix[0] = '\0';
    memset(&info, 0, sizeof(info));
    if (!dladdr((void *)&custom_init_jsapis, &info)) return;
    p = info.dli_fname;
    /* 相对名不可靠（cwd 可能已经变了），此时只留环境变量与默认搜索路径两个候选 */
    if (!p || p[0] != '/') return;
    slash = strrchr(p, '/');
    if (!slash) return;
    n = (size_t)(slash - p);
    if (n == 0) n = 1;
    if (n + 1 > dcap) return;
    memcpy(dir, p, n);
    dir[n] = '\0';
    self_suffix(slash + 1, suffix, scap);
    g_has_self = 1;
}

/* ---------------- 候选 dlopen ---------------- */

static void copy_path(char *dst, size_t cap, const char *src) {
    size_t n = strlen(src);
    if (n + 1 > cap) n = cap - 1;
    memcpy(dst, src, n);
    dst[n] = '\0';
}

static int open_one(const char *dir, const char *name, void **out, char *path, size_t cap) {
    char full[BRIDGE_LIB_PATH_MAX];
    void *h;
    if (snprintf(full, sizeof(full), "%s/%s", dir, name) >= (int)sizeof(full)) return 0;
    h = dlopen(full, RTLD_NOW | RTLD_LOCAL);
    if (!h) return 0;
    copy_path(path, cap, full);
    *out = h;
    return 1;
}

/* 包内目录下的两个候选名（PMS 改过名的原名、未改名的原名）；dir 一定非空 */
static int open_in(const char *dir, const char *suffix, const char *stem,
                   void **out, char *path, size_t cap) {
    char name[96];
    if (suffix[0] && snprintf(name, sizeof(name), "%s%s.so", stem, suffix) < (int)sizeof(name)) {
        if (open_one(dir, name, out, path, cap)) return 1;
    }
    if (snprintf(name, sizeof(name), "%s.so", stem) < (int)sizeof(name)) {
        if (open_one(dir, name, out, path, cap)) return 1;
    }
    return 0;
}

/* 宿主优先：探针符号已经在进程里，或默认搜索路径能打开，都算宿主有这个库。
 * 宿主已加载时 dlopen(SONAME) 命中的是同一个对象（引用计数 +1），进程里仍然只有一份。
 * *out 可能是 RTLD_DEFAULT（它等于 NULL，不能拿 NULL 当「没找到」，所以用返回值判定）。 */
static int open_host(const char *probe, const char *soname, void **out, char *path, size_t cap) {
    void *h;
    if (dlsym(RTLD_DEFAULT, probe)) {
        h = dlopen(soname, RTLD_NOW | RTLD_LOCAL);
        /* 名字对不上（宿主按绝对路径装入之类）就直接查全局符号域，同样不加载新副本 */
        copy_path(path, cap, h ? soname : "host");
        *out = h ? h : RTLD_DEFAULT;
        return 1;
    }
    h = dlopen(soname, RTLD_NOW | RTLD_LOCAL);
    if (!h) return 0;
    copy_path(path, cap, soname);
    *out = h;
    return 1;
}

static int open_package(const char *selfdir, const char *suffix, const char *stem,
                        void **out, char *path, size_t cap) {
    const char *dirs[3];
    const char *env;
    int n = 0;
    int i;

    if (g_has_self) dirs[n++] = selfdir;
    env = getenv("LOLIAPP_JSAPI_LIBDIR");
    if (env && env[0]) dirs[n++] = env;
    env = getenv("LOLIAPP_DEVICE");
    if (env && env[0]) dirs[n++] = env;
    for (i = 0; i < n; i++) {
        if (open_in(dirs[i], suffix, stem, out, path, cap)) return 1;
    }
    return 0;
}

static int open_lib(const char *selfdir, const char *suffix, const char *stem,
                    const char *soname, const char *probe, void **out, char *path, size_t cap) {
    path[0] = '\0';
    if (open_host(probe, soname, out, path, cap)) return 1;
    return open_package(selfdir, suffix, stem, out, path, cap);
}

/* ---------------- 函数表 ---------------- */

#define BRIDGE_SYM(api, h, field, fname)                                        \
    do {                                                                        \
        (api)->field = (__typeof__((api)->field))dlsym((h), (fname));           \
        if (!(api)->field) ok = 0;                                              \
    } while (0)

static int fill_curl(void *h, struct curl_api *api) {
    int ok = 1;
    memset(api, 0, sizeof(*api));
    BRIDGE_SYM(api, h, easy_init, "curl_easy_init");
    BRIDGE_SYM(api, h, easy_cleanup, "curl_easy_cleanup");
    BRIDGE_SYM(api, h, easy_setopt, "curl_easy_setopt");
    BRIDGE_SYM(api, h, easy_perform, "curl_easy_perform");
    BRIDGE_SYM(api, h, easy_getinfo, "curl_easy_getinfo");
    BRIDGE_SYM(api, h, easy_strerror, "curl_easy_strerror");
    BRIDGE_SYM(api, h, slist_append, "curl_slist_append");
    BRIDGE_SYM(api, h, slist_free_all, "curl_slist_free_all");
    return ok;
}

static int fill_sqlite(void *h, struct sqlite_api *api) {
    int ok = 1;
    memset(api, 0, sizeof(*api));
    BRIDGE_SYM(api, h, libversion, "sqlite3_libversion");
    BRIDGE_SYM(api, h, open, "sqlite3_open");
    BRIDGE_SYM(api, h, close, "sqlite3_close");
    BRIDGE_SYM(api, h, errmsg, "sqlite3_errmsg");
    BRIDGE_SYM(api, h, busy_timeout, "sqlite3_busy_timeout");
    BRIDGE_SYM(api, h, exec, "sqlite3_exec");
    BRIDGE_SYM(api, h, free_, "sqlite3_free");
    BRIDGE_SYM(api, h, prepare_v2, "sqlite3_prepare_v2");
    BRIDGE_SYM(api, h, finalize, "sqlite3_finalize");
    BRIDGE_SYM(api, h, step, "sqlite3_step");
    BRIDGE_SYM(api, h, reset, "sqlite3_reset");
    BRIDGE_SYM(api, h, bind_null, "sqlite3_bind_null");
    BRIDGE_SYM(api, h, bind_int, "sqlite3_bind_int");
    BRIDGE_SYM(api, h, bind_int64, "sqlite3_bind_int64");
    BRIDGE_SYM(api, h, bind_double, "sqlite3_bind_double");
    BRIDGE_SYM(api, h, bind_text, "sqlite3_bind_text");
    BRIDGE_SYM(api, h, column_type, "sqlite3_column_type");
    BRIDGE_SYM(api, h, column_int64, "sqlite3_column_int64");
    BRIDGE_SYM(api, h, column_double, "sqlite3_column_double");
    BRIDGE_SYM(api, h, column_blob, "sqlite3_column_blob");
    BRIDGE_SYM(api, h, column_bytes, "sqlite3_column_bytes");
    BRIDGE_SYM(api, h, column_text, "sqlite3_column_text");
    BRIDGE_SYM(api, h, column_count, "sqlite3_column_count");
    BRIDGE_SYM(api, h, column_name, "sqlite3_column_name");
    return ok;
}

/* ---------------- 入口 ---------------- */

void bridge_runtime_init(void) {
    char selfdir[BRIDGE_LIB_PATH_MAX];
    char suffix[64];
    void *h;

    if (g_ready) return;
    g_ready = 1;
    self_location(selfdir, sizeof(selfdir), suffix, sizeof(suffix));

    h = NULL;
    g_curl_ok = (open_lib(selfdir, suffix, "libcurl", "libcurl.so.4", "curl_easy_init",
                          &h, g_curl_path, sizeof(g_curl_path)) &&
                 fill_curl(h, &g_curl_api)) ? 1 : 0;
    if (!g_curl_ok) copy_path(g_curl_path, sizeof(g_curl_path), "none");

    h = NULL;
    g_sqlite_ok = (open_lib(selfdir, suffix, "libsqlite3", "libsqlite3.so.0", "sqlite3_open",
                            &h, g_sqlite_path, sizeof(g_sqlite_path)) &&
                   fill_sqlite(h, &g_sqlite_api)) ? 1 : 0;
    if (!g_sqlite_ok) copy_path(g_sqlite_path, sizeof(g_sqlite_path), "none");

    snprintf(g_version, sizeof(g_version), "curl=%s sqlite=%s", g_curl_path, g_sqlite_path);
}

const struct curl_api *bridge_curl(void) {
    return g_curl_ok ? &g_curl_api : NULL;
}

const struct sqlite_api *bridge_sqlite(void) {
    return g_sqlite_ok ? &g_sqlite_api : NULL;
}

const char *bridge_runtime_version(void) {
    return g_version[0] ? g_version : "curl=none sqlite=none";
}
