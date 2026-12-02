/*
 * bridge —— 唯一的原生扩展（纯 C；三个 ABI 变体共用这一份源码）
 *
 * 存在原因：词典笔上的 falcon 小程序运行时不给应用真正可用的平台能力——S7 的裸模块
 * `fs` / `http` / `process` / `sqlite3` 形态各异且没有写接口，X3S / X5 索性没有它们。
 * 本模块随包平铺进 `libs/`，由 libfalcon 的 dynamic_load_jsapi dlopen 后调用
 * custom_init_jsapis，经 registerCModuleLoader 注册**一个**模块 `bridge`：
 *
 *   模块根     takeResult / cancelAll / version
 *   Shell      exec(cmd, timeoutMs, maxBuffer)、cancelAll            —— bridge_exec.c
 *   Fetch      request(url, method, headersText, body, timeoutMs)、  —— bridge_http.c
 *              download(url, outPath, headersText, timeoutMs)
 *   Datas      exists / stat / readdir / readText / writeText /      —— bridge_fs.c
 *              mkdir / rm / rename（全部同步）
 *   Dbase      Database / Statement（旧 sqlite3 模块同形状）          —— bridge_db.c
 *
 * 异步模型：长操作（网络 / 命令）一律「后台线程 + JS 轮询 takeResult」——QuickJS 上下文
 * 非线程安全，不能从后台线程 resolve Promise。JS 侧封装见 src/core/platform/bridge.js。
 *
 * 链接形态：DT_NEEDED 只有 libc / libpthread / libdl。libcurl 与 libsqlite3 不进 NEEDED，
 * 由 bridge_loader.c 在启动时按包内文件名后缀 dlopen；libquickjs 的 JS_* 符号保持未定义，
 * 由宿主进程的全局符号域解析（与 PStore 的 bridge 同形）。
 */

#include "bridge_internal.h"

/* version()：curl / sqlite 实际 dlopen 到的路径，只用于人工排查（不参与机型判断） */
static JSValue bridge_version_fn(JSContext *ctx, JSValueConst this_val, int argc,
                                 JSValueConst *argv) {
    (void)this_val;
    (void)argc;
    (void)argv;
    return JS_NewString(ctx, bridge_runtime_version());
}

/* ---------------- 模块注册 ---------------- */

/* 四个命名空间都是普通对象；Dbase 在 sqlite 加载失败时给 null，
 * 让 JS 侧 summary() 判出 dbase=false 而不是拿到一个调不通的空对象。 */
static int bridge_module_init(JSContext *ctx, JSModuleDef *m) {
    JSValue def = JS_NewObject(ctx);
    if (JS_IsException(def)) return -1;
    JS_SetPropertyStr(ctx, def, "Shell", bridge_shell_object(ctx));
    JS_SetPropertyStr(ctx, def, "Fetch", bridge_fetch_object(ctx));
    JS_SetPropertyStr(ctx, def, "Datas", bridge_datas_object(ctx));
    JS_SetPropertyStr(ctx, def, "Dbase", bridge_dbase_object(ctx));
    JS_SetPropertyStr(ctx, def, "takeResult",
                      JS_NewCFunction(ctx, bridge_js_take_result, "takeResult", 1));
    JS_SetPropertyStr(ctx, def, "cancelAll",
                      JS_NewCFunction(ctx, bridge_js_cancel_all, "cancelAll", 0));
    JS_SetPropertyStr(ctx, def, "version",
                      JS_NewCFunction(ctx, bridge_version_fn, "version", 0));
    JS_SetModuleExport(ctx, m, "default", def);
    return 0;
}

static JSModuleDef *bridge_module_load(JSContext *ctx, const char *moduleName) {
    JSModuleDef *m;
    if (strcmp(moduleName, "bridge") != 0) return NULL;
    m = JS_NewCModule(ctx, moduleName, bridge_module_init);
    if (!m) return NULL;
    JS_AddModuleExport(ctx, m, "default");
    return m;
}

extern void registerCModuleLoader(const char *moduleName, LoadCModuleFunction loader);

JQUICK_EXPORT void custom_init_jsapis(void) {
    /* 先定位 curl / sqlite：version() 与 Fetch / Dbase 的可用性都看这一步的结果 */
    bridge_runtime_init();
    registerCModuleLoader("bridge", &bridge_module_load);
}
