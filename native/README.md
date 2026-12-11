# native/ —— 原生扩展 `bridge`（三 ABI 变体）

小程序运行时不给应用可用的平台能力：S7 的裸模块 `fs` / `http` / `process` / `sqlite3` 形态各异
且没有写接口，X3S（RK3566，aarch64）、X5（CV1826，armhf）索性没有它们。本目录把这些能力编成
**一个**随包分发的原生扩展，由 libfalcon 的 `dynamic_load_jsapi` dlopen 后调用
`custom_init_jsapis()`，经 `registerCModuleLoader` 注册唯一模块 `bridge`。
JS 侧唯一入口是 [`../src/core/platform/bridge.js`](../src/core/platform/bridge.js)，S7 也走它。

## 模块契约

| 成员 | 方法 | 说明 |
|---|---|---|
| `Shell` | `exec(cmd, timeoutMs, maxBuffer)` / `cancelAll()` | fork + `/bin/sh -c`，超时强杀；返回 job id，起不来给 0 |
| `Fetch` | `request(url, method, headersText, body, timeoutMs)` / `download(url, outPath, headersText, timeoutMs)` | libcurl；返回 job id，curl 不在时给 0 |
| `Datas` | `exists` / `stat` / `readdir` / `readText` / `writeText` / `mkdir` / `rm` / `rename` | 全部同步，失败给安全默认（`false` / `null` / `"[]"`）；JS 门面只透出 fsutil 用到的几个（**没有写函数**，见 `AGENTS.md`） |
| `Dbase` | `Database` / `Statement` | 与宿主旧 `sqlite3` 模块同形状；sqlite 加载失败时 `Dbase` 是 `null` |
| 模块根 | `takeResult(id)` / `cancelAll()` / `version()` | 结果 JSON 取一次即消费；`version()` 给 `curl=<路径> sqlite=<路径>`（没加载上的是 `none`） |

- 异步模型：网络与命令在后台线程跑，JS 轮询 `takeResult`（QuickJS 上下文非线程安全，不能从
  后台线程 resolve Promise）。`Datas` 全同步。
- 结果 JSON：exec `{code,stdout,stderr,…}`；request `{status,headers,body,…}` 或 `{error}`；
  download `{ok,status,error,…}`。`headers` / `body` 是原始文本，JS 侧自己解析。
- `readdir` 返回 JSON 数组文本，`stat` 返回 `{"size":<int>,"mtimeMs":<int>,"isDir":<bool>}`。

## 链接形态（改之前先读）

`DT_NEEDED` 只允许 `libc` / `libpthread` / `libdl`：

- **libcurl / libsqlite3 不进 NEEDED**，由 `bridge_loader.c` 在运行期定位（宿主优先，顺序见下）；
- **libquickjs 的 `JS_*` 符号保持未定义**，由宿主进程的全局符号域（libfalcon）解析。
  PStore 的 `libjsapi_bridge.so` 的 NEEDED 里同样没有 libquickjs，在同族 falcon 运行时上工作；
- 因此链接时**不传** `-lcurl` / `-lsqlite3`、也不传任何桩 .so。`native/tools/inspect_elf.py`
  把这条钉死（命中 `libcurl*` / `libsqlite3*` / `libquickjs*` 即失败）。
- **不要 `dlopen` 与宿主同名 SONAME 的私有库**：`libfalcon.so` 按机型 `NEEDED` `libsqlite3.so.0` /
  `libcurl.so.4`（已核样本：S7、X7 有，X3S 没有；X8 未核），宿主已把它们加载进进程。再加载一份
  包内副本，同一个符号名会在进程里出现两次：后加载那份的内部全局调用被先加载那份解析（先加载的
  在全局符号域），它自己的静态函数指针表（unix VFS 的 `aSyscall[].pCurrent` 一类）不会被初始化，
  首次调用 `blx 0` → `pc=0`、SIGSEGV，整个 miniapp 进程被 guardian 重启（现象：点开应用后
  卡住数秒、黑屏、回桌面）。PMS 装机时改名只改 SONAME、不改 `sqlite3_*` / `curl_*` 符号名，
  挡不住这种冲突。

运行期定位（`bridge_loader.c`）：宿主已有就复用，没有才用包内副本。

1. `dlsym(RTLD_DEFAULT, "sqlite3_open")` / `curl_easy_init` 命中 → 直接用宿主那份，
   `version()` 报 SONAME（`libsqlite3.so.0` / `libcurl.so.4`），`maps` 指向 `/usr/lib`；
2. 否则 `dlopen("<SONAME>")` 走默认搜索路径——宿主已加载时得到的是同一个对象，不新增副本；
3. 再否则用包内副本：`dladdr(&custom_init_jsapis)` 取自身目录，从自身文件名取 PMS 后缀
   （`libjsapi_bridge_883858045.so` → `_883858045`；PMS 给同包所有 `.so` 加同一后缀并改写
   SONAME），候选名 `<stem><后缀>.so` → `<stem>.so`，候选目录依次为自身目录 →
   `$LOLIAPP_JSAPI_LIBDIR` → `$LOLIAPP_DEVICE`；
4. 全失败不崩：curl 缺 → `Fetch` 两个方法返回 0、`version()` 里 `curl=none`；sqlite 缺 →
   `Dbase` 为 `null`，JS 侧 `summary()` 判出 `dbase=false` 并降级。

> 现状：代码仍把包内副本排在最前（上面的第 3 步在前），S7 / X7 / X8 上启动约 1 s 内即 SIGSEGV。
> 按上面的顺序改，改动只涉及 `bridge_loader.c` 的候选循环。

## 源码组织

每个单元 < 20KB；`bridge.c` 只留导出入口与模块注册。

| 文件 | 内容 |
|---|---|
| `bridge.c` | `custom_init_jsapis`（唯一导出）、`registerCModuleLoader("bridge", …)`、`version()` |
| `bridge_common.c` | 时间、`bridge_dup_str`、响应/JSON 输出缓冲（`bridge_jbuf_*`） |
| `bridge_fs.c` | `Datas` 实现与绑定 |
| `bridge_http.c` | libcurl 请求 / 整文件下载（经函数表调用）与 `Fetch` 绑定 |
| `bridge_exec.c` | `fork` + `/bin/sh -c` + 超时强杀与 `Shell` 绑定 |
| `bridge_job.c` | 任务队列 / 后台线程 / TLS 降级标志 + `takeResult` / `cancelAll` |
| `bridge_db.c` | `Dbase`：SQLite `Database` / `Statement`（经函数表调用） |
| `bridge_loader.c` | `dladdr` 定位 + 候选 `dlopen` + curl / sqlite 函数表（`bridge_curl()` / `bridge_sqlite()`） |
| `bridge_internal.h` | 共享结构体、宏、函数表定义与跨文件声明（仅本目录内部用） |

跨文件函数去掉 `static`，并在 `bridge_internal.h` 里用 `BRIDGE_INTERNAL`
（`__attribute__((visibility("hidden")))`）显式标成 hidden。新增文件要同步加进 `native/build.sh`
的 `SRCS`。

## 三个 ABI 变体

`native/profiles.json` 是变体、编译目标、vendor 族的唯一出处（`scripts/stage_abi.py` 也读它）：

| variant | 设备 | 编译目标 | vendor | 产物 |
|---|---|---|---|---|
| `glibc-s` | S7 / X5 / S6P | `arm-linux-gnueabihf.2.17`（zig） | `s6p` | `native/prebuilt/glibc-s/libjsapi_bridge.so` |
| `glibc-x` | X3S | `aarch64-linux-gnu.2.28`（zig） | `x3s` | `native/prebuilt/glibc-x/libjsapi_bridge.so` |
| `uclibc-a` | A6P | Buildroot 2018.11 uClibc 工具链 | `a6p` | `native/prebuilt/uclibc-a/libjsapi_bridge.so` |

armv7-glibc 只出一个变体：S7 / X5 / S6P 的 vendor 库本来就是同一份二进制，2.17 目标编一次即可。
aarch64 的 vendor 用 **X3S 真机 `/usr/lib` 的原件**（curl 7.58 系、sqlite 3.21.0），不用 P5 的
versionInfo——那两份要 GLIBC_2.34 + OpenSSL 3，X3S 装不上。

## 构建

```bash
bash native/fetch-vendor.sh        # 拉 vendor 原件（只需一次，产物入库）
bash native/build.sh glibc-s       # 单个变体（zig 交叉编译）
bash native/build.sh               # 不给参数：按 profiles.json 顺序编 zig 的两个变体
bash native/build-uclibc-remote.sh <ssh主机>   # uclibc-a：借一台 Linux 主机编，只把 .so 拉回来
python native/tools/inspect_elf.py native/prebuilt/glibc-s/libjsapi_bridge.so --variant glibc-s
```

- zig 路径由 `native/find-zig.sh` 解析（`$ZIG` 显式指定 → `.venv-zig` → PATH → 工作区便携 zig）。
- `uclibc-a` 的编译器是**厂商的 x86_64 Linux 可执行文件**，Windows / macOS 上解包也跑不起来
  （`fetch-toolchain.sh` 会实跑一次 `gcc --version` 判定并如实报错）。所以这条走
  `build-uclibc-remote.sh`：把源码传过去 → 远端下工具链（同 URL / sha256）→ 厂商 gcc 编 →
  只把 `native/prebuilt/uclibc-a/libjsapi_bridge.so` 拉回来。有 Linux（含 WSL2）时可以省掉这层，
  直接 `fetch-toolchain.sh` + `build.sh uclibc-a`。
- 产物入库，日常 `bash scripts/build.sh` 不需要任何交叉工具链；只有改 C 源码才重编。

三个变体共用的编译项与理由：

- `-D_FILE_OFFSET_BITS=64`（armv7 必需）：不加它，32 位 `stat()` 在真机上每次 `EINVAL(22)`，
  现象是 `Datas.exists` 永远 false、下载读不到大小（实测 `sizeof(struct stat)=88`、
  `stat64=104`，见 [`../docs/X5适配.md`](../docs/X5适配.md) §2.2）。aarch64 是 LP64，不需要。
- `-Wl,--version-script=native/exports.map` 只导出 `custom_init_jsapis`：否则 zig 的
  compiler_rt 会带进数百个导出符号，与宿主进程的同名符号互相插桩。
- `-Wl,-soname,libjsapi_bridge.so`：装机后 PMS 会再改写内嵌名。

## vendor 库

`bash native/fetch-vendor.sh` 生成 `native/vendor/{s6p,a6p,x3s}/{lib,include}/` 与
`native/vendor/SHA256SUMS`（每个 lib 一行，注释里写来源与整包 sha256）。

| 族 | curl | sqlite3 | 备注 |
|---|---|---|---|
| `s6p` | 7.77.0 | 3.33.0 | S6P versionInfo（S7 / X5 / S6P 共用）；`libsqlite3.so` 与 X5 `/usr/lib/libsqlite3.so.0` 逐字节相同 |
| `a6p` | 7.79.1 | 3.39.2（`KSQLite` 定制分支） | A6P versionInfo；uClibc |
| `x3s` | 7.58 系 | 3.21.0 | X3S 真机 `/usr/lib` 原件；头文件取上游 curl 7.58.0 / sqlite 3.21.0 |

包内文件名保持 vendor 原名（`libcurl.so` / `libsqlite3.so`）：装机后 PMS 本来就会改名并改写
SONAME，预先按 SONAME 命名没有意义。bridge 自己只经 `dlsym` 调用这两个库，所以 vendor 的
`include/` 不参与编译，留作对照真机库版本。

## 设备侧验证

启动日志 `[bridge] shell=1 fetch=1 datas=1 dbase=1` 是四个能力都注册上的判据；`version()` 里的
`curl=<…> sqlite=<…>` 报的是**实际 dlopen 到的那份**：

- 宿主自带这两个库的机型（如 S7 / X7）：应报 SONAME（`libcurl.so.4` / `libsqlite3.so.0`）；
- 宿主没有这两个库的机型（如 X3S / A6P）：才报 `<pkg>/<appid>/<slot>/libs/…`。

两种情况都要求**每个库在进程里恰好一份**：

```bash
devctl run 'grep -E "libsqlite3|libcurl" /proc/$(pidof miniapp)/maps | awk "{print \$NF}" | sort -u'
```

出现两个路径（例如 `libsqlite3.so.0` 与 `libsqlite3_<后缀>.so` 并存）就是走向崩溃的配置，
先查 `bridge_loader.c` 的候选顺序。八项能力的一次性自检在 `src/pages/probe/capability.js`，
用 `bash scripts/build_probe.sh` 打独立 appid，跑起来看 `[cap]` 日志。
