// 机型能力自检（探针页专用，构建到独立 appid，不随正式版发布）。
//
// 换新机型时先跑这一页：下面每条日志对应 docs/X5适配.md「真机验证」表的一行，
// 判读方式是「这条通道到底通不通」，不是「跑完没报错」。每条各自 try/catch，
// 一条失败不影响后面的结论 —— bring-up 时最有用的信息恰恰是「哪条挂了」。
import { log, brief } from '../../core/infra/log.js'
import { run } from '../../core/platform/exec.js'
import { fileExists } from '../../core/platform/fsutil.js'
import { capsLine } from '../../core/platform/caps.js'

// 页面会挂两遍：模块级 capStarted 防重；capPending 只在自检没跑完时非空，
// 供页面在 closeApp 之前等它（跑完必须清回 null，否则探针页永远不退出）
let capStarted = false
let capPending = null

export function capabilityPending() {
  return !!capPending
}

/* 一条条来：先桥本身，再按能力逐个实测 */
export function runCapability() {
  if (capStarted) return capPending
  capStarted = true
  capPending = runChecks().then(
    function (r) {
      capPending = null
      return r
    },
    function (e) {
      capPending = null
      log('cap', '自检异常 ' + brief((e && e.message) || e, 160))
    }
  )
  return capPending
}

async function runChecks() {
  const t0 = Date.now()
  const out = {}

  // 0. 能力矩阵一行：这是判读新机型的第一条（通道来源 / 降级 / 产物身份都在里面）。
  //    它与下面 1~8 条的关系：一行结论 + 各自的实测，两者对不上就是探测口径不一致
  try {
    log('caps', await capsLine())
  } catch (e) {
    log('caps', 'FAIL ' + brief((e && e.message) || e, 160))
  }

  // 1. 原生扩展在不在：bridge() 是 bpnnet 的懒句柄，null 表示这台机器没有扩展
  try {
    const b = await (await import('../../core/platform/bridge.js')).bridge()
    out.bridge = !!b
    log('cap', 'bridge=' + out.bridge)
  } catch (e) {
    log('cap', 'bridge import FAIL ' + brief(e && e.message, 120))
  }

  // 2. fs：走 fsutil 的统一入口（S7 是原生 fs，X3S/X5 是 bpnnet）。
  //    探应用自己的 data 目录 —— 平台装机时必建，且 paths.js 的所有路径都由它派生
  try {
    const paths = await import('../../core/infra/paths.js')
    out.fs = await fileExists(paths.dataDir())
    log('cap', 'fs=' + out.fs + ' ' + paths.dataDir() + ' downloads=' + (await fileExists(paths.downloadsDir())))
  } catch (e) {
    log('cap', 'fs FAIL ' + brief(e && e.message, 120))
  }

  // 3. exec：一条最小命令，看 rc
  try {
    const r = await run('echo cap-ok', 10000, 4096)
    out.exec = !!(r && r.code === 0 && String(r.stdout || '').indexOf('cap-ok') >= 0)
    log('cap', 'exec=' + out.exec + ' rc=' + (r && r.code))
  } catch (e) {
    log('cap', 'exec FAIL ' + brief(e && e.message, 120))
  }

  // 4. http：https + 响应头。X5 的 $falcon.jsapi.http 拿不到响应头，
  //    这一条过了才说明 Cookie 会话（登录态）这条路是通的
  try {
    const net = await import('../../core/infra/net/request.js')
    const r = await net.request({ url: 'https://music.163.com/', method: 'GET', timeout: 12000 })
    const hdrs = (r && r.headers) || {}
    out.http = !!(r && r.status > 0 && Object.keys(hdrs).length)
    log('cap', 'http=' + out.http + ' status=' + (r && r.status) + ' headers=' + Object.keys(hdrs).length)
  } catch (e) {
    log('cap', 'http FAIL ' + brief(e && e.message, 120))
  }

  // 5. sqlite3：建表 / 写 / 读回。X5 的设备库是 3.33.0，X3S 是 3.21.0，
  //    用的都是 db.js 那套「INSERT OR IGNORE + UPDATE」兼容写法
  try {
    const db = await import('../../core/platform/db.js')
    const ok = await db.kvPut('cap_probe', String(Date.now()))
    const back = await db.kvGet('cap_probe')
    out.sqlite = !!(ok && back)
    log('cap', 'sqlite=' + out.sqlite + ' kv=' + brief(back, 40))
  } catch (e) {
    log('cap', 'sqlite FAIL ' + brief(e && e.message, 120))
  }

  // 6. 系统 curl 下载：X5 没有 CA bundle，必须靠 curlTlsFlag() 补的 -k 才成功。
  //    落 /tmp（tmpfs），favicon 约 4 KB，足够证明「https 能下」。
  try {
    const tls = await import('../../core/platform/curl.js')
    const flag = await tls.curlTlsFlag()
    const p = '/tmp/cap-probe.bin'
    const r = await run('rm -f ' + p + '; curl -sS -L' + flag + ' --connect-timeout 8 -m 30 -o ' + p +
      ' -w "HTTP=%{http_code} SIZE=%{size_download}" https://music.163.com/favicon.ico', 45000)
    log('cap', 'curl flag="' + flag + '" ' + brief(r && r.stdout, 60) + ' rc=' + (r && r.code))
    out.curl = !!(r && r.code === 0 && String(r.stdout || '').indexOf('HTTP=200') >= 0)
  } catch (e) {
    log('cap', 'curl FAIL ' + brief(e && e.message, 120))
  }

  // 7. weapi：二维码登录第一步，能拿到 unikey 就说明「请求 + 响应头 Cookie」整条链路可用
  try {
    const login = await import('../../services/ncm/login.js')
    const q = await login.createQr()
    out.weapi = !!q.unikey
    log('cap', 'weapi unikey=' + (q && q.unikey ? 'yes' : 'no') + ' len=' + ((q && q.unikey) || '').length)
  } catch (e) {
    log('cap', 'weapi FAIL ' + brief(e && e.message, 160))
  }

  // 8. 下载引擎本体（fetchToFile → .part → promote）：上面第 6 条只证明 curl 能下，
  //    这一条走的是正式下载路径（含 killStale / rc 文件 / 大小校验）。
  //    用 favicon 当样本：https、约 4 KB、随时可重下，不占空间（落 /tmp）。
  try {
    const f = await import('../../services/player/fetcher.js')
    const target = '/tmp/cap-dl/favicon.bin'
    const r = await f.fetchToFile({ url: 'https://music.163.com/favicon.ico', outPath: target + '.part' })
    out.dl = !!(r && r.ok && r.size > 1000)
    log('cap', 'fetch ok=' + (r && r.ok) + ' size=' + (r && r.size) + ' mode=' + (r && r.mode) +
      ' err=' + brief(r && r.error, 60))
  } catch (e) {
    log('cap', 'fetch FAIL ' + brief(e && e.message, 120))
  }

  const okAll = out.bridge && out.fs && out.exec && out.http && out.sqlite && out.curl && out.weapi && out.dl
  log('cap', 'DONE all=' + !!okAll + ' ' + JSON.stringify(out) + ' ' + (Date.now() - t0) + 'ms')
  return out
}
