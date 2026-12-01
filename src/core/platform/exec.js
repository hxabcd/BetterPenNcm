

// 命令通道：process.exec 的统一封装 + 分能力探测；新代码需要命令能力（curl / du / stat / ...）
// 时从这里过，不要各自探测。
//
// ⚠ exec 昂贵：一次调用 = 一次 fork（S7 真机实测 92~139ms，宿主进程带着 Skia/QuickJS/字体，
// 页表大、复制更贵）。所以轮询/进度只许 fs.stat / fs.exists（native，零 fork）；
// 写文件不在这里（平台 fs 没有写接口，数据一律进 SQLite，见 db.js）。
//
// 语义：探测失败按「不可用」缓存（false），不会反复探，has() 永不抛；探测在「首次用到该能力」
// 时才发生。run() 是 /bin/sh -c cmd 的封装 —— **exec 不解析命令串，必须显式 /bin/sh -c**；
// 返回 {code, stdout, stderr}，通道不可用返回 null，命令本身非 0 退出也照样 resolve，
// 判断 rc 是调用方的事。

import { log } from '../../core/infra/log.js'

/* 能力表：key → 探测命令（stdout 非空且 rc=0 算可用） */
const PROBES = {
  curl: 'command -v curl',
  du: 'command -v du',
  awk: 'command -v awk',
  stat: 'command -v stat',
  df: 'command -v df',
  ffmpeg: 'command -v ffmpeg'
}

// 各探针统一上限（命令都是常驻二进制、无副作用）
const PROBE_TIMEOUT = 8000 

// process 模块（懒加载；平台可能包一层 default）
let procReady = null 
// 通道来源：'bare' / 'bridge' / null（只给 caps.js 与探针页读）
let procTag = null
// 能力 key → boolean（探测过即缓存；true=可用）
const caps = {} 

/**
 * process 模块句柄。X3S / X5 没有 process 裸模块 → 回退到原生桥 bridgeProc()
 * （内部是 fork + /bin/sh -c，语义与 S7 process.exec 对齐）；S7 行为不变。
 */
function getProc() {
  if (!procReady) procReady = loadProc()
  return procReady
}

async function loadProc() {
  try {
    const m = await import('process')
    const mod = (m && m.default) || m
    if (mod && typeof mod.exec === 'function') {
      procTag = 'bare'
      return mod
    }
  } catch (e) {}
  try {
    const b = await import('./bridge.js')
    const bp = await b.bridgeProc()
    if (bp) procTag = 'bridge'
    return bp
  } catch (e) {
    return null
  }
}

/** 命令通道走的是哪条（'bare' / 'bridge' / null）；会触发一次探测 */
export async function procVia() {
  await getProc()
  return procTag
}

export async function execOk() {
  try {
    const P = await getProc()
    return !!(P && typeof P.exec === 'function')
  } catch (e) {
    return false
  }
}

async function probe(cap) {
  if (caps[cap] !== undefined) return caps[cap]
  // 探测期间/失败一律先记不可用，避免并发重入反复 fork
  caps[cap] = false 
  try {
    if (!(await execOk())) return false
    const P = await getProc()
    const r = await P.exec('/bin/sh', ['-c', PROBES[cap]], { timeout: PROBE_TIMEOUT, maxBuffer: 16384 })
    caps[cap] = !!(r && r.code === 0 && String((r && r.stdout) || '').trim())
    log('exec', '能力 ' + cap + ' 可用=' + caps[cap])
  } catch (e) {
    caps[cap] = false
    log('exec', '能力 ' + cap + ' 探测失败: ' + ((e && e.message) || e))
  }
  return caps[cap]
}

/**
 * 能力是否可用：has('curl') / has('du') / has('awk') / has('stat') / has('df') / has('ffmpeg')。
 * 未知 key 返回 false。**首次调用会等待一次探测**（一次 fork，真机 92~139ms）。
 *
 * ⚠ 数据库**不在**这里：`sqlite3` 有原生模块（`import('sqlite3')`），走 core/platform/db.js，
 *   不要再给它加 CLI 探测 —— 那个通道每次调用都要 fork 一次。
 */
export async function has(cap) {
  if (!PROBES[cap]) return false
  return probe(cap)
}

/**
 * 执行一条 shell 命令。cmd 原样交给 `/bin/sh -c`（**别传裸命令名**，见文件头）。
 * @returns {Promise<{code,stdout,stderr}|null>} 通道不可用 = null；命令失败 = 非 0 code（不是异常）
 */
export async function run(cmd, timeoutMs, maxBuffer) {
  if (!(await execOk())) return null
  const P = await getProc()
  return P.exec('/bin/sh', ['-c', cmd], {
    timeout: timeoutMs || 15000,
    maxBuffer: maxBuffer || 262144
  })
}
