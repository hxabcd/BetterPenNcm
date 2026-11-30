// 新机型体检表（探针页专用，构建到独立 appid）—— 判读一台没见过的笔时缺的是哪一类信息：
// 环境事实（env 字段名 / 视口 / 几何）、音频、宿主（架构 / glibc / CA）、产物身份。
// 每项各自 try/catch：一条挂掉不影响别的结论，bring-up 时最有用的信息就是「哪条挂了」。
// 本页自己的输出也走 log.js → 没有 http 通道时由 log.js 的 console.warn 后路兜住（/data/applog）。
import { log, brief } from '../../core/infra/log.js'
import { BUILD_TAG } from '../../core/infra/buildInfo.js'
import { screenSize, vhPx, isNarrow, contentWidthPx } from '../../core/platform/viewport.js'
import { probeAudio } from '../../services/player/sound.js'
import { run } from '../../core/platform/exec.js'
import { readNames } from '../../core/platform/fsutil.js'
import { bridgeBuild } from '../../core/platform/bridge.js'
import { curlTlsFlag } from '../../core/platform/curl.js'

let started = false
let pending = null

export function envReportPending() {
  return !!pending
}

export function runEnvReport() {
  if (started) return pending
  started = true
  pending = report().then(
    function (r) {
      pending = null
      return r
    },
    function (e) {
      pending = null
      log('env', '体检异常 ' + brief((e && e.message) || e, 160))
    }
  )
  return pending
}

async function report() {
  log('env', '构建号 ' + BUILD_TAG)

  // 1. $falcon.env 全量：换机型时最常踩的就是「宽高字段名不一样」与「设备高是物理面板高」
  try {
    /* global $falcon */
    const e = ($falcon && $falcon.env) || {}
    log('env', 'falcon.env ' + brief(e, 600))
    log('env', 'env 键=' + brief(Object.keys(e).join(','), 300))
  } catch (e) {
    log('env', 'falcon.env FAIL ' + brief((e && e.message) || e, 120))
  }

  // 2. 几何一行：视口、1vh、窄屏族判定、内容区宽度
  try {
    const s = screenSize()
    log('env', 'geom ' + s.w + 'x' + s.h + ' src=' + s.src + ' vhPx=' + vhPx() +
      ' narrow=' + (isNarrow() ? 1 : 0) + ' content=' + contentWidthPx())
  } catch (e) {
    log('env', 'geom FAIL ' + brief((e && e.message) || e, 120))
  }

  // 3. 音频：能否 import soundPlayer、5 个信号对象在不在（探测本身在 services/player/sound.js，
  //    全工程只有那里 import 这个裸模块）
  try {
    const a = await probeAudio()
    log('env', 'audio ok=' + a.ok + ' signals=' + a.why +
      (a.signals && a.signals.length !== 5 ? ' 缺=' + brief(missingSignals(a.signals), 160) : ''))
  } catch (e) {
    log('env', 'audio FAIL ' + brief((e && e.message) || e, 120))
  }

  // 4. 宿主事实：架构、glibc、CA bundle
  await hostFacts()

  // 5. 产物身份：bpnnet 报的 <arch>/<sku>（native/build-*.sh 注入），空 = 没加载或产物太旧
  try {
    const b = await bridgeBuild()
    log('env', 'bpnnet.build=' + (b || 'EMPTY（未加载或产物没有该导出）'))
  } catch (e) {
    log('env', 'bpnnet.build FAIL ' + brief((e && e.message) || e, 120))
  }

  log('env', 'DONE')
}

const ALL_SIGNALS = [
  'mediaPlayerPositionChanged',
  'mediaPlayerDurationChanged',
  'mediaPlayerProgressChanged',
  'mediaPlayerEndChanged',
  'mediaPlayerEndWithErrorChanged'
]

function missingSignals(have) {
  const out = []
  for (let i = 0; i < ALL_SIGNALS.length; i++) {
    if (!have || have.indexOf(ALL_SIGNALS[i]) < 0) out.push(ALL_SIGNALS[i])
  }
  return out.join(',')
}

// 宿主事实一律走 exec（一次 fork 几十到一百多毫秒，探针页不在乎；正式启动链绝不能这么干）
async function hostFacts() {
  try {
    const r = await run('uname -m', 8000, 4096)
    log('env', 'uname -m=' + (r ? brief(String(r.stdout || '').trim(), 40) + ' rc=' + r.code : '通道不可用'))
  } catch (e) {
    log('env', 'uname FAIL ' + brief((e && e.message) || e, 120))
  }

  try {
    const r = await run('ldd --version 2>&1 | head -1', 8000, 4096)
    log('env', 'glibc=' + (r ? brief(String(r.stdout || '').trim(), 120) : '通道不可用'))
  } catch (e) {
    log('env', 'glibc FAIL ' + brief((e && e.message) || e, 120))
  }

  // CA bundle：curlTlsFlag() 是唯一判据（'' = 有信任链，' -k' = 没有），
  // 这里另外把目录内容打出来，因为它也是 issue #47「X3S 到底有没有 /etc/ssl/certs」要的证据
  try {
    const flag = await curlTlsFlag()
    log('env', 'ca=' + (flag ? 'missing(-k)' : 'ok'))
    const names = await readNames('/etc/ssl/certs')
    log('env', 'certs 条目=' + names.length + ' ' + brief(names.slice(0, 12).join(','), 240))
  } catch (e) {
    log('env', 'ca FAIL ' + brief((e && e.message) || e, 120))
  }
}
