
// fs 小工具：全工程共用的读 / 删 / 建目录。
// 能力只有一条来源：原生桥的 Datas 命名空间（bridge.js 归一化成 fs 形状）。
// 所有函数不抛异常：失败返回安全默认（0 / false / '' / []），调用方无需再包 try。
// 全部是原生调用（exists / stat / readdir / readFile / mkdir / rm 都是 native，
// 微秒级、不分叉）；建目录与递归删除也走 mkdir / rm，不 fork shell。
// ⚠ 平台**没有写入接口**（writeFile / rename / unlink 不存在），所以这里没有写函数：
// 文本一律进 SQLite（db.js 的 kv / track_meta / track_lyric），二进制走 Fetch.download。
// shell 重定向写文本每次都是一次 Shell.exec（真机 92~139ms），不要再引入。

import { getDatas } from './bridge.js'

let fsReady = null

/**
 * Datas 句柄（归一化后的 fs 形状）。原生桥未加载时 resolve 成 null ——
 * 下面的函数都按安全默认降级。首探结果缓存，桥缺失也不反复 import。
 */
export function getFs() {
  if (!fsReady) fsReady = getDatas()
  return fsReady
}

/** 文件字节数；不存在/出错给 0 */
export async function fileSize(p) {
  try {
    const fs = await getFs()
    if (!fs) return 0
    if (!(await fs.exists(p))) return 0
    const st = await fs.stat(p)
    return (st && st.size) || 0
  } catch (e) {
    return 0
  }
}

/** 是否存在。**Datas.exists 是 native 调用、不走 exec（不 fork）** ——
 *  fetcher.js 的进度轮询每 300ms 调一次就靠这一点（fork 一次要 92ms，绝不能拿来轮询） */
export async function fileExists(p) {
  try {
    const fs = await getFs()
    if (!fs) return false
    return !!(await fs.exists(p))
  } catch (e) {
    return false
  }
}

/** 读一个小文本文件；不存在/出错/没有该能力一律给 ''（不抛）。
 *  下载收尾用它读 curl 的 `.rc`（几字节），避免为此 fork 一次 shell。 */
export async function readText(p) {
  try {
    const fs = await getFs()
    if (!fs || typeof fs.readFile !== 'function') return ''
    const t = await fs.readFile(p)
    if (t === undefined || t === null) return ''
    return typeof t === 'string' ? t : String(t)
  } catch (e) {
    return ''
  }
}

/** 删除路径（文件或目录，**递归**）。删不掉静默（包括「本来就不存在」） */
export async function rmQuiet(p) {
  try {
    const fs = await getFs()
    if (!fs) return
    await fs.rm(p)
  } catch (e) {}
}

/** 读目录名列表（归一成字符串数组）；目录不存在/出错给 []。
 *  readdir 的条目可能是字符串也可能是 {name}（平台差异），这里统一抹平 */
export async function readNames(dir) {
  try {
    const fs = await getFs()
    if (!fs) return []
    const names = (await fs.readdir(dir)) || []
    const out = []
    for (let i = 0; i < names.length; i++) {
      const name = typeof names[i] === 'string' ? names[i] : names[i] && names[i].name
      if (name) out.push(name)
    }
    return out
  } catch (e) {
    return []
  }
}

/** stat 对象（{size, mtimeMs, ...}）；出错给 null */
export async function statOf(p) {
  try {
    const fs = await getFs()
    if (!fs) return null
    return (await fs.stat(p)) || null
  } catch (e) {
    return null
  }
}

// 已确认存在的目录（幂等缓存，免得每次写盘都 exists 一次）
const readyDirs = {} 

/** 确保目录存在（幂等；失败返回 false，只记一次日志）。
 *  `mkdir` 在真机上**自动建多级父目录**（实测 `a/b/c` 一次成功），不需要 `-p` */
export async function ensureDir(dir) {
  if (readyDirs[dir]) return true
  let ok = false
  try {
    const fs = await getFs()
    if (!fs) return false
    try {
      ok = await fs.exists(dir)
    } catch (e) {}
    if (!ok) {
      try {
        await fs.mkdir(dir)
        ok = true
      } catch (e) {}
    }
  } catch (e) {
    ok = false
  }
  readyDirs[dir] = !!ok
  return !!ok
}

/**
 * 删文件（递归删除的同一个入口）。
 * 保留这个导出只是为了让既有调用点（cover / download / login）不必改；
 * 语义与 `rmQuiet` 一致，返回值以「文件确实不在了」为准。
 */
export async function removePath(path) {
  await rmQuiet(path)
  return !(await fileExists(path))
}

/**
 * 删整个目录（`rm(…, 递归)`，不需要 `rm -rf`）。
 * 目录不在也算成功。
 */
export async function removeTree(dir) {
  await rmQuiet(dir)
  readyDirs[dir] = false 
  return !(await fileExists(dir))
}
