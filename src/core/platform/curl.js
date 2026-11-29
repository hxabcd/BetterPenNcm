// 系统 curl 的 TLS 信任位：本机型有没有 CA bundle，没有就补 `-k`。
//
// X5 的 `/etc/ssl/certs` 是空目录（工作区 X5 设备事实 §5.1：`curl https://…` exit 60、加 `-k` 才 200），
// 而下载引擎（services/player/fetch-*.js）与 weapi 通道（services/ncm/wecurl.js）都靠系统 curl ——
// 不给这个位的话，X5 上「下不了歌、登录不了」。S7 / X3S 装有 ca-certificates、应返回空串，
// 命令行与改动前一致（这两个机型本轮没上线真机核对，回归项见 docs/X5适配.md §六）。
//
// 判据是 bundle 文件在不在，而不是先发一次 https 请求：探测不该依赖网络可达，
// 也不该为了知道「有没有 CA」多付一次 fork。**只在命令里补参数，不做 60 号错误的重试**：
// bundle 存在但内容坏了（比如没装 ca-certificates 的发行版）仍然会失败，那种情况该报错而不是静默降级。
//
// 只有一个出口：调用点统一写 `'curl -sS -L' + (await curlTlsFlag()) + ' …'`。
import { log } from '../infra/log.js'
import { fileSize } from './fsutil.js'

/* curl 自己会找的几个默认位置（发行版差异）；任意一个非空即视为有信任链 */
const BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem'
]

// 缓存的是**探测本身**而不是结果：页面并发发起下载时，后到的调用若拿到「已判定为空」的初值，
// 就会拼出一条不带 -k 的命令，在 X5 上直接死 60。
let pending = null

async function probe() {
  for (let i = 0; i < BUNDLES.length; i++) {
    if ((await fileSize(BUNDLES[i])) > 0) return ''
  }
  log('curl', '本机型没有 CA bundle，curl 走 -k（' + BUNDLES[0] + ' 等均不存在）')
  return ' -k'
}

/**
 * curl 需要的 TLS 参数串：无 CA bundle 时是 ` -k`，否则是 `''`。结果进程内缓存。
 * 拼在命令名后面：`'curl -sS -L' + (await curlTlsFlag()) + ' …'`。
 */
export function curlTlsFlag() {
  if (!pending) pending = probe()
  return pending
}
