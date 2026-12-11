
// 视口几何自检（不碰设备）：按 docs/design/机型屏幕与适配.md 的 7 组页面逻辑视口，
// 逐档断言 viewport.js 推导出的布局不溢出内容区、播放页两列/抽屉按内容宽分档、卡片网格末列不顶出右沿。
// 用法：node scripts/viewport_selftest.mjs   （全绿退出 0）

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SRC = path.join(ROOT, 'src')
let pass = 0
const fail = []
const ok = (n) => { pass++; console.log('  ✓ ' + n) }
const bad = (n, d) => { fail.push(n + (d ? ' — ' + d : '')); console.log('  ✗ ' + n + (d ? ' — ' + d : '')) }

// 7 组视口（W×H）；X3S 的 env 只给面板 800×480（横），要靠 cfg 的 254 —— 这里按页面逻辑视口喂
const VIEWPORTS = [
  { name: 'X3/X5', w: 800, h: 254 },
  { name: 'S7', w: 1020, h: 240 },
  { name: 'A6P/S6P', w: 560, h: 170 },
  { name: 'X7/P5', w: 960, h: 266 },
  { name: 'X7 Pro/X8', w: 936, h: 280 },
  { name: 'A7', w: 640, h: 172 },
  { name: 'SpaceX', w: 720, h: 1328 }
]

// viewport.js 是无依赖的 ESM，搬进带 type=module 的沙箱即可直接 import
async function stage() {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'bpn-viewport-'))
  fs.writeFileSync(path.join(sandbox, 'package.json'), '{ "type": "module" }\n')
  fs.copyFileSync(path.join(SRC, 'core/platform/viewport.js'), path.join(sandbox, 'viewport.js'))
  const mod = await import(pathToFileURL(path.join(sandbox, 'viewport.js')).href)
  return { mod, cleanup: () => fs.rmSync(sandbox, { recursive: true, force: true }) }
}

async function main() {
  const { mod: vp, cleanup } = await stage()
  try { await run(vp) } finally { cleanup() }
}

async function run(vp) {
  for (const v of VIEWPORTS) {
    // 每档换一次 env；viewport.js 有进程内缓存，走它的测试钩子清掉
    globalThis.$falcon = { env: { screenWidth: v.w, screenHeight: v.h } }
    vp._resetScreenCache()
    const tag = v.name + ' ' + v.w + '×' + v.h

    const s = vp.screenSize()
    if (s.w === v.w && s.h === v.h) ok(tag + ' screenSize 原样返回')
    else bad(tag + ' screenSize', 'got=' + s.w + '×' + s.h)

    if (vp.vhPx() === v.h / 100) ok(tag + ' vhPx = H/100')
    else bad(tag + ' vhPx', String(vp.vhPx()))

    const c = vp.contentWidthPx()
    const rail = vp.vh(25)
    if (c === v.w - rail) ok(tag + ' 内容宽 C=' + c)
    else bad(tag + ' 内容宽', String(c))

    // 竖屏档只验分档与不崩；横向布局在竖屏上本来就不直接复用（文档 §5）
    if (v.h > v.w) {
      if (vp.tier() === 'portrait') ok(tag + ' tier=portrait')
      else bad(tag + ' tier', vp.tier())
      continue
    }

    const lay = vp.playerLayout()
    const ctrlW = lay.narrow ? lay.ctrlW : lay.ctrlW
    const need = lay.narrow ? ctrlW : ctrlW + lay.panelW
    if (need <= c) ok(tag + ' 播放页 ' + (lay.narrow ? '抽屉' : '两列') + ' ctrl=' + lay.ctrlW + ' panel=' + lay.panelW + ' ≤ C=' + c)
    else bad(tag + ' 播放页溢出', 'need=' + need + ' C=' + c + ' ' + JSON.stringify(lay))

    // 左列装得下封面 63.33vh + 留白 3.33vh，且不吞掉右列
    const coverNeed = vp.vh(66.67)
    if (lay.leftW >= Math.min(coverNeed, c * 0.4) - 1) ok(tag + ' 左列 ' + lay.leftW + ' ≥ 封面需求 ' + coverNeed)
    else bad(tag + ' 左列', 'leftW=' + lay.leftW + ' need=' + coverNeed)
    if (lay.rightW >= 200) ok(tag + ' 右列 ' + lay.rightW + ' ≥ 200')
    else bad(tag + ' 右列过窄', String(lay.rightW))
    if (lay.controlsW <= lay.rightW) ok(tag + ' 控制行 ' + lay.controlsW + ' ≤ 右列')
    else bad(tag + ' 控制行', 'controls=' + lay.controlsW + ' right=' + lay.rightW)

    // 抽屉模式：抽屉 + 至少 48px 露条 ≤ C
    if (lay.narrow) {
      if (lay.panelW + 48 <= c) ok(tag + ' 抽屉 ' + lay.panelW + ' + 露条 48 ≤ C')
      else bad(tag + ' 抽屉盖满内容区', 'panelW=' + lay.panelW + ' C=' + c)
    } else {
      if (lay.panelW >= 300) ok(tag + ' 子面板 ' + lay.panelW + ' ≥ 300')
      else bad(tag + ' 子面板过窄', String(lay.panelW))
    }

    // 卡片网格：cols 张 + 间距不超可用宽；S7 仍 4 列
    const g = vp.fitColumns(76, 5, 7, 4)
    const avail = c - vp.vh(7)
    const used = g.cols * g.cardWpx + (g.cols - 1) * vp.vh(5)
    if (used <= avail + 1) ok(tag + ' 网格 ' + g.cols + '×' + g.cardWpx + ' 用 ' + used + ' ≤ ' + avail)
    else bad(tag + ' 网格溢出', 'used=' + used + ' avail=' + avail)
    if (v.w === 1020 && g.cols === 4) ok('S7 网格仍 4 列')
    if (v.w === 800 && g.cols === 3) ok('X3 网格仍 3 列')
    if (v.w <= 640 && g.cols <= 2) ok(tag + ' 小屏网格 ≤ 2 列（' + g.cols + '）')
  }

  // 分档规则本身
  globalThis.$falcon = { env: { screenWidth: 560, screenHeight: 170 } }
  vp._resetScreenCache()
  if (vp.tier() === 'small') ok('560×170 tier=small')
  else bad('tier small', vp.tier())
  globalThis.$falcon = { env: { screenWidth: 960, screenHeight: 266 } }
  vp._resetScreenCache()
  if (vp.isNarrow()) ok('960×266 isNarrow=true（内容区 894 < 960）')
  else bad('960×266 isNarrow', 'false')
  globalThis.$falcon = { env: { screenWidth: 1020, screenHeight: 240 } }
  vp._resetScreenCache()
  if (!vp.isNarrow()) ok('1020×240 isNarrow=false')
  else bad('1020×240 isNarrow', 'true')
  // env 读不到 → 兜底 1020×240
  globalThis.$falcon = {}
  vp._resetScreenCache()
  const f = vp.screenSize()
  if (f.w === 1020 && f.h === 240) ok('env 缺失兜底 1020×240')
  else bad('env 缺失兜底', JSON.stringify(f))
  globalThis.$falcon = { env: { screenWidth: 0, screenHeight: 0 } }
  vp._resetScreenCache()
  const z = vp.screenSize()
  if (z.w === 1020 && z.h === 240) ok('env 0×0 兜底 1020×240')
  else bad('env 0×0 兜底', JSON.stringify(z))
  // X3S：env 只有面板 800×480 → 页面视口 800×254（不是 480）
  globalThis.$falcon = { env: { deviceWidth: 800, deviceHeight: 480 } }
  vp._resetScreenCache()
  const x = vp.screenSize()
  if (x.w === 800 && x.h === 254) ok('X3S 面板 800×480 → 页面 800×254')
  else bad('X3S 面板兜底', JSON.stringify(x))
  // X5：面板 254×800 + direction 270 → 横屏 800×254
  globalThis.$falcon = { env: { deviceWidth: 254, deviceHeight: 800 } }
  vp._resetScreenCache()
  const x5 = vp.screenSize()
  if (x5.w === 800 && x5.h === 254) ok('X5 面板 254×800 → 页面 800×254')
  else bad('X5 面板兜底', JSON.stringify(x5))
  // A6P 若只报面板 560×170 → 原值保留（不会被 254 封顶改掉）
  globalThis.$falcon = { env: { deviceWidth: 560, deviceHeight: 170 } }
  vp._resetScreenCache()
  const a = vp.screenSize()
  if (a.w === 560 && a.h === 170) ok('A6P 面板 560×170 → 页面 560×170')
  else bad('A6P 面板兜底', JSON.stringify(a))

  // ---- 调试覆盖 custom.debug_override_screen（模拟器用）----
  // 模拟器 env 恒为 800×480；覆盖后应按 debug 值算，且优先级高于 env
  globalThis.$falcon = {
    env: { deviceWidth: 800, deviceHeight: 480, custom: { debug_override_screen: { w: 1020, h: 240 } } }
  }
  vp._resetScreenCache()
  const dg = vp.screenSize()
  if (dg.w === 1020 && dg.h === 240) ok('debug 覆盖优先于 env（800×480 环境 → 1020×240）')
  else bad('debug 覆盖', JSON.stringify(dg))
  // 覆盖值要能带动整条几何链（不只是 screenSize）
  if (vp.vhPx() === 2.4) ok('debug 覆盖后 vhPx = 2.4')
  else bad('debug 覆盖 vhPx', String(vp.vhPx()))
  if (vp.contentWidthPx() === 960) ok('debug 覆盖后 内容区 C = 960')
  else bad('debug 覆盖 C', String(vp.contentWidthPx()))
  if (!vp.isNarrow()) ok('debug 覆盖后 isNarrow = false（S7 档）')
  else bad('debug 覆盖 isNarrow', 'true')
  // width/height 别名与非法值
  globalThis.$falcon = {
    env: { deviceWidth: 800, deviceHeight: 480, custom: { debug_override_screen: { width: 560, height: 170 } } }
  }
  vp._resetScreenCache()
  const al = vp.screenSize()
  if (al.w === 560 && al.h === 170) ok('debug 覆盖接受 width/height 别名')
  else bad('debug 覆盖别名', JSON.stringify(al))
  globalThis.$falcon = {
    env: { deviceWidth: 800, deviceHeight: 480, custom: { debug_override_screen: { w: 0, h: 0 } } }
  }
  vp._resetScreenCache()
  const inv = vp.screenSize()
  if (inv.w === 800 && inv.h === 254) ok('debug 覆盖非法值 → 忽略，回落 env 推导')
  else bad('debug 覆盖非法值', JSON.stringify(inv))
  // 真机上 custom 里没有这个键 → 行为与改动前完全一致
  globalThis.$falcon = { env: { screenWidth: 1020, screenHeight: 240, custom: { theme: 'x' } } }
  vp._resetScreenCache()
  const nocustom = vp.screenSize()
  if (nocustom.w === 1020 && nocustom.h === 240) ok('custom 无该键 → 走原有 env 逻辑')
  else bad('custom 无该键', JSON.stringify(nocustom))

  console.log('')
  if (fail.length) {
    console.log('✗ viewport 自检失败 ' + fail.length + ' 项：')
    for (const f2 of fail) console.log('   - ' + f2)
    process.exit(1)
  }
  console.log('✓ viewport 自检通过（' + pass + ' 项）')
}

main().catch((e) => { console.error(e); process.exit(2) })
