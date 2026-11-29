// 系统 curl 的 TLS 信任位：本机型有没有 CA bundle，没有就补 `-k`。
//
// X5 的 `/etc/ssl/certs` 是空目录（X5 设备事实 §5.1 实测：`curl https://…` exit 60、加 `-k` 才 200），
// 而下载引擎（services/player/fetch-*.js）与 weapi 通道（services/ncm/wecurl.js）都靠系统 curl ——
// 不给这个位的话，X5 上「下不了歌、登录不了」。S7 / X3S 有 bundle，返回空串，
// 命令行与改动前逐字节相同。
//
// 判据是 bundle 文件在不在，而不是先发一次 https 请求：探测不该依赖网络可达，
// 也不该为了知道「有没有 CA」多付一次 fork。
import { log } from '../infra/log.js'
import { fileSize } from './fsutil.js'

/* curl 自己会依次找这几个默认位置（发行版差异）；任意一个非空即视为有信任链 */
const BUNDLES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem'
]

let cached = null

/**
 * curl 需要的 TLS 参数串：无 CA bundle 时是 ` -k`，否则是 `''`。
 * 首次调用探一次（fs.exists/stat，native 调用不 fork），之后返回缓存。
 * 用法：`'curl -sS -L' + (await curlTlsFlag()) + ' …'` —— 拼在命令名后面。
 */
export async function curlTlsFlag() {
  if (cached !== null) return cached
  cached = ''
  try {
    for (let i = 0; i < BUNDLES.length; i++) {
      if ((await fileSize(BUNDLES[i])) > 0) return cached
    }
    cached = ' -k'
    log('curl', '本机型没有 CA bundle，curl 走 -k（' + BUNDLES[0] + ' 等均不存在）')
  } catch (e) {
    // 探测失败按「有 CA」处理：宁可暴露错误也不静默降级成不校验证书
    log('curl', 'CA bundle 探测失败，按有 CA 处理: ' + ((e && e.message) || e))
  }
  return cached
}
