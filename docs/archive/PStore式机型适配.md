# PStore 式机型适配：唯一原生桥 `bridge` + 按 ABI 分包

> **状态：已实施，三个变体都有产物。X3S 真机门槛 G1/G3/G4 通过（2026-12-01）；S7 / X5 / A6P 未验，
> G2 未验。** 步骤 2–6（原生改造、JS 反转、分包脚本、自检、文档）已按本文件落地：
> `native/csrc/bridge*.c` 是源码，`native/prebuilt/{glibc-s,glibc-x,uclibc-a}/` 是三个变体的产物，
> `libs/` 由 `scripts/stage_abi.py` 按 `BPNCM_ABI` 生成，三变体出包走 `scripts/build_abi.sh`。
> X3S 实测：装 `glibc-x` 包后 `<pkg>/<appid>/b/libs/` 里三件平铺被 PMS 原样保留（G1）、
> 三件同为 `_1542470911` 后缀（G3）、`/proc/<pid>/maps` 里三件都指向本包 `<slot>/libs/`（G4）。
> `uclibc-a` 的产物在远程 Linux 主机上编出来（厂商工具链是 x86_64 Linux 可执行文件，本机 Windows
> 跑不起来，见 §5.4 与 `native/build-uclibc-remote.sh`），只做到 ELF / 包静态验收。
> 静态验收 = §8.1 的自检 + §8.2 的 `inspect_elf` / `devctl inspect`。
> 与 `feat/caps-diagnostics`（PR #59）互斥：本方案不合并该分支，也不采用 `caps` 能力矩阵——
> 能力只有一条通道，缺就是缺。
>
> 事实来源（标注在引用处）：PStore 二进制 = 工作区 `docs/archive/pstore原生库对比_v1.1.40_2026-11-30.md`
> 与 `docs/archive/pstore机型适配机制_v1.1.40_2026-11-30.md`（下称「原生库对比」「适配机制」）；
> 设备事实 = `docs/device/X5设备事实.md`、`docs/device/X3S设备事实.md`、
> `docs/platform/miniapp_cli-install行为分析.md`。本文对 PStore 四个包的 `.dynamic` 复核过一遍
> （用 `native/tools/inspect_elf.py`），与原生库对比一致。

## 0. 三条结论

1. **覆盖面**：四类目标 = 词典笔生态官方工具链的四个族：
   `A6P`（armv7 uClibc）、`X5`（armv7 glibc）、`P5`（aarch64 glibc）、`S6P`（armv7 glibc）；
   `S7` 落在 armv7 glibc，`X3S` 落在 aarch64 glibc。PStore 的四个 build 与这四族一一对应。
   本方案按 ABI 而不是按 SKU 分包：armv7-glibc 一包（S7 / X5 / S6P，vendor 库本就是同一份二进制；
   bridge 是纯 C、不依赖 libstdc++，PStore 拆 S / X5 的那个差异在 BPN 的产物上不存在，见 §2.6）、
   aarch64-glibc 一包（X3S）、armv7-uClibc 一包（A6P）；同一份 JS + 三个 ABI 包覆盖这些设备，
   JS 不为机型分叉。
2. **bpnnet 不保留**：彻底移除。文件、函数前缀、模块名、注册入口、脚本、文档、测试里都不再出现
   `bpnnet`；原生侧只注册一个 `bridge`，不再注册独立 `sqlite3`。不做别名、不做兼容层。
3. **随包自带 `libcurl` + `libsqlite3`**（PStore 原样）：每个包 `libs/` 平铺三件。bridge **不靠
   `NEEDED` / `RUNPATH` 拉依赖**，而是在 `custom_init_jsapis` 里按 PStore 的方式 `dlopen`：用 `dladdr`
   取自身路径、按同包后缀拼出 `libcurl_<后缀>.so` / `libsqlite3_<后缀>.so`，找不到才落到设备 `/usr/lib`。
   不采用「空 stub 造 NEEDED」这类绕法。vendor 库来源见 §2.2 / §4，定位逻辑见 §5.3。

## 1. 目标

- 一台没见过的词典笔，只要属于上述四族之一，装上对应 ABI 的包就能用；JS 不为机型分叉。
- 所有平台能力（fs / http / exec / sqlite3）只经一个原生模块 `bridge` 暴露，JS 侧只有
  `src/core/platform/bridge.js` 一个入口。S7 也不走宿主内建的 `fs` / `http` / `process` / `sqlite3`。
- 原生库、第三方依赖（libcurl / libsqlite3）随包分发；设备只提供 libc、libquickjs、libstdc++ 等
  宿主基础库，以及 libcurl 的传递依赖（见 §9.1）。
- 装机包按 ABI 分三个（§4）；包内 `libs/` 平铺，不再依赖 `libs/<arch>-<sku>/` 的平台目录选择。
- 保留探针页作为新机型进场工具，但不再有 `caps` 矩阵与「通道来源」诊断。

## 2. 已核实的事实

### 2.1 官方四设备矩阵与工具链

工作区 `refs/miniapp-template/.github/workflows/build.yml` 的 CI 矩阵：

| 设备 | 工具链 | `versionInfo` |
|---|---|---|
| A6P | `armv7-eabihf--uclibc--bleeding-edge-2018.11-1.tar.bz2` | `A6PversionInfo.tar.gz` |
| X5 | `armv7-eabihf--glibc--stable-2018.11-1.tar.bz2` | `X5versionInfo.tar.gz` |
| P5 | `aarch64--glibc--stable-2018.11-1.tar.bz2` | `versionInfo_p5.tar.gz` |
| S6P | 同 X5 | `S6PversionInfo.tar.gz` |

工具链与 `versionInfo` 都来自 `penosext/Cloudpan` 的公开 releases，带 sha256；本计划固定版本与哈希
（见附录 B），不跟最新。

### 2.2 `versionInfo` 的内容

已实际下载并解包核实（X5 / P5 / S6P；A6P 同发布渠道、同结构）：

```
./lib/libcurl.so
./lib/libsqlite3.so
./include/curl/*.h
./include/sqlite3/*.h
```

即：官方给第三方应用用于**链接**的 curl / sqlite3 原件。PStore 四个 build 的 `libs/libcurl.so`
与 `libs/libsqlite3.so` 正是同一来源的产物（原生库对比 §4.1：S 与 X5 两份 `libcurl` / `libsqlite3`
逐字节相同；X5 设备 `/usr/lib/libsqlite3.so.0` 的 sha256 `de2c0825…` 与 PStore 包里那份也相同）。

**但 vendor 库各有自己的宿主要求**（原生库对比 §2.3，本文已复核）：

| vendor 库 | 版本 | 对宿主的硬要求 |
|---|---|---|
| S6P / X5 `libcurl.so` | 7.77.0 | glibc ≥ 2.17；`NEEDED libcares.so.2 librtmp.so.1 libssl.so.1.1 libcrypto.so.1.1 libz.so.1` |
| S6P / X5 `libsqlite3.so` | 3.33.0 | glibc ≥ 2.4；`NEEDED libdl libpthread libc` |
| P5 `libcurl.so` | 7.88.1 | **glibc ≥ 2.34**；`NEEDED` 15 项，含 `libssl.so.3 libnghttp2.so.14 libssh2.so.1 libldap-2.5.so.0 libidn2.so.0 libbrotlidec.so.1 libzstd.so.1 libgssapi_krb5.so.2` |
| P5 `libsqlite3.so` | 3.40.1 | **glibc ≥ 2.34**；`NEEDED libm libc ld-linux-aarch64` |
| A6P `libcurl.so` | 7.79.1 | uClibc；`NEEDED libcares.so.2 libssl.so.1.1 libcrypto.so.1.1 libz.so.1 libc.so.0` |
| A6P `libsqlite3.so` | 3.39.2（`KSQLite` 定制分支） | uClibc；`NEEDED libz.so.1 libc.so.0` |

→ **P5 的 vendor 库在 X3S（glibc 2.29）上装不上**：glibc 符号版本不够，且 `libssl.so.3` /
`libnghttp2` 等 X3S 固件里没有（X3S 设备事实只记录到 `curl 7.58`，没有 openssl 3 的痕迹）。
因此 aarch64 变体的 vendor 库不能照搬 P5 的 versionInfo，见 §2.3 的处理。

### 2.3 PStore 的桥与「随包带库」的真实行为

对 `pstore-*/libs/libjsapi_bridge.so` 的 `.dynamic` 解析（本文复核）：

| build | `NEEDED` | `SONAME` | RPATH / RUNPATH |
|---|---|---|---|
| S / X5 | `libpthread libdl libcurl.so.4 libstdc++ libm libgcc_s libc ld-linux-armhf` | `libjsapi_bridge.so` | `DT_RPATH` = CI 路径 `/home/runner/work/…/deps/s6/lib`（设备上不存在） |
| X | 同上，解释器 `ld-linux-aarch64.so.1` | 同上 | `DT_RPATH` = `…/deps/x7/lib` |
| A | `libcurl.so.4 libstdc++ libgcc_s libc.so.0 ld-uClibc` | 同上 | `DT_RPATH` = `…/deps/a6/lib` |

两条对工程有决定性影响的事实：

- **bridge 不靠 `NEEDED` 拉依赖，而是运行时 `dlopen`**。`.rodata` 里是一段候选列表（本文从 X5 装机后的
  bridge 里直接读出）：
  ```
  LOLIAPP_JSAPI_LIBDIR → LOLIAPP_DEVICE（环境变量）
  "../../lib"  "./../../deps/…"  "../lib"  "../../../d…"（相对路径候选）
  候选名："libcurl.so" → "libcurl.so.4"（先包内原名，再 SONAME）
  "Failed to load libcurl.so"  "curl runtime not loaded"
  ```
  配合导入符号 `dladdr` / `dlopen` / `dlsym`：`dladdr` 取自身路径 → 拼候选目录 → 逐个 `dlopen`，
  全部失败才落到默认搜索路径（设备 `/usr/lib`）。`NEEDED libcurl.so.4` 只是链接期残留，
  运行时并不靠它。sqlite 同理（原生库对比 §3.2；X5 设备事实 §6.3 对计算器 bridge 的旁证）。
- **PStore 的「随包带库」在设备上结构性失效**（X5 真机解包，`tmp/apps2/8001782559140681/a/libs/`）：
  PMS 的 `chrpathSoFiles` 把 `libs/*.so` **四件全部改名并改写 SONAME**——
  `libcurl_883858045.so`（SONAME 同名）、`libsqlite3_883858045.so`、两个 `libjsapi_*_883858045.so`。
  同一包内后缀相同，但 `libcurl.so` / `libcurl.so.4` 在包里都不存在，候选列表全部落空。
  PStore 能跑，是因为 X5 / S7 的 `/usr/lib` 里恰好有同版本的库（§2.2）。
  本方案沿用 `dlopen` 路线，但**用自身文件名的后缀定位同包库**（§5.3），让随包库真正生效；
  `RUNPATH` / SONAME 文件名那条路在本平台上不成立，不采用。

### 2.4 当前仓库的起点

> 本节是**改造前**（`main` @ `952c93c`）的基线，保留作对照；现在的事实是：裸模块 import 已清零、
> `bpnnet` 已不存在、`libs/` 是构建期生成的平铺目录。

- 取能力的裸模块 import 共 5 处：
  - `src/core/platform/fsutil.js` → `import('fs')`
  - `src/core/platform/exec.js` → `import('process')`
  - `src/core/platform/db.js` → `import('sqlite3')`
  - `src/core/infra/net/request.js` → `import('http')`
  - `src/core/infra/log.js` → `import('http')`（刻意绕开 request 层防递归）
  - 另有 `src/pages/probe/probe.vue` 的 `import('fs')`
- `src/core/platform/bridge.js` 现在是「裸模块失败才回退」的 bpnnet 门面，模块名 `bpnnet`，
  另注册 `sqlite3`。
- `libs/` 现有两个平台子目录：`libs/arm-coco/`（X5）、`libs/arm64-cherry3566/`（X3S）。
  装机时 PMS 的 `processArchLibs` 只挑本机那一层、改名成 `libs/`、给 `.so` 补数字后缀并跑
  `patchelf`（X5 真机实测，见 `docs/X5适配.md` §2.1；安装链逆向见 `docs/miniapp_cli install 行为` §2.2）。
- 构建链能产出不含 libs 的包：`build/nolibs/8000200708310039-noNative-20261124-191124.amr`
  （92 个条目、`cert` 90 条、无 `libs/`）。
- S7 有平铺 `libs/` 加载先例：早期 `libs/libjsapi_mediaplayer_1242006283.so` 装机后被 PMS
  改名到 `<pkg>/<appid>/a/libs/` 并成功加载（见 `docs/miniapp-template-参考摘要` §2.4）。
- PStore 四个包的 `libs/` 都是**平铺**的，`manifest.json` 的 `cert` 逐文件列出 `libs/*.so`，
  四个包的 manifest 完全相同（32 个 `props.addDesktop.<平台>_platform` 键全为 `true`），
  差异只在 `libs/` 内容（适配机制 §5）。
- `scripts/build.sh` 是 `devctl build` 的薄壳；`devctl install` 接受 `.amr` 文件路径作为 subject；
  `tools/dictpen-dev/config.toml` 的 `[projects.BetterPenNcm.build].pre_steps` 已有一条
  `["python","scripts/gen-buildinfo.py"]`。

### 2.5 PStore 的能力探测：三层，只有一层是「体检」

适配机制 §3–§6 记载的 PStore 做法，按「用不用结果做决策」分：

| 层 | 做法 | 决策 |
|---|---|---|
| 调用点（§3） | `getShell()` 等四个取值函数各自多形态兜底，缺返 `null`；调用处 `typeof sh.exec !== 'function'` → 返 `''`，UI 显示「Shell 桥未就绪，稍后重试」 | 每个功能点自己决定 |
| 启动体检（§4） | `store.js` 启动时数 `{fetch, shell, datas, global}` 四个布尔，派生 `bridge = shell \|\| fetch \|\| datas`，`summarizeNativeCapabilities` 压成一行；缺 `bridge` 整体升 warn 并 `reportError` | **只观测**，不阻断 |
| SKU 门控（§5） | 读 `/userdata/cfg/sys_config.conf` 的 `sku`，对 `manifest.props.addDesktop.<平台>_platform` 与 `<平台>_support_sku` 白名单 | 只管桌面图标投放 |

**没有能力矩阵**：不枚举裸模块、不探 `$falcon.jsapi` 表、不探 curl / CA / viewport。
本方案对齐的是前两层（§6.1 / §6.3）；第三层是 PStore 的商店投放逻辑，与本仓库无关，不采用。

### 2.6 为什么复用的是机制、不是二进制

PStore 的 `libjsapi_bridge.so` 技术上能跑在 falcon 宿主里（导出 `custom_init_jsapis`，X5 真机已见
它注册 `bridge` 模块），但**不能拿来随 BPN 分发**，四条各自都足以否决：

| 问题 | 事实 | 出处 |
|---|---|---|
| 许可 | PStore 是闭源商业软件，`.so` 无任何开源许可；逆向分析是互操作研究，把二进制打进公开仓库分发是复制受版权代码 | 原生库对比 定位声明 |
| 行为 | bridge 内有反调试（`/proc/self/status` `TracerPid:`、`LD_PRELOAD`、扫 `ltrace`/`strace`）与证书固定（`sha256//`、`pstore-ca`），并 `reportDeviceStats` 回传设备指纹与屏幕参数到 `pstore.posc.net` | 原生库对比 §4.6；适配机制 §7.4 |
| 接口 | 四个 build 的 jsapi 方法**完整清单与签名未能判定**（只读到字符串与类名 `ShellBridge` / `FilesBridge` / `DatasBridge`）；`Fetch` 为下载 `.amr` / `.apk` 设计（多线程分片 + `cat` 合并 + sha256），与 BPN 的请求形态不同 | 原生库对比 §3.2 / §7 |
| 伴生 | bridge 与 `libjsapi_pstore_license.so` 成对（`checkLicense` / `challenge` / `verify`，S 包 bridge 独有 `loli:v1:` 前缀）；单独拿 bridge 是否触发 license 校验未知 | 原生库对比 §4.6 |

另一条「复用」路线是 `refs/miniapp-template/jsapi/`（GPL-3.0，含 `iot-miniapp-sdk` C++ 框架与现成
`Database/` / `Shell/` / `Fetch.*`），本方案也不用，原因：

- **许可**：链接进去 BPN 整体要按 GPL-3.0 发布；
- **依赖面**：产物 `NEEDED libstdc++ libm libgcc_s`，要匹配目标机的 `GLIBCXX_` / `CXXABI_ARM_` 版本
  ——PStore 的 S 包（GCC 7.3）与 X5 包（GCC 9.5）分开编、X5 的 bridge 多出 24 个 `std::string` 显式实例
  与 `CXXABI_ARM_1.3.3`（原生库对比 §4.3），根源就在这里；
- **工具链**：CMake 硬性要求 Buildroot `arm-none-linux-gnueabihf` GCC（`CMakeLists.txt` 第 11–12 行），
  aarch64 变体要另配。

BPN 的 bridge 是纯 C（`NEEDED` 只有 `libc / libpthread / libdl`，`native/prebuilt/*/libjsapi_bridge.so`
35–39 KB），对 libstdc++ 零依赖——这是 §0.1「armv7-glibc 只出一包」成立的前提：PStore 拆 S / X5
的那个差异在 BPN 的产物上不存在。**该前提仍待 X5 真机验**（装 `glibc-s` 包看 `[bridge]` 一行）。

## 3. 总体架构

```
每个 .amr（同一 appid / version / manifest，四选一；libs/ 平铺）
├── libjsapi_bridge.so          ← 只注册 bridge（Shell / Fetch / Datas / Dbase）
├── libcurl.so                  ← 该 ABI 的 vendor 原件（装机后 PMS 会改名，见 §2.3）
└── libsqlite3.so               ← 同上
      bridge 的 NEEDED 只有 libc / libpthread / libdl；curl 与 sqlite 都在运行时 dlopen：
      dladdr 取自身路径 → 同目录 + 自身文件名的 PMS 后缀 → 候选名逐个试 → 失败才落设备库

JS：
src/core/platform/bridge.js  ← 唯一入口（加载 / 多形态取值 / 归一化 / 降级）
  ├── core/platform/exec.js       → Shell
  ├── core/infra/net/request.js   → Fetch
  ├── core/platform/fsutil.js     → Datas
  ├── core/platform/db.js         → Dbase
  └── core/infra/log.js           → Fetch（直连，防递归）
```

`soundPlayer`（音频）与 `global`（输入法 / 网络状态）不在 bridge 内：PStore 的 bridge 也不覆盖
这两块（适配机制 §6：`global` 由 JS 侧 `_getGlobalMod()` 单独探测）；它们由平台模块提供，属宿主能力。

## 4. 四类包

| variant | 目标设备 | bridge 目标 | vendor 来源 | 包内 libs |
|---|---|---|---|---|
| `glibc-s` | S7(y08)、X5(coco)、S6P 类 | `arm-linux-gnueabihf.2.17`（zig） | S6P versionInfo | `libjsapi_bridge.so` + `libcurl.so` + `libsqlite3.so` |
| `glibc-x` | X3S(cherry3566)、P5 类 | `aarch64-linux-gnu.2.28`（zig） | 见下 | 同上 |
| `uclibc-a` | A6P 类 | Buildroot 2018.11 uClibc | A6P versionInfo | 同上 |

说明：

- **armv7-glibc 只出一个变体 `glibc-s`**：S7（2.33）、X5（2.23）、S6P 三家的 vendor 库本来就是
  同一份二进制（§2.2），bridge 用 2.17 目标编一次即可；PStore 把 S / X5 拆成两个包，差异只有
  两个 jsapi 模块的编译器（GCC 7.3 vs 9.5），能力等价（原生库对比 §6.3）。本方案不复制这个差异。
- **aarch64 变体的 vendor 库分两层**：bridge 用 2.28 目标编；`libcurl.so.4` / `libsqlite3.so.0`
  取 **X3S 设备 `/usr/lib` 的原件**（`libcurl.so.4` 7.58 系、`libsqlite3.so.0` 3.21.0，
  见 `docs/X3S适配.md` §二），不用 P5 versionInfo——P5 库要 GLIBC_2.34 + OpenSSL 3，X3S 装不上
  （§2.2）。P5 真机若日后可得，再按 §9.8 加一份 P5 vendor；在那之前 `glibc-x` 的覆盖声明只到 X3S。
- uClibc 没有 zig 目标，必须用厂商工具链；`uclibc-a` 在真机不可得时只做 ELF / 包静态验收。

## 5. 原生侧改造

### 5.1 彻底重命名（不留 bpnnet）

| 现在 | 改后 |
|---|---|
| `native/csrc/bpnnet.c` | `native/csrc/bridge.c` |
| `native/csrc/bpnnet_common.c` | `native/csrc/bridge_common.c` |
| `native/csrc/bpnnet_fs.c` | `native/csrc/bridge_fs.c` |
| `native/csrc/bpnnet_exec.c` | `native/csrc/bridge_exec.c` |
| `native/csrc/bpnnet_http.c` | `native/csrc/bridge_http.c` |
| `native/csrc/bpnnet_job.c` | `native/csrc/bridge_job.c` |
| `native/csrc/bpnnet_internal.h` | `native/csrc/bridge_internal.h` |
| `native/csrc/sqlite3mod.c` | `native/csrc/bridge_db.c` |
| `native/build-aarch64.sh` / `build-armhf.sh` | `native/build.sh <variant>` |
| `native/stubs-aarch64/` / `stubs-armhf/` | 删除；链接桩改由 `native/vendor/<variant>/` 提供 |
| `libs/arm-coco/`、`libs/arm64-cherry3566/` | 删除；`libs/` 改为构建期生成的平铺目录 |

- 内部符号前缀 `bpn_*` / `js_*` 统一改 `bridge_*`；`native/exports.map` 的导出白名单同步。
- `native/tools/inspect_elf.py` 的「内部符号泄漏」名单更新为 `bridge_*` 前缀，并新增 §8.2 的判据。
- 全仓 `grep -R bpnnet` 只允许出现在历史文档的说明里；代码、脚本、构建配置零命中。

### 5.2 模块契约（只此一个）

`custom_init_jsapis()` 只调用一次 `registerCModuleLoader("bridge", …)`；模块导出：

| 命名空间 | 方法 | 说明 |
|---|---|---|
| `Shell` | `exec(cmd, timeoutMs, maxBuffer)` | 返回 job id；命令经 `/bin/sh -c` |
| | `cancelAll()` | 同上，取消全部在跑 job |
| `Fetch` | `request(url, method, headersText, body, timeoutMs)` | 返回 job id |
| | `download(url, outPath, headersText, timeoutMs)` | 返回 job id |
| `Datas` | `exists` / `stat` / `readdir` / `readText` / `writeText` / `mkdir` / `rm` / `rename` | 同步，失败给安全默认 |
| `Dbase` | `Database` / `Statement` | 与旧 `sqlite3` 模块同形状：`open/exec/prepare/close`、`bind/run/all/columnNameList/finalize` |
| 根 | `takeResult(id)` / `cancelAll()` | job 结果取回 / 批量取消 |

- 异步模型不变：长操作（网络 / 命令）在后台线程跑，JS 轮询 `takeResult`；QuickJS 上下文非线程安全，
  不能从后台线程 resolve Promise。
- **不再注册独立 `sqlite3` 模块**；`db.js` 改从 `Dbase` 取 `Database`。
- `version` 可保留为 `bridge.version()`，仅用于人工排查，不参与机型判断。

### 5.3 链接与包内布局

- bridge **链接期不 `NEEDED` curl / sqlite**：`NEEDED` 只有 `libc` / `libpthread` / `libdl`
  （与 PStore 的 A 包同形）。链接时用 `native/vendor/<variant>/lib/` 的原件**只满足符号解析**
  （`-L … -lcurl -lsqlite3` 配 `-Wl,--allow-shlib-undefined` 或等价手段，不产生 `DT_NEEDED`）；
  编译期头文件用 `native/vendor/<variant>/include/`。
  > **实施记录（与上面这行不同）**：实际做法是**什么都不链接**——不传 `-lcurl` / `-lsqlite3`、也不传桩
  > `.so`。原因：zig 0.13 的链接参数白名单直接拒 `--unresolved-symbols=ignore-all`，而 `-shared` 本身
  > 就允许未定义符号；两个库全经 `dlsym` 函数表调用，vendor 的 `include/` 也不进 `-I`（编译期声明会
  > 生成 PLT 引用，与「全部运行期填表」相悖），头文件只入库作版本对照。判据由
  > `native/tools/inspect_elf.py` 的 NEEDED 白/黑名单钉死。
- **运行时定位同包库**（`bridge_loader.c`，新增；PStore 候选列表的超集）：
  1. `dladdr(&custom_init_jsapis)` 取 bridge 自身绝对路径 → 所在目录 = 包内 `libs/`。
  2. 从自身文件名 `libjsapi_bridge_<后缀>.so` 提取 `<后缀>`；PMS 对同一包内所有 `.so` 加同一后缀
     （X5 实证：四件均为 `_883858045`，§2.3）。
  3. 候选目录按序：自身目录 → `LOLIAPP_JSAPI_LIBDIR` → `LOLIAPP_DEVICE`（兼容 PStore 的两个环境变量）
     → 默认搜索路径。
  4. 每个目录下的候选名按序：`libcurl_<后缀>.so` → `libcurl.so` → `libcurl.so.4`；
     sqlite 同构：`libsqlite3_<后缀>.so` → `libsqlite3.so` → `libsqlite3.so.0`。
  5. 第一个 `dlopen` 成功的即用；`dlsym` 取 `curl_*` / `sqlite3_*` 函数表。全部失败 → curl 记
     `curl runtime not loaded`、`Fetch` 整体返回空；sqlite 记 `sqlite runtime not loaded`、`Dbase`
     返回空；`Shell` / `Datas` 不受影响。
- 候选 1（同后缀）是本方案对 PStore 的唯一增强，依据是 X5 真机解包的改名规则；S7 / X3S 的 PMS
  行为由门槛 G1 / G3 验证，若某机型不改名或后缀规则不同，候选 2 / 3（包内原名、SONAME）兜底，
  再不行落到设备库——三级都不至于崩。
- 包内文件名保持 vendor 原名（`libcurl.so` / `libsqlite3.so`，PStore 原样），不按 SONAME 命名——
  装机后名字本来就会被 PMS 改写，预先按 SONAME 命名没有意义。
- `libquickjs.so` 仍由宿主提供（通过 `libfalcon.so` 导出符号解析，不进 `NEEDED`——与现状同）；
  它是 falcon 运行时自身的库，不属于「设备差异大的第三方库」。
- `libcurl` 的传递依赖（`libssl` / `libz` / `libcares` / `librtmp`）仍由设备提供——PStore 的库同样如此；
  本方案只保证 `libcurl` / `libsqlite3` 本体不依赖设备。**这条是本方案最大的外部假设**，验收门槛见 §8.0 G2、风险见 §9.1。
- 每包 `libs/` 恰好三件，不出现平台子目录。

### 5.4 构建脚本

`native/profiles.json`（新增）：

```json
{
  "glibc-s":  { "devices": ["s7", "x5", "s6p"], "target": "arm-linux-gnueabihf.2.17",  "vendor": "s6p" },
  "glibc-x":  { "devices": ["x3s"],             "target": "aarch64-linux-gnu.2.28",    "vendor": "x3s" },
  "uclibc-a": { "devices": ["a6p"],             "toolchain": "armv7-eabihf--uclibc--bleeding-edge-2018.11-1", "vendor": "a6p" }
}
```

`native/build.sh <variant>`：

1. 解析 variant（zig 路径由 `native/find-zig.sh` 提供；uclibc 用 `native/toolchains/.../bin/arm-*-gcc`）。
2. 编译 `bridge*.c` + `bridge_db.c` + `bridge_loader.c`。头文件 `-I native/vendor/<vendor>/include`；
   链接 `-L native/vendor/<vendor>/lib -lcurl -lsqlite3` **只做符号解析**，不得产生 `DT_NEEDED`
   （zig/lld：`-Wl,--allow-shlib-undefined` + `-Wl,--as-needed` 仍会留 NEEDED 时，改用
   `-Wl,--unresolved-symbols=ignore-all`——与 `refs/miniapp-template/jsapi/CMakeLists.txt` 同一手段，
   curl / sqlite 符号在运行时由 `dlsym` 填表，不经过 PLT）。
   armv7 变体保留现有两项（`-D_FILE_OFFSET_BITS=64`、`--version-script=native/exports.map`，见 `docs/X5适配.md` §2.2）。
3. 产物落 `native/prebuilt/<variant>/libjsapi_bridge.so`。
4. 调 `native/tools/inspect_elf.py`，失败即非零退出。

`native/fetch-vendor.sh`：

1. 按附录 B 的 URL + sha256 下载 S6P / A6P 两份 `versionInfo`。
2. 解到 `native/vendor/<s6p|a6p>/`（`lib/` + `include/`）。
3. 校验每份 `lib/libcurl.so`、`lib/libsqlite3.so` 的 SONAME 与 ELF class / machine。
4. 生成 `native/vendor/SHA256SUMS`。

> 实施记录：`x3s` 族的头文件不在附录 B 的清单里（versionInfo 里没有 X3S 这一份），脚本额外从上游
> 取 curl 7.58.0 与 sqlite 3.21.0 的头文件；它们不参与编译（见 §5.3 的实施记录），只作真机库版本对照。

`native/vendor/x3s/`：从 X3S 真机 `/usr/lib` 拉取 `libcurl.so.4` 与 `libsqlite3.so.0` 原件入库
（`devctl --device x3s run -- 'cat /usr/lib/libcurl.so.4' > …` 或 `devctl get`），sha256 记进 `SHA256SUMS`；
X5 的两份原件（sha256 见 `native/README.md`）已与 S6P versionInfo 等价，不另存。

`native/fetch-toolchain.sh`：

1. 下载 Uclibc 工具链（附录 B），解到 `native/toolchains/`（gitignore）。
2. 校验 sha256，打印 gcc 前缀。

> 实施记录：压缩包下载与 sha256 校验都通过了，但包里 `toolchain-wrapper` / `arm-linux-gcc.br_real`
> 是 **x86_64 Linux 可执行文件**，Windows / macOS 上解包也跑不起来（且 Windows 建不出包内符号链接）。
> 所以这条路径改成两条：有 Linux（含 WSL2）时本地 `bash native/fetch-toolchain.sh && bash native/build.sh uclibc-a`；
> 没有时用 `bash native/build-uclibc-remote.sh <ssh主机>` —— 传源码过去、远端下同一份工具链、
> 厂商 gcc 编、只把 `native/prebuilt/uclibc-a/libjsapi_bridge.so` 拉回来。产物已用后者编出并通过
> `inspect_elf`（`NEEDED` 只有 `libc.so.0`，导出只有 `custom_init_jsapis`，`JS_*` 29 个未定义）。

## 6. JS 侧改造

### 6.1 `src/core/platform/bridge.js`（重写为唯一门面）

```js
// 伪代码，表达契约
function getBridge() {
  if (globalThis.__bridge_mod) return globalThis.__bridge_mod   // 测试注入
  // import('bridge') 一次；兼容 default 包一层
}
function getShell() { return pick('Shell') }   // 同理 Fetch / Datas / Dbase
function shellOutput(v) { /* string | {output} | JSON.stringify */ }
async function shell(cmd, opts) { /* job id + 轮询 takeResult */ }
async function fetchRequest(opts) { /* 同上 */ }
async function fetchDownload(opts) { /* 同上 */ }
function summary() { /* 四个布尔 + 派生 bridge 位 + 一行日志，见 §6.3 */ }
```

- 多形态取值：`b.Shell || b.default || (b.default && b.default.Shell)`；四个命名空间各自兜底
  （适配机制 §3 的 `getShell/getFetch/getDatas/getDbase`）。
- 返回值归一化：`string` / `{ output }` / 其他对象 → 字符串或结构化结果；`null` / 异常 → 安全默认。
- 调用点先判后用，不抛引擎原文。
- **没有裸模块回退**：`import('bridge')` 失败就是 `summary().bridge === false`（§6.3），不再试 `import('fs')` 等。

### 6.3 启动体检（PStore §4 原样：观测，不门控）

PStore 在 `store.js` 启动时数一遍 `{fetch, shell, datas, global}`，派生一个 `bridge` 位，压成一行日志，
缺 `bridge` 整体时升 warn。本方案照此办理，**不做能力矩阵**：不探裸模块、不探 `$falcon.jsapi` 表、
不探 curl / CA / viewport——那些是各入口自己的事（`exec.has`、`curl.js`、`viewport.js`），不在这里重复。

```js
// bridge.js 内，boot 调一次、进程内缓存
export function summary() {
  const s = { shell: !!getShell(), fetch: !!getFetch(), datas: !!getDatas(), dbase: !!getDbase() }
  s.bridge = s.shell || s.fetch || s.datas            // 派生：桥「可用」与否看整体
  const missing = ['shell', 'fetch', 'datas', 'dbase'].filter(function (k) { return !s[k] })
  const present  = ['shell', 'fetch', 'datas', 'dbase'].filter(function (k) { return s[k] })
  s.level = !s.bridge ? 'warn' : (missing.length ? 'info' : 'ok')
  s.line = s.bridge
    ? 'shell=' + (+s.shell) + ' fetch=' + (+s.fetch) + ' datas=' + (+s.datas) + ' dbase=' + (+s.dbase)
    : '[bridge] 原生模块未加载（可用: ' + (present.join(', ') || '无') + '）'
  return s
}
```

- `boot.js` 启动时 `log('bridge', s.line)`；`level === 'warn'` 时首页状态位显示「原生桥未加载（装错 ABI 包？）」。
- **首页的「无网络通道」与「离线」分开**（PStore 用 `sum.level` 区分；PR #59 的 `httpMissing()` 解决的是同一件事，
  这里由 `summary().fetch` 承担）：`index.vue` 的 `noNet` 读 `!s.fetch`，不读 `isOffline()`。
  否则缺通道的机型会被显示成「无网络」，把能力缺口说成网络问题。
- 四项各自独立：`dbase` 缺（设备无 sqlite 库）只影响本地库，`shell` 缺只影响 curl / du，
  `fetch` 缺才是整应用不可用——日志里一眼能看出是哪一类。

### 6.2 调用点替换

| 文件 | 现在 | 改后 |
|---|---|---|
| `core/platform/exec.js` | `import('process')` / `bridgeProc` | `bridge.shell`；`has(cap)` 经 `bridge.shell` 探测 |
| `core/infra/net/request.js` | `import('http')` / `bridgeHttp` | `bridge.fetch`；Cookie / `set-cookie` / `reportNet` 原样 |
| `core/platform/fsutil.js` | `import('fs')` / `bridgeFs` | `bridge.datas` |
| `core/platform/db.js` | `import('sqlite3')` | `getDbase().Database` |
| `core/infra/log.js` | `import('http')`（防递归） | 直接 `bridge.fetch.request`；bridge 缺失时 `console.warn` 一次 |
| `core/infra/boot.js` | （无） | 启动时 `log('bridge', summary().line)`；与现有 `[boot] 存储目录 …` 同一处 |
| `pages/index/index.vue` | 无能力状态位 | `data.noNet = !summary().fetch`（与「离线」分开，见 §6.3）；`level === 'warn'` 时卡片副行显示「原生桥未加载」 |
| `pages/probe/probe.vue` | `import('fs')` | `bridge.datas` |
| `pages/probe/capability.js` | 8 项裸模块/扩展自检 | 复用 `summary()`：屏幕、日志、首页三处同一格式；另加 §8.3 的 `maps` 检查（原生侧 `[bridge] curl=<路径>` 日志） |

- 删除 `bridge.js` 里 bpnnet / `sqlite3` 的注册与回退链；删除 `exec.js` / `request.js` / `fsutil.js` /
  `db.js` 里的「先试裸模块」分支。
- `soundPlayer` / `global` 的 import 保留（见 §3）。
- 页面错误文案：bridge 缺失时统一「原生桥未加载（装错 ABI 包？）」，不再出现
  `cannot read request of null`。

## 7. 构建与分包

### 7.1 目录与脚本

- `libs/` 变为构建期生成目录（gitignore），由 `scripts/stage_abi.py` 铺三件库。
- `native/prebuilt/<variant>/` 存 bridge 产物（入库）。
- `native/vendor/<family>/` 存 vendor 原件（入库；S6P / A6P 约 0.7–2.2 MB/族，按 tarball 计；X3S 两件合计约 0.6 MB）。
- `scripts/stage_abi.py`：
  - 读 `BPNCM_ABI`（缺省 `glibc-s`）；清空 `libs/`；复制
    `native/prebuilt/<variant>/libjsapi_bridge.so`；
  - 复制 `native/vendor/<family>/lib/libcurl.so` → `libs/libcurl.so`（保持 vendor 原名）；
  - 复制 `native/vendor/<family>/lib/libsqlite3.so` → `libs/libsqlite3.so`。
- `scripts/build_abi.sh`：
  - 对三个 variant 依次：设 `BPNCM_ABI` → `devctl build` → 把最新 `.amr` 移到
    `build/abi/<variant>/<appid>.<version>.amr`；
  - 支持 `--one <variant>`；结束后清空 `libs/`。
- 日常构建：`tools/dictpen-dev/config.toml` 的 `[projects.BetterPenNcm.build].pre_steps` 在
  `gen-buildinfo.py` 之后追加 `["python","scripts/stage_abi.py"]`，缺省 `glibc-s`（项目目标设备 S7）。
- 装机：`bash scripts/install.sh build/abi/<variant>/<appid>.<ver>.amr`；`devctl install` 已支持
  文件路径 subject。

### 7.2 装机对照

| 设备 | 包 |
|---|---|
| S7（y08） | `build/abi/glibc-s/…` |
| X5（coco） | `build/abi/glibc-s/…` |
| X3S（cherry3566） | `build/abi/glibc-x/…` |
| S6P | `build/abi/glibc-s/…` |
| A6P | `build/abi/uclibc-a/…` |
| P5 | 待 P5 真机可得后按 §9.8 加包；此前不在覆盖声明内 |

## 8. 验证与验收

### 8.0 阻断门槛（X3S 过 G1/G3/G4，其余待验）

> 2026-12-01 首次实施时三台设备都不在线，四条门槛一条没跑；同日 22:09 在 X3S 上补验了 G1、G3、G4
> （结果见文首状态行）。**仍待验**：S7 上的 G1/G2、X3S 之外机型的 G3，以及 A6P 全部静态项。
> 任一条不过就按下表的「不过时的处理」改。

| # | 问题 | 判据 | 不过时的处理 |
|---|---|---|---|
| G1 | X3S / S7 装 `libs/` **平铺**的包，PMS `processArchLibs` 是否原样保留并加载（X5 已有 PStore 先例） | `devctl --device x3s run -- 'find …/pkg/<appid> -name "*.so"'` 能看到 `<slot>/libs/libjsapi_bridge*.so`；探针 `[cap] bridge=true` | 退回「每个 variant 只放自己那一层 `libs/<平台>/`」，`stage_abi.py` 改铺平台目录；分包结构不变 |
| G2 | S7 的 `/usr/lib` 是否齐 `libcurl.so.4` 的传递依赖 | `devctl run -- 'for l in libssl.so.1.1 libcrypto.so.1.1 libcares.so.2 librtmp.so.1 libz.so.1; do ls /usr/lib/$l 2>&1; done'` 全部存在 | 缺哪个就把哪个（及其依赖）也打进 `libs/`，`stage_abi.py` 多铺一件；`libcares` 是最可能缺的一个（§9.1） |
| G3 | PMS 对同包 `.so` 的改名规则：**S7 / X5 已有真机证据**——安装时分配随机 9 位后缀、同 appid 所有库共用、并同步改写库内嵌名（工作区 `docs/archive/Loli逆向报告_2026-10-18/05_device.md` F9；X5 解包 `tmp/apps2/8001782559140681/a/libs/` 四件均 `_883858045`） | X3S 装机后 `ls <slot>/libs/`：三件是否同后缀 | 后缀不一致 → `bridge_loader.c` 改为扫目录匹配 `libcurl*.so` / `libsqlite3*.so`（排除 `libjsapi_*`），不依赖后缀 |
| G4 | `dlopen` 定位能否真正命中包内库（§5.3 候选 1） | 启动日志 `[bridge] curl=<绝对路径>` 指向 `<slot>/libs/`；`grep -E "libcurl\|libsqlite3" /proc/$(pidof miniapp)/maps` 同样指向 `<slot>/libs/`，不是 `/usr/lib` | 若落到设备库且设备库版本可用（X5 / S7 满足），接受并记录；X3S 若落到设备 3.21 也可用，但 P5 不可——P5 不在首轮覆盖内（§9.8） |

### 8.1 静态 / 离线

```bash
# 1) 裸模块与 bpnnet 清零（注释里的历史说明除外）
grep -RIn "import('fs'\|import('http'\|import('process'\|import('sqlite3'\|bpnnet" src/ native/ scripts/
# 2) 项目自检
python scripts/theme_verify.py
# 3) 新增 bridge 自检
node scripts/bridge_selftest.mjs
# 4) 既有三个自检（改为注入 __bridge_mod）
node scripts/download_selftest.mjs
node scripts/storage_selftest.mjs
node scripts/media_selftest.mjs
# 5) 导入使用检查
node scripts/check_unused_imports.mjs <改动文件...>
```

`bridge_selftest.mjs` 至少覆盖四种形状，每种都断言 `summary()` 的 `bridge` / `level` / `line`：

- 正常 `{ Shell, Fetch, Datas, Dbase }` → `bridge=1 level=ok`；
- `default` 包一层 `{ default: { Shell, … } }` → 同上（多形态取值生效）；
- 缺 `Fetch`（其余可用）→ `bridge=1 level=info`，`line` 里 `fetch=0`；
- 完全缺失 → `bridge=0 level=warn`，`line` 为「原生模块未加载」，调用返回 null / 空且不抛。

### 8.2 原生 / 包

```bash
bash native/fetch-vendor.sh
bash native/fetch-toolchain.sh
bash native/build.sh glibc-s
bash native/build.sh glibc-x
bash native/build.sh uclibc-a
python native/tools/inspect_elf.py native/prebuilt/<variant>/libjsapi_bridge.so

bash scripts/build_abi.sh
devctl inspect build/abi/<variant>/<appid>.<ver>.amr
```

`inspect_elf.py` 需扩展/确认的判据：

- ELF class / machine 与 variant 一致；
- `custom_init_jsapis` 导出；
- `NEEDED` **不含** `libcurl.so.4` / `libsqlite3.so.0`，也不含其它第三方（只有 libc / libpthread / libdl / libm / libgcc_s）；
- 无内部符号泄漏（`bridge_*` 名单）；
- uClibc 版无 `.gnu.version_r` 时不误判。

包验收：

- `devctl inspect` 的 cert 全通过；
- `libs/` 恰三件：`libjsapi_bridge.so`、`libcurl.so`、`libsqlite3.so`；
- 无 `libs/<arch>-<sku>/` 目录；
- 错的包（X3S 装 `glibc-s`）能启动、首页提示「原生桥未加载（ABI 不匹配？）」、不崩溃。
  真机旁证：Loli 计算器在 S7 上装过 64 位 bridge，宿主 `dlopen` 报 `wrong ELF class: ELFCLASS64`
  后 app 继续运行、只是原生模块没加载（`docs/archive/Loli逆向报告_2026-10-18/05_device.md` F10）——
  宿主对错 ABI 是「跳过」不是「崩」，本方案依赖这一行为。

### 8.3 真机（S7 / X5 / X3S）

每台装对应包，逐项：

1. 启动日志 `[bridge] 就绪 curl=<路径> sqlite=<路径>`；探针页四项（Shell / Fetch / Datas / Dbase）全绿。
2. **证明不落设备库**（对应 G4）：
   ```bash
   devctl run 'grep -E "libcurl|libsqlite3" /proc/$(pidof miniapp)/maps'
   ```
   输出必须指向 `<pkg>/<appid>/<slot>/libs/`，不是 `/usr/lib`。
3. 冒烟：两库就绪、`music.163.com` 200、下载一首免费曲、播放出声、本地库有数据、
   登录 cookie 保留。
4. S7 额外确认：走 bridge 后 `fs` / `http` / `exec` / `sqlite3` 四项与走宿主内建模块时的行为一致
   （`fs.exists` / `readdir` 形态、`http.request` 的 `set-cookie` 保真、`process.exec` 超时语义、
   `sqlite3` 的 `columnNameList` 对齐）。
5. A6P：无设备，只做 ELF / 包静态验收，文档标「未真机验证」。

## 9. 风险、边界与假设

1. **libcurl 的传递依赖仍来自设备**（libssl / libz / libcares / librtmp）；PStore 同样如此。
   已知：S7 系统 curl 是 7.77 且带 librtmp（工作区 `docs/S7系统旁路与替代路线` §网络），X5 有
   `libcurl.so.4.7.0`（OpenSSL 1.1.1k）；**`libcares.so.2` 在 S7 / X5 上均无记录**。
   门槛 G2 兜底：缺则把缺的库一并打进包。若某族设备连 `libssl` 都没有，需要再打一层自包含（本次不做）。
2. **PMS 改名规则在 X5 / X3S 有真机证据**（X5：四件同后缀、SONAME 一并改写，§2.3；X3S：三件同后缀
   `_1542470911`，文首状态行），S7 只有 Loli F9 的间接证据。`bridge_loader.c`
   的候选顺序（同后缀 → 包内原名 → SONAME → 默认路径）保证任何一种改名行为都不会让 bridge 崩，
   最多落到设备库；门槛 G3 在 S7 上验证后缀规则。
3. **平铺 `libs/` 在 S7 未实测**（X5 有 PStore 先例、X3S 已过 G1、S7 有 `mediaplayer` 先例）。
   门槛 G1 先做；失败则退回平台子目录，分包结构不变。
4. **uClibc 无真机**：A6P 的 vendor 库、工具链、桥都只能静态验收；uClibc 无 glibc 式符号版本
   保证，换工具链有 ABI 风险。A6P 的 `libsqlite3` 是 `KSQLite` 定制分支，文件格式可能与标准
   sqlite 不同（原生库对比 §5.1），`state.db` / `local_index.db` 跨机型迁移不在承诺内。
5. **X3S 走 vendor 3.21.0 sqlite**：`db.js` 的 `upsertSql` 已按 3.21 兼容（`INSERT OR IGNORE` +
   `UPDATE`，`theme_verify` 第一道钉住），换库不需要改 SQL；但这也意味着 X3S 上**不能用 3.24+ 语法**。
6. **音频 / 输入法不在 bridge 内**：`soundPlayer` / `global` 由平台提供；缺失时对应功能不可用，
   不影响 fs / http / exec / sqlite3。
7. **不合并 PR #59**：`feat/caps-diagnostics` 分支与工作树保持原状，不删不改。它的 `caps.js` 是 9 项能力矩阵
   （含 `$falcon.jsapi` 表探测），PStore 没有这一层（§2.5），本方案不要。但它解决的一个**语义**要保留：
   首页把「本机无网络通道」与「离线」分开显示——PStore 用 `sum.level` 做同一件事，本方案由
   `summary().fetch` 承担（§6.3）。本方案的诊断只有 `[bridge]` 一行与首页状态位。
8. **P5 不在首轮覆盖内**：P5 vendor 库要 GLIBC_2.34 + OpenSSL 3，X3S 装不上；P5 真机可得后再加
   `native/vendor/p5/` 与 `profiles.json` 一行，bridge 不需要改（同 aarch64 / 2.28 目标）。
9. **不承诺生态外设备**：非 falcon 宿主、未覆盖的新 ABI 不在范围内；新增 ABI 只需在
   `native/profiles.json` 加一行 + 一份 vendor 库。
10. **不引入 GPL 代码、不复用第三方二进制**：bridge 保持纯 C、只依赖 libc（§2.6）。PStore 的
    `.so` 闭源且带反调试 / 回传，`refs/miniapp-template` 的 C++ SDK 是 GPL-3.0——两者都只作
    机制参考，不进产物。vendor 库（curl / sqlite3 原件）许可为 MIT / Public Domain，可随包分发。
11. **armv7-glibc 合包的前提未真机验**：§0.1 的「S / X5 一包」依据是 bridge 不依赖 libstdc++（ELF 事实），
    但 `glibc-s` 包至今没在 X5 或 S7 上装过（文首状态行）。X5 装上后若 `[bridge]` 不出，先查
    `dlopen` 报错——不是 libstdc++ 问题就与合包无关；若真是 C++ 运行时相关（不应该，产物里没有），
    再按 PStore 的拆法加 `glibc-x5`（`profiles.json` 一行 + 重编一个 bridge，vendor 库不动）。

## 10. 实施顺序与工作量（粗估）

| 步骤 | 内容 | 估时 | 本轮状态 |
|---|---|---|---|
| 1 | **spike（§8.0 四门槛）**：S7 `/usr/lib` 盘点；X3S / S7 平铺 `libs/` 验证；三台机型 PMS 改名规则；`dladdr` + 同后缀 `dlopen` 最小 spike | 1 d | ✗ 设备全部离线，未做 |
| 2 | 原生 `bpnnet*` → `bridge*` 重命名 + 四命名空间注册 + `bridge_loader.c`（curl / sqlite 改 `dlopen` 填表）+ `profiles.json` + `build.sh` | 1.5–2 d | ✓ glibc-s / glibc-x 产物入库；uclibc-a 待 Linux |
| 3 | JS 反转：`bridge.js` 重写 + 五个入口 + 探针页 + 删除裸模块 import | 1–1.5 d | ✓ |
| 4 | `stage_abi.py` + `build_abi.sh` + 三包 + X3S vendor 原件入库 | 1 d | ✓ 三个包（S7/X5/S6P、X3S、A6P）；A6P 的 bridge 在远程 Linux 上编 |
| 5 | 测试改造（bridge_selftest、三个 selftest、verify 检查） | 1 d | ✓ |
| 6 | 文档同步（X3S / X5 / native README / AGENTS / docs 索引） | 0.5 d | ✓ |
| 7 | 真机验收（S7 / X5 / X3S；A6P 静态） | 0.5–1 d | ✗ 待设备 |

步骤 1 的四个门槛任一不过，**先改 §4 / §5.3 再进步骤 2**，不要带着未知往下做。

本轮的静态验收结果（可复跑）：`theme_verify.py` 0 处待修；`bridge_selftest` 39 项、`download` 30 项、
`storage` 65 项、`media` 13 项全绿；`grep` 裸模块与 `bpnnet` 零命中；三个产物的 `NEEDED` 只有
`libc` / `libpthread` / `libdl`（uClibc 版是 `libc.so.0`）、导出面只有 `custom_init_jsapis`；
三个包 `libs/` 恰好三件、cert 全通过。

## 附录 A：文件变更清单

**新增**

- `docs/PStore式机型适配.md`（本文件）
- `native/profiles.json`
- `native/build.sh`
- `native/fetch-vendor.sh`
- `native/fetch-toolchain.sh`
- `native/vendor/<s6p|a6p>/{lib,include}/`（versionInfo 原件）
- `native/vendor/x3s/{lib,include}/`（X3S `/usr/lib` 原件 + 对应头文件）
- `native/prebuilt/<variant>/libjsapi_bridge.so`
- `native/csrc/bridge_loader.c`（`dladdr` 定位 + 候选 `dlopen` + 函数表填充）
- `scripts/stage_abi.py`
- `scripts/build_abi.sh`
- `scripts/bridge_selftest.mjs`

**重命名 / 重写**

- `native/csrc/bpnnet*` → `native/csrc/bridge*`
- `native/csrc/sqlite3mod.c` → `native/csrc/bridge_db.c`
- `src/core/platform/bridge.js`（重写）
- `src/core/platform/exec.js` / `fsutil.js` / `db.js`
- `src/core/infra/net/request.js` / `src/core/infra/log.js` / `src/core/infra/boot.js`
- `src/pages/index/index.vue`（`noNet` 改读 `summary().fetch`）
- `src/pages/probe/probe.vue` / `capability.js`
- `scripts/download_selftest.mjs` / `storage_selftest.mjs` / `media_selftest.mjs`

**删除**

- `native/build-aarch64.sh` / `native/build-armhf.sh`
- `native/stubs-aarch64/` / `native/stubs-armhf/`
- `libs/arm-coco/` / `libs/arm64-cherry3566/`
- `src` 里所有 `import('fs'|'http'|'process'|'sqlite3'|'bpnnet')`

**同步**

- `AGENTS.md`（平台能力入口、构建命令）
- `docs/X3S适配.md` / `docs/X5适配.md`（能力适配章节）
- `docs/运行时API参考.md`（bridge 模块契约）
- `docs/调试与设备操作.md`（新机型进场：装对应 ABI 包、看 `[bridge]`）
- `docs/README.md`（索引）
- `native/README.md`（三变体、vendor、构建）
- `tools/dictpen-dev/config.toml`（`pre_steps` 增加 stage_abi；仓库外）

## 附录 B：外部资源（固定版本 + sha256）

| 资源 | URL | sha256 |
|---|---|---|
| S6P versionInfo | `https://github.com/penosext/Cloudpan/releases/download/PenS6Pro/S6PversionInfo.tar.gz` | `0a3d2788a4e7bcb91eda1ea0a819ccd11c0ef6344d03b69b8a7b3cfde68f1bee` |
| A6P versionInfo | `https://github.com/penosext/Cloudpan/releases/download/PenA6Pro/A6PversionInfo.tar.gz` | `aaaa307c674377d1805c6d6795803b728a25549b162ecbd0f869f75bfee0d45b` |
| Uclibc 工具链 | `https://github.com/penosext/Cloudpan/releases/download/toolchains/armv7-eabihf--uclibc--bleeding-edge-2018.11-1.tar.bz2` | `380d0f3165ea3f939682ba2ae1cc221396eb2a7d5196e76a7320656551e1ae86` |
| armv7 glibc 工具链（备用，zig 不可用时） | `https://github.com/penosext/Cloudpan/releases/download/toolchains/armv7-eabihf--glibc--stable-2018.11-1.tar.bz2` | `c8d4d3ca70442652e0e72f57ae6e878375640508f1e08de3152f63414c43b2e4` |
| aarch64 glibc 工具链（备用） | `https://github.com/penosext/Cloudpan/releases/download/toolchains/aarch64--glibc--stable-2018.11-1.tar.bz2` | `abae0522480b9f37ff6cee4249e147e7cb78e1997cc6f76dba7e0fb8ec04221d` |
| X5 versionInfo（对照用，不入库） | `https://github.com/penosext/Cloudpan/releases/download/PenX5/X5versionInfo.tar.gz` | `5f8c9b7e98f3db37ec005fc7ac1538499355e2126c28c299cf3fc52f60bf9917` |
| P5 versionInfo（对照用，不入库） | `https://github.com/penosext/Cloudpan/releases/download/PenP5/versionInfo_p5.tar.gz` | `f1f2663555f71840fbc4a041759e9b80c568c89b644cff0a083efb419aeed923` |

体积参考：S6P 741,045 B；X5 740,179 B；P5 723,270 B；A6P 2,211,840 B；Uclibc 工具链 61,778,282 B。

X3S vendor 原件（从真机 `/usr/lib` 拉取，入库时记 sha256）：`libcurl.so.4`（7.58 系，包内按原名
`libcurl.so` 铺）、`libsqlite3.so.0`（3.21.0）；头文件取同版本上游（curl 7.58 / sqlite 3.21.0）。
X5 `/usr/lib` 的两份原件 sha256（`5215810e…` / `de2c0825…`）见 `native/README.md`，
与 S6P versionInfo 等价，不另存。

## 附录 C：待真机 / 待确认项

1. **G1**：X3S / S7 是否接受平铺 `libs/`（X5 有 PStore 先例、S7 有旧 `mediaplayer` 先例）。
2. **G2**：S7 `/usr/lib` 是否齐 `libssl.so.1.1` / `libcrypto.so.1.1` / `libcares.so.2` / `librtmp.so.1` / `libz.so.1`。
3. **G3**：X3S 的 PMS 是否也按「安装时分配随机 9 位、同 appid 共用、改写内嵌名」改名（S7 / X5 已有真机证据）。
4. **G4**：`dladdr` + 同后缀 `dlopen` 能否命中包内库；`/proc/<pid>/maps` 指向 `<slot>/libs/`。
5. S7（glibc 2.33）加载 armv7 2.17 bridge + S6P vendor 库的兼容性（符号版本方向正确，待实测）。
6. X3S（glibc 2.29）加载 aarch64 2.28 bridge + 本机 vendor 原件的兼容性。
7. A6P 的 loader、`libquickjs`、`libssl` 等宿主库是否齐备；`KSQLite` 的文件格式差异。
8. `soundPlayer` / `global` 在四族设备上的可用性（不在 bridge 内）。
