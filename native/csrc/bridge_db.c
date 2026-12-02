/*
 * bridge_db.c —— Dbase 命名空间：SQLite 的 Database / Statement（形状同宿主旧 sqlite3 模块）
 *
 * db.js 实际用到的最小面：
 *   const db = new Database(); db.open(path); db.exec(sql); db.close()
 *   const st = db.prepare(sql); st.bind([...]); st.run(); st.all(); st.columnNameList(); st.finalize()
 * 所有方法同步实现；上层 await 对非 Promise 值与 Promise 一视同仁。
 *
 * 行值约定与宿主旧模块一致：all() 返回**按列顺序的数组的数组**，由 db.js 用
 * columnNameList() 对齐成对象。
 *
 * libsqlite3 经 bridge_loader.c 的函数表调用（不写进 DT_NEEDED）；库加载失败时
 * bridge_dbase_object 返回 null —— JS 侧判 typeof Database !== 'function' 后走降级，
 * 不要挂一个调不通的空对象。
 */

#include "bridge_internal.h"

/* ---------------- 句柄 ---------------- */

typedef struct {
    struct sqlite3 *db;
} bridge_db_handle;

typedef struct {
    struct sqlite3_stmt *st;
    bridge_db_handle *owner;
} bridge_stmt_handle;

static JSClassID bridge_db_class_id;
static JSClassID bridge_stmt_class_id;

static void db_finalizer(JSRuntime *rt, JSValue val) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_db_handle *d = (bridge_db_handle *)JS_GetOpaque(val, bridge_db_class_id);
    (void)rt;
    if (!d) return;
    if (d->db && sql) sql->close(d->db);
    free(d);
}

static void stmt_finalizer(JSRuntime *rt, JSValue val) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_stmt_handle *s = (bridge_stmt_handle *)JS_GetOpaque(val, bridge_stmt_class_id);
    (void)rt;
    if (!s) return;
    if (s->st && sql) sql->finalize(s->st);
    free(s);
}

static const JSClassDef db_class_def = {
    "Database",
    .finalizer = db_finalizer,
};

static const JSClassDef stmt_class_def = {
    "Statement",
    .finalizer = stmt_finalizer,
};

static bridge_db_handle *db_of(JSContext *ctx, JSValueConst val) {
    bridge_db_handle *d = (bridge_db_handle *)JS_GetOpaque(val, bridge_db_class_id);
    if (!d) {
        JS_ThrowTypeError(ctx, "非法 Database 实例");
        return NULL;
    }
    return d;
}

static bridge_stmt_handle *stmt_of(JSContext *ctx, JSValueConst val) {
    bridge_stmt_handle *s = (bridge_stmt_handle *)JS_GetOpaque(val, bridge_stmt_class_id);
    if (!s) {
        JS_ThrowTypeError(ctx, "非法 Statement 实例");
        return NULL;
    }
    if (!s->st) {
        JS_ThrowTypeError(ctx, "Statement 已结束");
        return NULL;
    }
    return s;
}

/* ---------------- Database ---------------- */

static JSValue db_ctor(JSContext *ctx, JSValueConst new_target, int argc, JSValueConst *argv) {
    bridge_db_handle *d;
    JSValue obj;
    (void)new_target;
    (void)argc;
    (void)argv;
    d = (bridge_db_handle *)calloc(1, sizeof(bridge_db_handle));
    if (!d) return JS_ThrowOutOfMemory(ctx);
    obj = JS_NewObjectClass(ctx, bridge_db_class_id);
    if (JS_IsException(obj)) {
        free(d);
        return obj;
    }
    JS_SetOpaque(obj, d);
    return obj;
}

static JSValue db_open(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_db_handle *d = db_of(ctx, this_val);
    const char *path;
    int rc;
    if (!d || !sql) return JS_EXCEPTION;
    if (argc < 1) return JS_ThrowTypeError(ctx, "open(path) 缺 path");
    path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    if (d->db) {
        sql->close(d->db);
        d->db = NULL;
    }
    rc = sql->open(path, &d->db);
    if (rc != BRIDGE_SQLITE_OK) {
        JSValue out = JS_NewString(ctx, d->db ? sql->errmsg(d->db) : "sqlite3_open 失败");
        if (d->db) {
            sql->close(d->db);
            d->db = NULL;
        }
        JS_FreeCString(ctx, path);
        return out;
    }
    sql->busy_timeout(d->db, 3000);
    JS_FreeCString(ctx, path);
    return JS_NewInt32(ctx, 0);
}

static JSValue db_exec(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_db_handle *d = db_of(ctx, this_val);
    const char *text;
    char *err = NULL;
    int rc;
    if (!d || !sql) return JS_EXCEPTION;
    if (argc < 1) return JS_ThrowTypeError(ctx, "exec(sql) 缺 sql");
    if (!d->db) return JS_NewString(ctx, "数据库未打开");
    text = JS_ToCString(ctx, argv[0]);
    if (!text) return JS_EXCEPTION;
    rc = sql->exec(d->db, text, NULL, NULL, &err);
    JS_FreeCString(ctx, text);
    if (rc != BRIDGE_SQLITE_OK) {
        JSValue out = JS_NewString(ctx, err ? err : sql->errmsg(d->db));
        if (err) sql->free_(err);
        return out;
    }
    if (err) sql->free_(err);
    return JS_NewInt32(ctx, 0);
}

static JSValue db_prepare(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_db_handle *d = db_of(ctx, this_val);
    const char *text;
    struct sqlite3_stmt *st = NULL;
    bridge_stmt_handle *s;
    JSValue obj;
    int rc;
    if (!d || !sql) return JS_EXCEPTION;
    if (argc < 1) return JS_ThrowTypeError(ctx, "prepare(sql) 缺 sql");
    if (!d->db) return JS_NULL;
    text = JS_ToCString(ctx, argv[0]);
    if (!text) return JS_EXCEPTION;
    rc = sql->prepare_v2(d->db, text, -1, &st, NULL);
    JS_FreeCString(ctx, text);
    if (rc != BRIDGE_SQLITE_OK || !st) {
        if (st) sql->finalize(st);
        return JS_NULL;
    }
    s = (bridge_stmt_handle *)calloc(1, sizeof(bridge_stmt_handle));
    if (!s) {
        sql->finalize(st);
        return JS_ThrowOutOfMemory(ctx);
    }
    s->st = st;
    s->owner = d;
    obj = JS_NewObjectClass(ctx, bridge_stmt_class_id);
    if (JS_IsException(obj)) {
        sql->finalize(st);
        free(s);
        return obj;
    }
    JS_SetOpaque(obj, s);
    return obj;
}

static JSValue db_close(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_db_handle *d = db_of(ctx, this_val);
    (void)argc;
    (void)argv;
    if (!d || !sql) return JS_EXCEPTION;
    if (d->db) {
        sql->close(d->db);
        d->db = NULL;
    }
    return JS_UNDEFINED;
}

static int js_array_len(JSContext *ctx, JSValueConst arr) {
    JSValue lenv = JS_GetPropertyStr(ctx, arr, "length");
    int32_t n = 0;
    if (JS_IsException(lenv)) return 0;
    if (JS_ToInt32(ctx, &n, lenv) < 0) n = 0;
    JS_FreeValue(ctx, lenv);
    return n > 0 ? (int)n : 0;
}

/* ---------------- Statement ---------------- */

static JSValue st_bind(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_stmt_handle *s = stmt_of(ctx, this_val);
    int len, i;
    if (!s || !sql) return JS_EXCEPTION;
    if (argc < 1) return JS_ThrowTypeError(ctx, "bind(params) 缺 params");
    if (!JS_IsArray(ctx, argv[0])) return JS_ThrowTypeError(ctx, "bind 参数必须是数组");
    len = js_array_len(ctx, argv[0]);
    for (i = 0; i < len; i++) {
        JSValue v = JS_GetPropertyUint32(ctx, argv[0], (uint32_t)i);
        int idx = i + 1;
        int rc = BRIDGE_SQLITE_OK;
        if (JS_IsException(v)) return JS_EXCEPTION;
        if (JS_IsNull(v) || JS_IsUndefined(v)) {
            rc = sql->bind_null(s->st, idx);
        } else if (JS_IsBool(v)) {
            rc = sql->bind_int(s->st, idx, JS_ToBool(ctx, v) ? 1 : 0);
        } else if (JS_IsNumber(v)) {
            double d = 0;
            if (JS_ToFloat64(ctx, &d, v) < 0) {
                JS_FreeValue(ctx, v);
                return JS_EXCEPTION;
            }
            if (d == (double)(int64_t)d) {
                rc = sql->bind_int64(s->st, idx, (long long)d);
            } else {
                rc = sql->bind_double(s->st, idx, d);
            }
        } else {
            size_t n = 0;
            const char *str = JS_ToCStringLen(ctx, &n, v);
            if (!str) {
                JS_FreeValue(ctx, v);
                return JS_EXCEPTION;
            }
            rc = sql->bind_text(s->st, idx, str, (int)n, BRIDGE_SQLITE_TRANSIENT);
            JS_FreeCString(ctx, str);
        }
        JS_FreeValue(ctx, v);
        if (rc != BRIDGE_SQLITE_OK) {
            return JS_ThrowInternalError(ctx, "bind 失败：%s", sql->errmsg(s->owner->db));
        }
    }
    return JS_NewInt32(ctx, 0);
}

static JSValue st_run(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_stmt_handle *s = stmt_of(ctx, this_val);
    int rc;
    (void)argc;
    (void)argv;
    if (!s || !sql) return JS_EXCEPTION;
    rc = sql->step(s->st);
    if (rc == BRIDGE_SQLITE_DONE || rc == BRIDGE_SQLITE_ROW) {
        sql->reset(s->st);
        return JS_NewInt32(ctx, 0);
    }
    return JS_NewString(ctx, sql->errmsg(s->owner->db));
}

static JSValue column_value(JSContext *ctx, const struct sqlite_api *sql,
                            struct sqlite3_stmt *st, int col) {
    switch (sql->column_type(st, col)) {
        case BRIDGE_SQLITE_NULL:
            return JS_NULL;
        case BRIDGE_SQLITE_INTEGER:
            return JS_NewInt64(ctx, sql->column_int64(st, col));
        case BRIDGE_SQLITE_FLOAT:
            return JS_NewFloat64(ctx, sql->column_double(st, col));
        case BRIDGE_SQLITE_BLOB: {
            const void *p = sql->column_blob(st, col);
            int n = sql->column_bytes(st, col);
            return JS_NewStringLen(ctx, (const char *)(p ? p : ""), (size_t)(n > 0 ? n : 0));
        }
        case BRIDGE_SQLITE_TEXT:
        default: {
            const unsigned char *p = sql->column_text(st, col);
            int n = sql->column_bytes(st, col);
            return JS_NewStringLen(ctx, (const char *)(p ? p : (const unsigned char *)""),
                                   (size_t)(n > 0 ? n : 0));
        }
    }
}

static JSValue st_all(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_stmt_handle *s = stmt_of(ctx, this_val);
    JSValue rows;
    int row = 0;
    int rc;
    (void)argc;
    (void)argv;
    if (!s || !sql) return JS_EXCEPTION;
    rows = JS_NewArray(ctx);
    if (JS_IsException(rows)) return rows;
    while ((rc = sql->step(s->st)) == BRIDGE_SQLITE_ROW) {
        int n = sql->column_count(s->st);
        int i;
        JSValue r = JS_NewArray(ctx);
        if (JS_IsException(r)) {
            JS_FreeValue(ctx, rows);
            return r;
        }
        for (i = 0; i < n; i++) {
            JSValue v = column_value(ctx, sql, s->st, i);
            if (JS_IsException(v)) {
                JS_FreeValue(ctx, r);
                JS_FreeValue(ctx, rows);
                return v;
            }
            JS_SetPropertyUint32(ctx, r, (uint32_t)i, v);
        }
        JS_SetPropertyUint32(ctx, rows, (uint32_t)row, r);
        row++;
    }
    sql->reset(s->st);
    if (rc != BRIDGE_SQLITE_DONE) {
        JS_FreeValue(ctx, rows);
        return JS_ThrowInternalError(ctx, "查询失败：%s", sql->errmsg(s->owner->db));
    }
    return rows;
}

static JSValue st_column_names(JSContext *ctx, JSValueConst this_val, int argc,
                               JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_stmt_handle *s = stmt_of(ctx, this_val);
    JSValue out;
    int n, i;
    (void)argc;
    (void)argv;
    if (!s || !sql) return JS_EXCEPTION;
    out = JS_NewArray(ctx);
    if (JS_IsException(out)) return out;
    n = sql->column_count(s->st);
    for (i = 0; i < n; i++) {
        const char *name = sql->column_name(s->st, i);
        JS_SetPropertyUint32(ctx, out, (uint32_t)i, JS_NewString(ctx, name ? name : ""));
    }
    return out;
}

static JSValue st_finalize(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    const struct sqlite_api *sql = bridge_sqlite();
    bridge_stmt_handle *s = (bridge_stmt_handle *)JS_GetOpaque(this_val, bridge_stmt_class_id);
    (void)argc;
    (void)argv;
    if (s) {
        if (s->st && sql) {
            sql->finalize(s->st);
            s->st = NULL;
        }
        free(s);
        JS_SetOpaque(this_val, NULL);
    }
    return JS_UNDEFINED;
}

/* ---------------- 模块注册 ---------------- */

static const JSCFunctionListEntry db_funcs[] = {
    JS_CFUNC_DEF("open", 1, db_open),
    JS_CFUNC_DEF("exec", 1, db_exec),
    JS_CFUNC_DEF("prepare", 1, db_prepare),
    JS_CFUNC_DEF("close", 0, db_close),
};

static const JSCFunctionListEntry stmt_funcs[] = {
    JS_CFUNC_DEF("bind", 1, st_bind),
    JS_CFUNC_DEF("run", 0, st_run),
    JS_CFUNC_DEF("all", 0, st_all),
    JS_CFUNC_DEF("columnNameList", 0, st_column_names),
    JS_CFUNC_DEF("finalize", 0, st_finalize),
};

/* Statement 也可构造（空句柄，方法给「已结束」），与宿主旧 sqlite3 模块的导出面一致 */
static JSValue stmt_ctor(JSContext *ctx, JSValueConst new_target, int argc, JSValueConst *argv) {
    bridge_stmt_handle *s;
    JSValue obj;
    (void)new_target;
    (void)argc;
    (void)argv;
    s = (bridge_stmt_handle *)calloc(1, sizeof(bridge_stmt_handle));
    if (!s) return JS_ThrowOutOfMemory(ctx);
    obj = JS_NewObjectClass(ctx, bridge_stmt_class_id);
    if (JS_IsException(obj)) {
        free(s);
        return obj;
    }
    JS_SetOpaque(obj, s);
    return obj;
}

/* 类（class）挂在 JSRuntime 上，不是挂在模块上：宿主若在同一进程里换一个 runtime
 * （重新加载小程序），类 ID 还在、注册关系却没了，必须按 runtime 重注册一次
 * （JS_NewClass 对同一 (runtime, id) 重复调用只是失败返回，无副作用）。 */
static JSRuntime *bridge_classes_rt;

static void ensure_classes(JSContext *ctx) {
    JSRuntime *rt = JS_GetRuntime(ctx);
    if (bridge_classes_rt == rt) return;
    if (!bridge_db_class_id) JS_NewClassID(&bridge_db_class_id);
    if (!bridge_stmt_class_id) JS_NewClassID(&bridge_stmt_class_id);
    JS_NewClass(rt, bridge_db_class_id, &db_class_def);
    JS_NewClass(rt, bridge_stmt_class_id, &stmt_class_def);
    bridge_classes_rt = rt;
}

static JSValue make_class(JSContext *ctx, JSClassID id, const char *name,
                          const JSCFunctionListEntry *funcs, int nfuncs,
                          JSCFunction *ctor) {
    JSValue proto = JS_NewObject(ctx);
    JSValue c;
    if (JS_IsException(proto)) return proto;
    JS_SetPropertyFunctionList(ctx, proto, funcs, nfuncs);
    JS_SetClassProto(ctx, id, JS_DupValue(ctx, proto));
    c = JS_NewCFunction2(ctx, ctor, name, 0, JS_CFUNC_constructor, 0);
    JS_SetPropertyStr(ctx, c, "prototype", JS_DupValue(ctx, proto));
    JS_FreeValue(ctx, proto);
    return c;
}

JSValue bridge_dbase_object(JSContext *ctx) {
    JSValue o, dbc, stc;
    if (!bridge_sqlite()) return JS_NULL;
    ensure_classes(ctx);
    o = JS_NewObject(ctx);
    if (JS_IsException(o)) return o;
    dbc = make_class(ctx, bridge_db_class_id, "Database", db_funcs,
                     (int)(sizeof(db_funcs) / sizeof(db_funcs[0])), db_ctor);
    stc = make_class(ctx, bridge_stmt_class_id, "Statement", stmt_funcs,
                     (int)(sizeof(stmt_funcs) / sizeof(stmt_funcs[0])), stmt_ctor);
    JS_SetPropertyStr(ctx, o, "Database", dbc);
    JS_SetPropertyStr(ctx, o, "Statement", stc);
    return o;
}
