# native/ —— X3S / X5 原生扩展（libjsapi_bpnnet.so）

X3S（RK3566「CHERRY」，aarch64，fw 3.4.5）与 X5（CV1826，armhf，fw 3.4.6）的小程序运行时
都没有 S7 的 `fs` / `http` / `process` 裸模块，也没有 `sqlite3`；下载引擎、本地库、Cookie
会话、状态库都失去入口。本目录把这几块能力编成一个随 `.amr` 分发的原生扩展，运行时由
libfalcon 的 `dynamic_load_jsapi` 加载，`custom_init_jsapis()` 里注册两个裸模块：

| 模块 | 内容 | JS 侧 |
|---|---|---|
| `bpnnet` | fs exists/stat/readdir/readText/writeText/mkdir/rm/rename、libcurl request（收响应头）/ download、fork + `/bin/sh -c` exec | `src/core/platform/bridge.js`（request/log/fsutil/exec 的 import 失败回退） |
| `sqlite3` | `Database`（open/exec/prepare/close）、`Statement`（bind/run/all/columnNameList/finalize），与 S7 原生模块同形状 | `src/core/platform/db.js` 零改动 |

设备自带 `libcurl.so.4` 与 `libsqlite3.so.0`，扩展通过 DT_NEEDED 使用它们；
`libquickjs.so` 由宿主进程已加载。两个机型用的是同一份源码，只是交叉编译目标与平台目录不同：

| | X3S | X5 |
|---|---|---|
| 目标 | `aarch64-linux-gnu.2.29` | `arm-linux-gnueabihf.2.23` |
| 脚本 | `build-aarch64.sh` | `build-armhf.sh` |
| 桩 | `stubs-aarch64/` | `stubs-armhf/` |
| 产物 | `libs/arm64-cherry3566/libjsapi_bpnnet.so` | `libs/arm-coco/libjsapi_bpnnet.so` |

平台目录名是**各机型固件自带的预设包**里写死的（`/etc/miniapp/resources/presetpkgs/*.amr`：
X5 是 `libs/arm-coco/`、X3S 是 `libs/arm64-cherry3566/`）。装机时 PMS 只把匹配本机的那一层
改名成 `libs/`、删掉其它平台目录，并给 `.so` 补数字后缀 + 跑 `patchelf`。名字写错不会报错，
只会静默不加载 —— 现象是 `import('bpnnet')` 去 `framework/js_modules/` 找同名 JS 模块并失败。

## 带 sku 与无 sku 两种目录形态

平台按 `libs/<arch>-<sku>/` 找本机那一层，`<sku>` 是编 miniapp 时的
`-DJQUICK_TARGET_SKU=`（工作区 `docs/posc-docs/jsapi/arch.md:20-30`，同处还写着
「该细分目录不存在才用 `libs/<arch>/`」）。所以 sku **不是架构属性**：同是 armhf，
X5 的 `libfalcon` 里有 `coco` 字面量，S7 / a6pro / a7pro 的同一个函数里没有任何 sku
与 `-` 分隔符（S7 自己也不加载本扩展，见下）。

我们的产物固定落 `libs/<arch>-<sku>/`，因为那是唯一在真机上验过的形态。`libs/<arch>/`
这条回退路径**在本仓库尚未真机验证过**，它的用途只有一个：新机型第一次进场、还没读到
sku 时，先发一个无 sku 包把「产物层不对」和「命名层不对」分开（能加载 = 架构对、只是
名字不对）。

产出试探包不需要改源码或重编，直接重打包现成 `.amr`：

```bash
bash scripts/build_probe.sh                                     # 探针 appid，不碰正式数据
python scripts/nosku_probe.py build/<探针appid>.<ver>.amr        # → build/nosku/<同名文件>
bash scripts/install.sh "build/nosku/<探针appid>.<ver>.amr" --no-build
```

装机那行**必须给显式路径并保留引号**：`devctl install --appid <id>` 只在 `build/`
平铺找最新的包，会装回带 sku 的原包；Windows 路径不加引号会被 bash 吞掉反斜杠，
同样退化成按 appid 找包。脚本只改 `libs/` 目录名与 `manifest.json` 的 `cert` 键，
`.so` 与字节码逐字节不动。

未验证项（换机型时按这两条收尾，别凭静态代码下结论）：

- `libs/<arch>/` 形态能否被加载：装完看 `src/pages/probe/capability.js` 的 `[cap] bridge=`，
  再用 `find <pkg>/<slot> -name '*.so'` 确认 `libs/` 实际长相
- 带 sku 与无 sku 目录**同时存在**时装机选谁（决定它能不能当「通用包 + 机型特化包」的机制）：
  用 `python scripts/nosku_probe.py <包> --keep-sku` 产 `build/nosku/both/<包名>`，
  同样看 `[cap] bridge=` 与 `find <pkg>/<slot>/libs` 里留下的是哪一份

两类产物都在 `build/nosku/` 下（并存包在 `both/` 子目录），不在 `build/` 平铺层，
所以 `devctl install --appid` 不会误选它们。

## 源码组织

`native/csrc/` 按能力分文件，每个单元 < 20KB；`bpnnet.c` 只留导出入口与模块注册：

| 文件 | 内容 |
|---|---|
| `bpnnet.c` | `custom_init_jsapis`（唯一导出）、`registerCModuleLoader`、`bpnnet_module_init` 的注册表 |
| `bpnnet_common.c` | 时间、`dup_str`、响应/JSON 输出缓冲（`jbuf_*`） |
| `bpnnet_fs.c` | fs 实现 + `fs*` 绑定 |
| `bpnnet_http.c` | libcurl 声明、`do_http`/`do_download` + `startRequest`/`startDownload` 绑定 |
| `bpnnet_exec.c` | `fork` + `/bin/sh -c` + 超时强杀 + `startExec` 绑定 |
| `bpnnet_job.c` | 任务队列、后台线程、TLS 降级标志 + `takeResult`/`cancelAll` 绑定 |
| `bpnnet_internal.h` | 共享结构体、宏与跨文件函数声明（仅本目录内部用） |

跨文件函数去掉 `static`，并在 `bpnnet_internal.h` 里用 `BPNNET_INTERNAL`
（`__attribute__((visibility("hidden")))`）显式标成 hidden——不依赖编译参数、
也不会在 `-fPIC` 下多绕一层 GOT。新增文件要同步加进 `build-aarch64.sh` 的源文件列表。

## 构建

产物已入库（`libs/arm64-cherry3566/libjsapi_bpnnet.so`），正常 `bash scripts/build.sh`
不需要 zig。只有改 C 源码时才重新编：

```bash
python -m venv .venv-zig
.venv-zig/bin/pip install ziglang
bash native/build-aarch64.sh
```

`build-aarch64.sh` 用 zig 交叉编译 **aarch64-linux-gnu.2.29**，链接 `native/stubs-aarch64/`
里的设备原件（只满足链接期符号解析），产物落到 `libs/arm64-cherry3566/`，随后用
`native/tools/inspect_elf.py` 自检：ELF class 与机器类型（ELF64/AArch64 或 ELF32/ARM）/ glibc 需求 /
`custom_init_jsapis` 导出 / 无内部符号泄漏。

armhf 版有两个**不能删**的编译项（`build-armhf.sh` 里有注释与实测数字）：

- `-D_FILE_OFFSET_BITS=64`：不加它，zig 编出的 32 位 `stat()` 在 X5 上每次 `EINVAL(22)`，
  fs 能力全废（`exists` 永远 false、下载读不到大小）。
- `-Wl,--version-script=native/exports.map`：压掉 zig compiler_rt 带进来的数百个导出符号，
  否则会和宿主进程的同名符号互相插桩。

`stubs-armhf/` 的三个桩就是 X5 设备 `/usr/lib` 的原件（`libquickjs.so`、`libcurl.so.4.7.0`、
`libsqlite3.so.0.8.6`，后者 `sqlite3_libversion` = 3.33.0）。sha256：

```
187ab0c810e6c501f29de28d564f680b4d3355d1e4f1b87605a404cd7968299f  libquickjs.so
5215810ee4f9427529f6379e0eae749e0b0d40c120aac67b2e44fc674742f183  libcurl.so.4
de2c0825ed6bff2485f7de7ad085b1d4c0ce9d7ccda7bd425c5a3a9bd5e4d30b  libsqlite3.so.0
```

S7 不加载这个扩展：它的平台目录名与两个产物目录都不同 → 装机时两层都被丢弃，
`import('bpnnet')` 抛错 → `bridge()` 返回 null，全部调用方走原生裸模块，行为与改动前一致。

## 设备侧验证（真机）

```bash
devctl --device x3s run -- 'L=$(ls -t /userdata/applog/DictPen_*.log | head -1); grep -aE "@@|\[db\]|\[boot\]" $L | tail'
```

预期启动日志：`[boot] 存储目录 downloads=true cache=true thumbs=true`、
`[db] 状态库就绪 state.db` / `[db] 索引库就绪 local_index.db`。X5 的实测记录见
[`../docs/X5适配.md`](../docs/X5适配.md) §五。

八项能力（bridge / fs / exec / http+响应头 / sqlite / curl+`-k` / weapi / 下载引擎）的
一次性自检在 `src/pages/probe/capability.js`，用 `bash scripts/build_probe.sh` 打独立 appid，
跑起来看 `[cap]` 日志；换新机型时先跑这个。
