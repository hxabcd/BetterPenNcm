// 多页面与「页面会挂两遍」都会调 boot()，模块级 Promise 保证只跑一次。
// 没有迁移步骤：只认当前布局，旧布局的数据一律不读、不搬。

import config from './config.js'
import { notify as themeNotify } from '../../ui/theme.js'
import { loadPlayerSettings, loadLastState } from '../../services/player/player.js'
import { load as loadHistory } from '../../services/player/history.js'
import { ensureDir } from '../../core/platform/fsutil.js'
import { summary as bridgeSummary, version as bridgeVersion } from '../platform/bridge.js'
import { downloadsDir, cacheDir, thumbsDir } from './paths.js'
import { open as openDb, ensureStateDb as openStateDb } from '../../core/platform/db.js'
import { importFromFile, load as loadCookies, names as cookieNames } from './net/cookies.js'
import { cachedProfile, loggedIn, fetchProfile } from '../../services/ncm/login.js'
import { pullAll as autoPullLocalLists } from '../../services/player/locallists.js'
import { reconcileDownloads, resumePendingDownloads } from '../../services/player/download.js'
import { log } from './log.js'

let promise = null

// 只建目录、不写任何数据：建目录走原生 Datas.mkdir（递归、不分叉），数据一律在 SQLite。
// ⚠ 别在这里写探测数据 —— 写文本文件只能借 shell，一次就是一次 fork（真机 92~139ms）
async function prepareStore() {
  // 启动体检（只观测、不门控）：一行说清四个能力缺哪一类，缺 bridge 时为 warn。
  // 原生侧自报的 curl / sqlite 落点紧跟其后（G4 判据：应指向 <slot>/libs/，不是 /usr/lib）
  const s = await bridgeSummary()
  log('bridge', s.line)
  if (s.bridge) log('bridge', '就绪 ' + bridgeVersion())

  const a = await ensureDir(downloadsDir())
  const b = await ensureDir(cacheDir())
  const c = await ensureDir(thumbsDir())
  log('boot', '存储目录 downloads=' + a + ' cache=' + b + ' thumbs=' + c)
}

async function run() {
  await prepareStore()

  // 两个库都建表：索引库（可重建）+ 状态库（配置/凭据/会话/元数据/歌词）。
  // 索引表接着整表灌内存，之后查询不再查库
  await openStateDb()
  await openDb()

  // 下载对账（不联网）：补「有歌没名字」的元数据、把已下满的 `.part` 转正。
  // 必须在页面读下载列表之前完成，否则本地下载页会先闪一版缺名字/少歌的数据
  try {
    await reconcileDownloads()
  } catch (e) {
    log('boot', '下载对账异常：' + ((e && e.message) || e))
  }

  // 配置从状态库的 kv 行读进来，必须在任何读配置的模块之前：
  // 下面的 loadPlayerSettings / 主题广播 / 自动拉取都直接用 config 的单例缓存
  await config.load()

  // 播放器设置（倍速 / 循环模式）在 config 载入后恢复，播放页直接读单例状态
  loadPlayerSettings()

  // 播放历史（本地）在页面读取前载入完 —— 首页卡片/历史列表页不做「未加载」闪烁
  await loadHistory()

  // 上次播放状态（队列/当前曲/进度）——恢复为暂停态，首页「正在播放」卡片据此显示
  await loadLastState()

  // 背景色/主题色同理：组件挂载时配置可能还没 load 完，载入后广播一次让 chrome 重读
  themeNotify()
  await importFromFile()
  await loadCookies()
  let profile = cachedProfile()
  if (loggedIn()) {
    log('boot', '载入登录态 ' + profile.nickname + '（cookie ' + cookieNames().length + ' 项），校验账号…')
    try {
      const p = await fetchProfile()
      if (p && p.nickname) profile = p
    } catch (e) {}
  } else {
    log('boot', '未登录')
  }

  // 上次退出时没下完的批量队列：登录态就绪后异步接续（已下完的自动跳过，离线则原样留到下次启动）。
  // 不 await，不拖慢首页
  if (loggedIn()) {
    resumePendingDownloads().catch(function (e) {
      log('boot', '下载续传异常：' + ((e && e.message) || e))
    })
  }

  // 自动拉取（设置 → 音质与存储，默认禁用）：只更新本地索引歌单的远端快照，不下载/不删文件。
  // 不 await：启动链不能被 N 个歌单的请求拖住，失败只记日志、下次启动再试

  if (config.get('autoPull') && loggedIn()) {
    log('boot', '自动拉取：启动')
    autoPullLocalLists().catch(function (e) {
      log('boot', '自动拉取异常：' + ((e && e.message) || e))
    })
  }
  return profile
}

export function boot() {
  if (!promise) promise = run()
  return promise
}
