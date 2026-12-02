# 运行时 API 参考（词典笔 S7）

> **机型差异**：X3S / X5 的视口是 800×254（不是 env 的 800×480），见 [`X3S适配.md`](X3S适配.md)、[`X5适配.md`](X5适配.md)。
> 所有机型的平台能力（文件 / 网络 / 命令 / SQLite）都由原生扩展 `bridge` 提供，宿主裸模块 `http`/`fs`/`process`/`sqlite3` 不再使用，见本文 §10。
> 下文记录的宿主内建模块行为只作为 `bridge` 的对齐依据（S7 实测），不是调用路径。

本文记录当前代码实际使用、且有代码或设备依据的运行时能力。API 签名与调用方式以当前代码为准；设备行为中尚未复核的条目列在文末「真机复核状态」。

## 1. 环境

| 项 | 值 |
|---|---|
| appid | `8000200708310039` |
| `$dataDir` | `/userdisk/secondary/miniapp/data/mini_app/pkg/8000200708310039/data/` |
| 逻辑视口 | **1020 × 240（横向）**，`$falcon.env.deviceWidth/Height` |
| 截图 | `miniapp_cli capture <path>`（UI 合成画面，直接可看；熄屏时返回空白帧，用 `hal-screen on` 点亮） |

`$dataDir` 末尾自带 `/`，字符串中间可能出现连续斜杠；路径归一化走 [`src/core/infra/paths.js`](../src/core/infra/paths.js)。

## 2. 存储：`storage`（已不用）

`$falcon.jsapi` 是点号展平的 API 表，不是模块注册表。项目**不用** `storage` 的持久化：全部走文件（§5），落点见 [存储重构.md](存储重构.md) §2。

- 平台 `storage` 的全部 key 落在同一个 `preferences.json`，**每次 `setStorage` 都重写整份**（512KB 写入+回读约 90~270ms）——大表不放这里。
- 裸模块**没有 `getStorageInfo`**（见 §14），`getStorageKeys` / `clearStorage` 未在项目中使用。
- 当前持久化：[`src/core/infra/store.js`](../src/core/infra/store.js)（顶层 JSON 键值）、
  [`src/core/platform/db.js`](../src/core/platform/db.js)（SQLite 索引库）、[`src/services/player/media.js`](../src/services/player/media.js)（每曲一目录）。

音频/传感器同样走裸模块导入（`soundPlayer` / `global` 等）。

## 3. 网络：`bridge` 的 `Fetch`（宿主 `http` 同形）

```js
const f = await getFetch()        // src/core/platform/bridge.js
const r = await f.request({ url, method, headers, data, timeout })
```

成员：`request / download / postFormData / on / off`。

| 调用 | 结果 |
|---|---|
| `http.request({url, method:'GET', headers})` | `{status, headers, body}` |
| `http.request({url, method:'POST', data})` | **原始 body 必须放 `data` 字段** |
| `http.request(..., body/params/form/raw/query)` | 发出空 body，别用 |
| `http.postFormData({url, data:{...}})` | multipart/form-data |
| `http.download({url, outPath})` | 文件落盘 |

- 大文件建议走 `process.exec` + 系统 curl（续传/进度/取消）；`http` 的实测速度、落盘时序与二进制边界见 3.1。
- 业务请求统一走 [`src/core/infra/net/request.js`](../src/core/infra/net/request.js)（Cookie 维护在同目录 `cookies.js`）。
- [`src/core/infra/log.js`](../src/core/infra/log.js) 为日志直接使用内建 http，是刻意例外：避免 `request → cookies → log → request` 递归，日志也不带业务 Cookie。

### 3.1 实测边界（S7，2026-10-17）

- `http.request` 的响应体按 C 字符串返回，**遇到第一个 NUL 就截断**（图片/MP3 会拿到截断内容）。**只用于文本/JSON；图片/音频/protobuf 用 `download` 或 curl。**两条边界、速度数据与分片结论的完整实测见 [`docs/fetch通道速度实测_2026-10-17.md`](../../../docs/fetch通道速度实测_2026-10-17.md)（权威来源）。
- `http.download` 返回时文件可能还没 flush 完：读大小/校验前至少等 100ms 或轮询到稳定（详见 fetch 实测文档）。
- 速度取决于站点/CDN，不是固定上限；分片在快链路上更亏，片数/连接数比片大小更关键——数据见 fetch 实测文档。

## 4. 音频：`soundPlayer`

```js
const { SoundPlayer } = await import('soundPlayer')
const sp = new SoundPlayer()
```

- `playFile(fileName, position, rate, interruptPowerOff, reportPosition)` → 任务 uuid
- `stop()` / `quickStop()` / `playOnlineAudio(url)` / `playMediaSection(paramDataJson)` / TTS 系列
- **无 pause / seek**：暂停 = `stop()`，续播/拖动/倍速 = `playFile(locator, 新位置, rate)`
- 事件是信号对象，必须 `.on(cb)` 订阅；属性赋值方式收不到回调
- `reportPosition=1` 时才持续上报位置；SoundPlayer 是全系统单例、事件全服务广播：按 `playFile` 返回的 uuid 过滤
- 事件名（实参形状）：`mediaPlayerPositionChanged(uuid, ms)` / `mediaPlayerDurationChanged(uuid, ms)` / `mediaPlayerEndChanged(uuid)` / `mediaPlayerEndWithErrorChanged(uuid, code, sub, msg)` / `mediaPlayerProgressChanged(uuid, n)`；各事件的实测行为（DurationChanged 周期性重报、`stop()` 时的派发与守卫、`EndChanged` 去重）见 [`播放与定位能力.md`](播放与定位能力.md) 第三节
- `playMediaSection(paramDataJson)` 的字段名是 **`fileName`**（不是 `url`）；段播放与 `endPosition` 的实测行为见 [`播放与定位能力.md`](播放与定位能力.md) 第二节

当前播放器实现见 [`src/services/player/sound.js`](../src/services/player/sound.js) 与 [`player.js`](../src/services/player/player.js)。更细的定位/事件行为见 [`播放与定位能力.md`](播放与定位能力.md)。

## 5. 文件与路径

`bridge` 的 `Datas`（对齐宿主 `fs` 的语义）：`exists / stat / readdir / readText / mkdir / rm`，
同步调用、失败给安全默认。**没有写入接口**（宿主 `fs` 的 `writeFile` / `appendFile` / `rename` /
`unlink` 实测都是 `undefined`），所有写都走 SQLite 或 curl 落盘。

> ⚠ **不要在应用里用 shell 重定向写文本文件。** 一次 `Shell.exec` 就是一次 fork
> （真机 92~139ms），超过 60KB 还要分片、每片再一次 fork —— 134KB 的播放快照实测要 2511ms。
> 结构化数据一律进 SQLite（下一节），二进制文件走 `Fetch.download({url, outPath})`。

- `Datas.mkdir(path)` **递归**：`mkdir('a/b/c')` 一次建多级，不需要先建父目录。
- `Datas.rm(path)` **递归**：删目录会连内容一起删；删不存在的路径不报错。
- `Datas.readdir` 当前固件返回**文件名数组（字符串）**；部分固件返回 `{name}` 对象，[`src/core/platform/fsutil.js`](../src/core/platform/fsutil.js) 兼容两种形状。
- 二进制落盘：`Fetch.download({url, outPath})`；下载引擎用 `Shell` + 系统 curl 写 `.part`。
- 宿主 `fs.statfs('/userdisk')` 的 `free/total` 语义可疑（可能 free > total），**可用空间用**：

```bash
df -k /userdisk | tail -1 | awk '{print $4}'
```

- 目录统计一次 exec 拿全：`ls -1 <dir> | grep -cE '[.](mp3|flac)$'` + `du -sk <dir> | cut -f1`；目录不存在时 du 的 KB 列可能是空串，解析要容忍。

### 5.1 SQLite（`Dbase` / 宿主 `sqlite3` 同形）

`const dbase = await getDbase(); const db = new dbase.Database()` —— **原生模块，不走 CLI**。S7 实测全通：

| 调用 | 结果 |
|---|---|
| `await db.open(path)` | `0` |
| `await db.exec(sql)`（可多条语句，含 `BEGIN/COMMIT`） | `0` |
| `await db.prepare(sql)` | `Statement` |
| `await st.bind(...)` / `await st.run()` | `0` |
| `await st.columnNameList()` | `["id","name", ...]` |
| `await st.step()` | **按列顺序的数组**（不是对象）；读完返回 `null` |
| `await st.all()` | 行数组 |
| `await st.finalize()` / `await db.close()` | `"OK"` |

- **失败返回错误信息字符串**，不抛异常 —— 判断成功要 `rc === 0`（或 `'OK'`）。
- `bind` 支持三种形态：位置参数列表 `bind(1, 'x')`、数组 `bind(['x'])`、具名 `bind({':a': 'x'})`。
- **中文/引号/反斜杠逐字节无损**（CLI 走命令行参数才会被代码页转换搞坏）。
- 同样 134KB：原生 bind+step 写 10ms、读回 2ms；shell 分片写文本文件 2511ms。
- 用法与表结构见 [`存储重构.md`](存储重构.md) §1，通道取舍见同文 §4。

## 6. 子进程 `bridge` 的 `Shell`（宿主 `process.exec` 同形）

```js
const P = await getShell()        // src/core/platform/bridge.js
const r = await P.exec('/bin/sh', ['-c', cmd], { timeout: 8000, maxBuffer: 262144 })
// -> { code, stdout, stderr }
```

- **exec 不解析 shell 命令串**：`P.exec('echo hi')` 会把整串当可执行文件路径（code=127）；必须 `P.exec('/bin/sh', ['-c', cmd])`。
- 以 root 运行；`/bin/sh`、`curl`、`wget`、`busybox`、`dd`、`cat` 都在。
- 系统 curl 7.77.0 带 OpenSSL，支持 Range（`-r 0-262143` → 206）；续传、低速断线、超时等参数用法与坑（`-C -` 与 `-r a-b` 混用丢终点、`--speed-limit`/`--speed-time`、`--connect-timeout`）见 [`docs/fetch通道速度实测_2026-10-17.md`](../../../docs/fetch通道速度实测_2026-10-17.md)。

## 7. 网易云接口

搜索/直链/歌曲详情走明文 `/api/`；歌单详情、曲目批量详情、验证码/密码登录与写操作走 weapi；扫码登录走明文 `/api/login/qrcode/*`。实现见 [`src/services/ncm/`](../src/services/ncm/)。

| 用途 | 接口 |
|---|---|
| 搜索 | `GET /api/search/get/web?s=&type=1&offset=&limit=`（支持拼音） |
| 直链 | `GET /api/song/enhance/player/url/v1?ids=[id]&level=<level>&encodeType=flac`（`level`/`encodeType` 均必需，见第 11 节） |
| 歌曲详情 | `GET /api/song/detail?ids=[id]`（封面 `album.picUrl`）；`/api/v3/song/detail?c=[{"id":…}]` 字段更全 |
| 歌词 | **一条明文请求全拿**：`GET /api/song/lyric/v1?id=&lv=-1&kv=-1&tv=-1&yv=-1`（明文匿名可用）。参数是必带的版本选择器（只带 id 则响应无歌词字段）：`lv`/`kv`/`tv` 选原文/卡拉OK/翻译组，`yv` 选逐字组（`yrc`/`ytlrc`/`yromalrc`），`-1` = 最新版；`lv/kv/tv` 带上后 `yrc` 无论 `yv` 取值都会返回。`pureMusic` 标记 v1 同样返回。**不需要 weapi**（2026-11-01 PC 匿名对照实测，勘误早先「明文无 yrc」的结论）。解析见 `services/player/lyric.js` |
| 歌曲评论 | 读取：`GET /api/v1/resource/comments/R_SO_4_<songId>?limit=20&offset=0`（**明文，匿名可用**；回 `hotComments/comments/total/more`，只有 offset=0 带热门、热门与最新会重复）；点赞 / 发评论：`POST /weapi/v1/comment/like`、`POST /weapi/resource/comments/add`（weapi，未登录 code=301）。实现见 `services/ncm/comments.js` |
| 歌单详情/曲目 | 经 `weapiPost` 转 `/weapi/v6/playlist/detail` 与 `/weapi/v3/song/detail` |
| 登录 | 扫码走明文 `/api/login/qrcode/*`（`type=1`、身份 Cookie `os=pc; appver=2.9.7`）；验证码、密码与写操作走 weapi（`services/ncm/login.js`） |
| 喜欢/歌单写操作 | `POST /weapi/...`（`services/ncm/weapi.js`、`playlist.js`） |

请求头需带 `User-Agent` + `Referer: https://music.163.com/`。直链有时效，需即时下载。歌单接口边界（1000 首内联上限、批量删除、404）见 [`歌单接口边界.md`](歌单接口边界.md)。

## 8. 输入法

`<input>` / `<textarea>` 元素在第三方应用里唤不起系统输入法；本项目不使用它们，统一走 `Global.startTextEdit`。

```js
const { Global } = await import('global')
const g = new Global()
g.textEditFinished.on(cb)
g.startTextEdit(JSON.stringify(cfg))
```

- 必须传 JSON 字符串；封装在 [`src/core/platform/systemKeyboard.js`](../src/core/platform/systemKeyboard.js)。
- 自绘键盘兜底已移除；`startTextEdit` 不可用时只提示。
- 网易云搜索接口直接支持拼音（`qingtian` → 晴天），不需要中文输入。

## 9. 应用与页面生命周期

- 退出应用：`$falcon.closeApp()`（`index.vue` 使用）。
- `App.onHide` 在**切到其他应用**时派发；`closeApp()` 退出时也会先派发一次 onHide，随后 `onDestroy`。可挂「退出前存盘」；注意 onHide 不能当「退出」用（切后台也会触发）。
- **app 级页面生命周期**：每个页面 `load / newOptions / show / hide / unload` 都会经 JS 框架 `_performPageLifeCycle` → `_performAppLifeCycle('onPageLifeCycle', { page, lifeCycle })` 调 `App.onPageLifeCycle`。本项目用它给导航层记账页面实例存活（见 [`页面导航.md`](页面导航.md)）。页面侧也可 `$page.on('show' / 'unload', cb)`。
- `$page` 原生对象提供 `on / off / setSupportBack / setAutoPop / moveToBack / setSupportTopPanel / setDisableLeftSwipeBack` 等；返回键接管与页面退栈用它。**页面跳转不要直接 `$falcon.navTo`**（平台对同名页是「弹掉上层 + 复用旧实例」），统一走 `core/infra/nav.js` 的 `go('<逻辑页名>')`。
- **滚动定位**：`$page.$dom.scrollToElement(ref, { offset, smooth })`（weex 同款 dom 模块）实测可用（S7，2026-10-18）：
  - `ref` 传模板 `ref` 拿到的组件（`this.$refs.x`，单例 ref）；滚动位置 = 元素内容顶部 + `offset`（px，1:1；`$falcon.env.deviceWidth = 1020`、viewport 未设置，故无缩放）。
  - 参数只有 `offset:int` 与 `smooth:bool`（反汇编 `DomModule::scrollToElement` 确认），`smooth` 缺省 false；内部布局脏时先 `tryLayoutImmediately` 再滚。
  - `offset` 传绝对值即等价于一次 `scrollTo`（队列页「前向展开后内容原地不动」实测目标 2428px 落地 2428px）；负值会被夹到 0。
  - 注意：**不要用 v-for 行的 ref 数组做锚点**——窗口滑动后平台会复用同 key 的行，`$refs` 数组顺序会混入旧窗口的行；用 v-for 之外的零高度单例锚点。
- `miniapp_cli` 常用：`install / uninstall / start / capture / injectKey / memoryApp / setRenderConfig`。截图用 `capture`；本项目不用 `captureFB`（原始帧缓冲，需额外解码）。
- 设备驱动：`miniapp_cli start <appid> <裸页名>` 的页名写裸名；**应用运行中页名同样生效**（实测 settings / queue / downloads 均可直接切页）；带 flag（如 `--settings`）会被当成页面文件名 → 黑屏。`injectKey` 不驱动 UI，遥控走 `/tmp/bpncm_cmd.log`。注意这里是**直接 navTo 页面 key**（绕过本项目导航层），只适合调试单页显示。

## 10. 原生库 `bridge`

平台能力（文件 / 网络 / 命令 / SQLite）全由随包的原生扩展 `bridge` 提供，JS 唯一入口
[`src/core/platform/bridge.js`](../src/core/platform/bridge.js)：四个命名空间 `Shell` / `Fetch` /
`Datas` / `Dbase`，长操作在原生后台线程跑、JS 轮询 `takeResult`。宿主自带的 `fs` / `http` /
`process` / `sqlite3` 裸模块不再使用（S7 也不用），本文前面的宿主模块行为只作 `bridge` 的对齐依据。

包内 `libs/` 平铺三件（`libjsapi_bridge.so` + vendor 的 `libcurl.so` / `libsqlite3.so`），一个包一个
ABI：`glibc-s`（S7 / X5 / S6P）、`glibc-x`（X3S）、`uclibc-a`（A6P）。bridge 的 `DT_NEEDED` 只有
libc / libpthread / libdl，两个库在运行期 `dlopen`（`dladdr` 取自身路径 + PMS 后缀定位同包库）。

观测：`[bridge] shell=1 fetch=1 datas=1 dbase=1`、`[bridge] 就绪 curl=<路径> sqlite=<路径>`；真机上
这两个路径应指向 `<pkg>/<appid>/<slot>/libs/`。成员表与定位算法见 [`native/README.md`](../native/README.md)。

## 11. 音质与 FLAC

直链走 **v1 接口**（2026-10-22 起；老接口 `/player/url?br=` 已不再使用，它没有 hires 档）：

`GET /api/song/enhance/player/url/v1?ids=[id]&level=<level>&encodeType=flac`

| level | 回包（账号有该档权益时） |
|---|---|
| standard | mp3，约 3.5MB/首 |
| higher | mp3，约 5.2MB |
| exhigh | mp3，约 8.7MB |
| lossless | flac，25~32MB/首（回包 `d.br` 是实际码率，实测 ~947k） |
| hires | flac 24bit，体积按回包 `d.size` 为准 |

参数约束（PC 端 2026-10-22 实测：匿名免费歌 + 带黑胶 cookie 的 Hi-Res 曲目）：

- **`level` 和 `encodeType` 都是必需参数**，缺任一个回 `{"code":400,"msg":"参数错误"}`，且响应体是**两段拼接的 JSON**（`JSON.parse` 直接抛，调用方要吃掉）。
- `ids` 必须带方括号，`ids=123` 同为参数错误。
- 无权益时静默降级：匿名请求 `lossless`/`hires` 回 `type='mp3'`、`br=320000`、`code=200`。
- ⚠ **`d.level` 只是档位标签，不可靠**：带 cookie 请求 `level=hires` 回 `level='lossless'`；24bit 曲目（51.8MB、`br=1798863`）与 16bit 曲目（32.5MB、`br=797831`）**都标 `lossless`**。判「拿到什么」只能看 `d.type` + `d.br`；要辨 24bit 得解 flac STREAMINFO（本应用未做）。
- **`level=hires`、`level=lossless`、老接口 `br=999000` 返回同一个文件**（两首样本 size 与 CDN path 全同）：换 v1 不额外解锁 Hi-Res，旧接口本来就能拿到 24bit 资源；能不能拿取决于账号会员与曲目是否提供。
- 受限/VIP 歌匿名请求回 `code=-110`；老接口行为相同。

- 是否给 flac/hires 取决于账号权益与曲目：历史实测（老接口时代）非 VIP 账号 41 首登录态 + 221 首匿名全部降级为 mp3/320k。权益缺失时选「无损 / Hi-Res」只是每首歌多一到两次降级请求。
- flac 直链支持 Range 分片（206 + Content-Range 正确，尾片魔数 `fLaC`）。
- 播放器支持 flac 流：用 PC 自建支持 Range 的 flac 直链实测（20 秒文件，`DurationChanged=20000`，位置正常推进；从 5000ms 起播 4 秒后到 8823ms）。

## 12. EQ / 音效

当前没有可用的自由 EQ：

- 系统 HAL 有 EQ/DRC 后处理链，但只暴露 3 个开关与 6 个 DRC 数值，没有频段 EQ；改配置要 bind mount + 重启 SoundPlayer，未做。
- 官方 `mediaPlayer` 的 4 档 AI 音效需要重新引入其原生库并切换播放引擎；当前未采用。
- 设备自带 `ffmpeg` / `sox`，可通过 `process.exec` 离线转 WAV 实现应用内 EQ（旧评估实测 PCM 通路约 21× 实时），但播放链路要改成缓存优先，未实施。

## 13. 日志

- `console.log` 不会进 `/data/applog/YD_PEN_APP.log`。
- 应用日志走 [`src/core/infra/log.js`](../src/core/infra/log.js) 的 `log()`，POST 回 PC 的 `scripts/logserver.py`（默认 8888）。
- `console.warn` 会以 `console(<appid>).warn` 前缀进系统日志，可作兜底；远程回归脚本抽的就是它。
- 设备端日志地址在构建时注入：`BPNCM_LOG_SRV=http://<PC>:8888/log bash scripts/build.sh`；未注入时回环缺省，设备上静默失败。

## 14. 真机复核状态

当前设备固件已复核通过：

1. `miniapp_cli start` 页名：裸名生效（**含应用运行中**），带 flag 会被当页面文件名 → 黑屏。
2. SoundPlayer 事件实参：`(uuid, ms)` / `(uuid)`，`.on` 订阅稳定；DurationChanged 周期性重报。
3. `playFile(url, pos, rate)`：在线 60s 起播、1.5x 倍速生效。
4. 裸 `storage` 模块**没有** `getStorageInfo`；512KB 值写入+回读成功。
5. `fs.readdir` 返回字符串数组。
6. `playMediaSection` 用 `fileName` 字段，`endPosition` 到点自动停。
7. FLAC 直链 `playFile` 可播（自建支持 Range 的 flac 源验证；当前账号无 flac 回包）。
8. `position:absolute` 的 `top` / `left` / `right` / `bottom` 均可用。
9. 页面级 `v-if` 整体挂载/卸载含 slot 与不含 slot 的组件均正常渲染。
10. `App.onHide` 切后台派发；`closeApp()` 退出时也先派发。
11. `miniapp_cli capture`：亮屏前台实时；切到其他应用后截到当前前台应用；**熄屏（`screen_on=0`）时返回空白帧**（纯白，约 1KB）。

尚未复核：

- `playMediaSection` 自然播完时是否同时派发 EndChanged / EndWithErrorChanged（自动停已确认）。
- 远端列表 P2 不实施，`http.request` 拉 1.7MB JSON 不再复核。
