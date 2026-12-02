/*
 * bridge_http.c —— Fetch 命名空间：libcurl 请求 / 整文件下载
 *
 * curl 的所有调用都经 bridge_loader.c 填出来的函数指针表（本 .so 不把 libcurl 写进
 * DT_NEEDED）；curl 加载失败时两个方法仍注册但返回 0，JS 侧 `if (!id)` 走「原生通道不可用」。
 *
 * 数值常量与 libcurl 头文件一致：三个 vendor 版本（7.58 / 7.77 / 7.79）在 CURLOPT_* /
 * CURLINFO_* 上没有差异，因此不需要 vendor 的 curl 头文件参与编译。
 */

#include "bridge_internal.h"

#define BRIDGE_CURLOPT_URL 10002
#define BRIDGE_CURLOPT_POSTFIELDS 10015
#define BRIDGE_CURLOPT_HTTPHEADER 10023
#define BRIDGE_CURLOPT_WRITEDATA 10001
#define BRIDGE_CURLOPT_HEADERDATA 10029
#define BRIDGE_CURLOPT_POST 47
#define BRIDGE_CURLOPT_POSTFIELDSIZE 60
#define BRIDGE_CURLOPT_FOLLOWLOCATION 52
#define BRIDGE_CURLOPT_SSL_VERIFYPEER 64
#define BRIDGE_CURLOPT_SSL_VERIFYHOST 81
#define BRIDGE_CURLOPT_NOSIGNAL 99
#define BRIDGE_CURLOPT_WRITEFUNCTION 20011
#define BRIDGE_CURLOPT_HEADERFUNCTION 20079
#define BRIDGE_CURLOPT_TIMEOUT_MS 155
#define BRIDGE_CURLOPT_CONNECTTIMEOUT_MS 156
#define BRIDGE_CURLINFO_RESPONSE_CODE 0x200002

/* ---------------- curl 回调 ---------------- */

/* 响应头原样累积（含 CRLF）——JS 侧解析成对象，set-cookie 多条靠它恢复。
 * WRITEFUNCTION 与 HEADERFUNCTION 共用这一个回调：两者都是「把这段字节追加进缓冲」。 */
static size_t write_cb(char *ptr, size_t size, size_t nmemb, void *userdata) {
    struct resp_buf *b = (struct resp_buf *)userdata;
    size_t n = size * nmemb;
    if (!bridge_buf_reserve(b, n)) return 0;
    memcpy(b->data + b->len, ptr, n);
    b->len += n;
    b->data[b->len] = '\0';
    return n;
}

/* headersText: "Key: value\r\nKey2: v2"（\r\n 或 \n 均可）→ curl_slist */
static void *parse_header_lines(const struct curl_api *curl, const char *headersText) {
    void *list = NULL;
    char *copy;
    char *save = NULL;
    char *line;
    if (!headersText || !headersText[0]) return NULL;
    copy = bridge_dup_str(headersText);
    if (!copy) return NULL;
    line = strtok_r(copy, "\n", &save);
    while (line) {
        size_t l = strlen(line);
        while (l && (line[l - 1] == '\r' || line[l - 1] == ' ')) line[--l] = '\0';
        if (l) list = curl->slist_append(list, line);
        line = strtok_r(NULL, "\n", &save);
    }
    free(copy);
    return list;
}

/* ---------------- HTTP（libcurl，job 线程里跑） ---------------- */

/* method: "GET"/"POST"；body/bodyLen 为 POST 体（可为空） */
void bridge_do_http(const char *url, const char *method, const char *headersText,
                    const char *body, long bodyLen, long timeoutMs, int insecure,
                    struct http_result *out) {
    const struct curl_api *curl = bridge_curl();
    void *h;
    void *list = NULL;
    int code;
    int isPost = (method && strcmp(method, "POST") == 0);

    memset(out, 0, sizeof(*out));
    if (!curl) {
        out->errMsg = bridge_dup_str("curl runtime not loaded");
        out->curlCode = -1;
        return;
    }

    h = curl->easy_init();
    if (!h) {
        out->errMsg = bridge_dup_str("curl_easy_init failed");
        out->curlCode = -1;
        return;
    }
    list = parse_header_lines(curl, headersText);

    curl->easy_setopt(h, BRIDGE_CURLOPT_URL, url);
    if (list) curl->easy_setopt(h, BRIDGE_CURLOPT_HTTPHEADER, list);
    if (isPost) {
        curl->easy_setopt(h, BRIDGE_CURLOPT_POST, 1L);
        curl->easy_setopt(h, BRIDGE_CURLOPT_POSTFIELDS, body ? body : "");
        curl->easy_setopt(h, BRIDGE_CURLOPT_POSTFIELDSIZE, bodyLen);
    }
    curl->easy_setopt(h, BRIDGE_CURLOPT_WRITEFUNCTION, write_cb);
    curl->easy_setopt(h, BRIDGE_CURLOPT_WRITEDATA, &out->body);
    curl->easy_setopt(h, BRIDGE_CURLOPT_HEADERFUNCTION, write_cb);
    curl->easy_setopt(h, BRIDGE_CURLOPT_HEADERDATA, &out->headers);
    curl->easy_setopt(h, BRIDGE_CURLOPT_TIMEOUT_MS, timeoutMs > 0 ? timeoutMs : 12000L);
    curl->easy_setopt(h, BRIDGE_CURLOPT_CONNECTTIMEOUT_MS, 15000L);
    curl->easy_setopt(h, BRIDGE_CURLOPT_FOLLOWLOCATION, 1L);
    curl->easy_setopt(h, BRIDGE_CURLOPT_NOSIGNAL, 1L);
    if (insecure) {
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYPEER, 0L);
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYHOST, 0L);
    } else {
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYPEER, 1L);
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYHOST, 2L);
    }

    code = curl->easy_perform(h);
    out->curlCode = code;
    out->insecure = insecure;
    if (code == 0) {
        curl->easy_getinfo(h, BRIDGE_CURLINFO_RESPONSE_CODE, &out->status);
    } else {
        char tmp[128];
        const char *msg = curl->easy_strerror(code);
        snprintf(tmp, sizeof(tmp), "curl#%d: %s", code, msg ? msg : "unknown");
        out->errMsg = bridge_dup_str(tmp);
    }
    if (list) curl->slist_free_all(list);
    curl->easy_cleanup(h);
}

void bridge_do_download(const char *url, const char *outPath, const char *headersText,
                        long timeoutMs, int insecure, struct dl_result *out) {
    const struct curl_api *curl = bridge_curl();
    void *h;
    void *list = NULL;
    int code;
    char tmp[1152];
    FILE *f;

    memset(out, 0, sizeof(*out));
    if (!curl) {
        out->errMsg = bridge_dup_str("curl runtime not loaded");
        return;
    }
    if (snprintf(tmp, sizeof(tmp), "%s.tmp", outPath) >= (int)sizeof(tmp)) {
        out->errMsg = bridge_dup_str("path too long");
        return;
    }
    if (!bridge_ensure_parent(outPath)) {
        out->errMsg = bridge_dup_str("mkdir parent failed");
        return;
    }
    f = fopen(tmp, "wb");
    if (!f) {
        out->errMsg = bridge_dup_str("fopen failed");
        return;
    }

    h = curl->easy_init();
    if (!h) {
        fclose(f);
        unlink(tmp);
        out->errMsg = bridge_dup_str("curl_easy_init failed");
        return;
    }
    list = parse_header_lines(curl, headersText);
    curl->easy_setopt(h, BRIDGE_CURLOPT_URL, url);
    if (list) curl->easy_setopt(h, BRIDGE_CURLOPT_HTTPHEADER, list);
    /* 不设 WRITEFUNCTION：curl 默认回调就是 fwrite，WRITEDATA 传 FILE* 直接落盘 */
    curl->easy_setopt(h, BRIDGE_CURLOPT_WRITEDATA, f);
    curl->easy_setopt(h, BRIDGE_CURLOPT_TIMEOUT_MS, timeoutMs > 0 ? timeoutMs : 60000L);
    curl->easy_setopt(h, BRIDGE_CURLOPT_CONNECTTIMEOUT_MS, 15000L);
    curl->easy_setopt(h, BRIDGE_CURLOPT_FOLLOWLOCATION, 1L);
    curl->easy_setopt(h, BRIDGE_CURLOPT_NOSIGNAL, 1L);
    if (insecure) {
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYPEER, 0L);
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYHOST, 0L);
    } else {
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYPEER, 1L);
        curl->easy_setopt(h, BRIDGE_CURLOPT_SSL_VERIFYHOST, 2L);
    }

    code = curl->easy_perform(h);
    if (code == 0) {
        curl->easy_getinfo(h, BRIDGE_CURLINFO_RESPONSE_CODE, &out->status);
    } else {
        char t2[128];
        const char *msg = curl->easy_strerror(code);
        snprintf(t2, sizeof(t2), "curl#%d: %s", code, msg ? msg : "unknown");
        out->errMsg = bridge_dup_str(t2);
    }
    if (list) curl->slist_free_all(list);
    curl->easy_cleanup(h);
    fclose(f);

    if (code == 0 && out->status >= 200 && out->status < 400) {
        if (rename(tmp, outPath) == 0) {
            long long sz = 0;
            bridge_fs_stat(outPath, &sz, NULL, NULL);
            out->size = sz;
            out->ok = 1;
        } else {
            out->errMsg = bridge_dup_str("rename failed");
            unlink(tmp);
        }
    } else {
        unlink(tmp);
        if (!out->errMsg) out->errMsg = bridge_dup_str("http status error");
    }
    out->insecure = insecure;
}

/* ---------------- JS 绑定 ---------------- */

/* Fetch.request(url, method, headersText, body, timeoutMs) → job id；起不来给 0 */
static JSValue bridge_js_fetch_request(JSContext *ctx, JSValueConst this_val, int argc,
                                       JSValueConst *argv) {
    const char *url, *method = NULL, *headers = NULL, *body = NULL;
    size_t bodyLen = 0;
    int timeoutMs = 12000;
    struct job *j;
    (void)this_val;
    if (argc < 1) return JS_ThrowTypeError(ctx, "Fetch.request(url, method, headers, body, timeoutMs)");
    if (!bridge_curl()) return JS_NewInt32(ctx, 0);
    url = JS_ToCString(ctx, argv[0]);
    if (!url) return JS_EXCEPTION;
    if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) method = JS_ToCString(ctx, argv[1]);
    if (argc > 2 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) headers = JS_ToCString(ctx, argv[2]);
    if (argc > 3 && !JS_IsUndefined(argv[3]) && !JS_IsNull(argv[3])) body = JS_ToCStringLen(ctx, &bodyLen, argv[3]);
    if (argc > 4) JS_ToInt32(ctx, &timeoutMs, argv[4]);

    j = (struct job *)calloc(1, sizeof(struct job));
    if (!j) {
        JS_FreeCString(ctx, url);
        if (method) JS_FreeCString(ctx, method);
        if (headers) JS_FreeCString(ctx, headers);
        if (body) JS_FreeCString(ctx, body);
        return JS_ThrowInternalError(ctx, "bridge: out of memory");
    }
    j->kind = BRIDGE_JOB_REQ;
    j->url = bridge_dup_str(url);
    j->method = bridge_dup_str(method ? method : "GET");
    j->headers = bridge_dup_str(headers ? headers : "");
    j->body = body ? bridge_dup_str(body) : bridge_dup_str("");
    j->bodyLen = (long)bodyLen;
    j->timeoutMs = timeoutMs > 0 ? timeoutMs : 12000;
    j->state = 0;
    JS_FreeCString(ctx, url);
    if (method) JS_FreeCString(ctx, method);
    if (headers) JS_FreeCString(ctx, headers);
    if (body) JS_FreeCString(ctx, body);
    if (!j->url || !j->method || !j->headers || !j->body) {
        bridge_job_free(j);
        return JS_ThrowInternalError(ctx, "bridge: out of memory");
    }
    return JS_NewInt32(ctx, bridge_start_job(j));
}

/* Fetch.download(url, outPath, headersText, timeoutMs) → job id；起不来给 0 */
static JSValue bridge_js_fetch_download(JSContext *ctx, JSValueConst this_val, int argc,
                                        JSValueConst *argv) {
    const char *url, *outPath, *headers = NULL;
    int timeoutMs = 60000;
    struct job *j;
    (void)this_val;
    if (argc < 2) return JS_ThrowTypeError(ctx, "Fetch.download(url, outPath, headers, timeoutMs)");
    if (!bridge_curl()) return JS_NewInt32(ctx, 0);
    url = JS_ToCString(ctx, argv[0]);
    outPath = JS_ToCString(ctx, argv[1]);
    if (!url || !outPath) {
        if (url) JS_FreeCString(ctx, url);
        if (outPath) JS_FreeCString(ctx, outPath);
        return JS_EXCEPTION;
    }
    if (argc > 2 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) headers = JS_ToCString(ctx, argv[2]);
    if (argc > 3) JS_ToInt32(ctx, &timeoutMs, argv[3]);

    j = (struct job *)calloc(1, sizeof(struct job));
    if (!j) {
        JS_FreeCString(ctx, url);
        JS_FreeCString(ctx, outPath);
        if (headers) JS_FreeCString(ctx, headers);
        return JS_ThrowInternalError(ctx, "bridge: out of memory");
    }
    j->kind = BRIDGE_JOB_DL;
    j->url = bridge_dup_str(url);
    j->outPath = bridge_dup_str(outPath);
    j->headers = bridge_dup_str(headers ? headers : "");
    j->timeoutMs = timeoutMs > 0 ? timeoutMs : 60000;
    j->state = 0;
    JS_FreeCString(ctx, url);
    JS_FreeCString(ctx, outPath);
    if (headers) JS_FreeCString(ctx, headers);
    if (!j->url || !j->outPath || !j->headers) {
        bridge_job_free(j);
        return JS_ThrowInternalError(ctx, "bridge: out of memory");
    }
    return JS_NewInt32(ctx, bridge_start_job(j));
}

JSValue bridge_fetch_object(JSContext *ctx) {
    JSValue o = JS_NewObject(ctx);
    if (JS_IsException(o)) return o;
    JS_SetPropertyStr(ctx, o, "request",
                      JS_NewCFunction(ctx, bridge_js_fetch_request, "request", 5));
    JS_SetPropertyStr(ctx, o, "download",
                      JS_NewCFunction(ctx, bridge_js_fetch_download, "download", 4));
    return o;
}
