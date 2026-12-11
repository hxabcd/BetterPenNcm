// 机型能力自检（探针页专用，构建到独立 appid，不随正式版发布）。
//
// 换新机型时先跑这一页：下面每条日志对应 docs/archive/PStore式机型适配.md「真机验证」的一行，
// 判读方式是「这条通道到底通不通」，不是「跑完没报错」。每条各自 try/catch，
// 一条失败不影响后面的结论 —— bring-up 时最有用的信息恰恰是「哪条挂了」。
//
// 第 1 条就是 boot / 首页用的那一行 `[bridge] …`（summary() 在进程内缓存），三处同一格式；
// 能力只有一条通道（原生桥），这里不再各自探测裸模块。
import { log, brief } from '../../core/infra/log.js'
import { run } from '../../core/platform/exec.js'
import { fileExists, readText } from '../../core/platform/fsutil.js'
import { summary, version } from '../../core/platform/bridge.js'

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

  // 1. 桥本身：四个能力压成一行（shell / fetch / datas / dbase），缺哪个一眼可见
  try {
    const s = await summary()
    out.bridge = s.bridge
    log('cap', s.line + '（level=' + s.level + '）')
  } catch (e) {
    log('cap', 'summary FAIL ' + brief(e && e.message, 120))
  }

  // 2. 原生库落点：两条证据。version() 是原生自报「我 dlopen 的是哪个」；/proc/self/maps 是内核口径
  //    「进程实际映射了哪个」。真机两者都应指向 <pkg>/<slot>/libs/。
  //    落到 /usr/lib 也能用（X5 / S7 的设备库版本够），只说明随包的三件没命中 —— 所以这项只记录、不进 all
  try {
    const v = version()
    const maps = await readText('/proc/self/maps')
    const stems = ['libcurl', 'libsqlite3', 'libjsapi_bridge']
    const hits = String(maps || '').split('\n').filter(function (l) {
      return stems.some(function (w) {
        return l.indexOf(w) >= 0
      })
    })
    const inLibs = hits.filter(function (l) {
      return l.indexOf('/libs/') >= 0
    })
    out.libs = hits.length > 0 && inLibs.length === hits.length
    log('cap', 'libs 随包=' + out.libs + ' maps 命中=' + hits.length + '/' + inLibs.length + ' ' + brief(v, 120))
    if (hits.length) log('cap', 'libs 首个 ' + brief(hits[0].replace(/^.*?(\/\S+)$/, '$1'), 120))
  } catch (e) {
    log('cap', 'libs FAIL ' + brief(e && e.message, 120))
  }

  // 3. datas：真读一次盘。探应用自己的 data 目录 —— 平台装机时必建，且 paths.js 的所有路径都由它派生
  try {
    const paths = await import('../../core/infra/paths.js')
    out.datas = await fileExists(paths.dataDir())
    log('cap', 'datas=' + out.datas + ' ' + paths.dataDir() + ' downloads=' + (await fileExists(paths.downloadsDir())))
  } catch (e) {
    log('cap', 'datas FAIL ' + brief(e && e.message, 120))
  }

  // 4. shell：一条最小命令，看 rc
  try {
    const r = await run('echo cap-ok', 10000, 4096)
    out.shell = !!(r && r.code === 0 && String(r.stdout || '').indexOf('cap-ok') >= 0)
    log('cap', 'shell=' + out.shell + ' rc=' + (r && r.code))
  } catch (e) {
    log('cap', 'shell FAIL ' + brief(e && e.message, 120))
  }

  // 5. fetch：https + 响应头。拿不到响应头，Cookie 会话（登录态）这条路就是不通的
  try {
    const net = await import('../../core/infra/net/request.js')
    const r = await net.request({ url: 'https://music.163.com/', method: 'GET', timeout: 12000 })
    const hdrs = (r && r.headers) || {}
    out.fetch = !!(r && r.status > 0 && Object.keys(hdrs).length)
    log('cap', 'fetch=' + out.fetch + ' status=' + (r && r.status) + ' headers=' + Object.keys(hdrs).length)
  } catch (e) {
    log('cap', 'fetch FAIL ' + brief(e && e.message, 120))
  }

  // 6. dbase：建表 / 写 / 读回。X5 的设备库是 3.33.0，X3S 是 3.21.0，
  //    用的都是 db.js 那套「INSERT OR IGNORE + UPDATE」兼容写法
  try {
    const db = await import('../../core/platform/db.js')
    const ok = await db.kvPut('cap_probe', String(Date.now()))
    const back = await db.kvGet('cap_probe')
    out.dbase = !!(ok && back)
    log('cap', 'dbase=' + out.dbase + ' kv=' + brief(back, 40))
  } catch (e) {
    log('cap', 'dbase FAIL ' + brief(e && e.message, 120))
  }

  // 7. 系统 curl 下载：X5 没有 CA bundle，必须靠 curlTlsFlag() 补的 -k 才成功。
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

  // 8. weapi：二维码登录第一步，能拿到 unikey 就说明「请求 + 响应头 Cookie」整条链路可用
  try {
    const login = await import('../../services/ncm/login.js')
    const q = await login.createQr()
    out.weapi = !!q.unikey
    log('cap', 'weapi unikey=' + (q && q.unikey ? 'yes' : 'no') + ' len=' + ((q && q.unikey) || '').length)
  } catch (e) {
    log('cap', 'weapi FAIL ' + brief(e && e.message, 160))
  }

  // 9. 下载引擎本体（fetchToFile → .part → promote）：第 7 条只证明 curl 能下，
  //    这一条走的是正式下载路径（含 killStale / rc 文件 / 大小校验）。
  //    用 favicon 当样本：https、约 4 KB、随时可重下，不占空间（落 /tmp）。
  //    日志前缀用 dl 而不是 fetch：fetch 那一行是原生桥的 Fetch 通道，两件事别混
  try {
    const f = await import('../../services/player/fetcher.js')
    const target = '/tmp/cap-dl/favicon.bin'
    const r = await f.fetchToFile({ url: 'https://music.163.com/favicon.ico', outPath: target + '.part' })
    out.dl = !!(r && r.ok && r.size > 1000)
    log('cap', 'fetch ok=' + (r && r.ok) + ' size=' + (r && r.size) + ' mode=' + (r && r.mode) +
      ' err=' + brief(r && r.error, 60))
  } catch (e) {
    log('cap', 'dl FAIL ' + brief(e && e.message, 120))
  }

  const okAll = out.bridge && out.datas && out.shell && out.fetch && out.dbase && out.curl && out.weapi && out.dl
  log('cap', 'DONE all=' + !!okAll + ' ' + JSON.stringify(out) + ' ' + (Date.now() - t0) + 'ms')
  return out
}
