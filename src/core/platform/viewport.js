

// 视口几何 —— 页面布局视口的唯一真源（跨机型）。放在 platform 层是因为视口尺寸是平台事实：
// ui/ 的网格计算与 services/player/ 的播放页几何都要用它（分层 R6）。
//
// 机型分档按 **(W, H) 两维**（docs/design/机型屏幕与适配.md §3：宽高比不能做分档依据），
// 当前已知 7 组页面逻辑视口：
//   S7 系      1020×240   X7/P5   960×266    X7 Pro/X8  936×280
//   X3 系       800×254   A6P/S6P  560×170    A7         640×172
//   SpaceX      720×1328（竖屏，另档）
//
// ⚠ 不要读 `$falcon.env.deviceHeight` 当 CSS 视口高：它给的是物理面板尺寸（X3S 是 480），
// 页面实际只有 254 高；按 480 算 vh 会把整套布局放大一倍。
// ⚠ 宽度一律用 px：平台会静默截断 >100vh 的 **vh 宽度**（S7 上 172vh 渲染成 239px），
// 所以可能超过 100vh 的宽度只能给 px；给百分比则会随容器/机型漂移（2026-11-22 X3S 实测：
// 按百分比排的卡片在 800 宽下右沿溢出、末卡被裁）。
// ⚠ 不要把任何 px 宽度写死在页面里（480/736/560 …）：px 不随 vh 缩放，S7 上正好铺满的 480+480
// 在 936×280（内容区 866）上会硬性溢出 94px，在 560×170 上溢出 218px。所有横向 px 由这里按
// 内容区宽推导，页面只消费。

/** S7 基准视口（env 读不到时的兜底） */
export const SCREEN_W = 1020
export const SCREEN_H = 240

/** 左侧导航栏宽度（vh）：全应用统一的 25vh（60px@S7 / 63.5px@X3S） */
export const RAIL_W = 25

/** 横屏两列播放页的最小内容区宽：低于它改「控制区铺满 + 右侧抽屉」。
 *  S7 内容区 960 = 480 控制区 + 480 子面板，恰好是两列设计的原点；X7/P5（894）、X7 Pro（866）
 *  都差一截，走抽屉。 */
const TWO_COL_MIN_C = 960

/** 卡片网格：每张卡最小可接受宽度（vh）与列数上限 */
const CARD_MIN_VH = 76
const CARD_MAX_COLS = 4

let cached = null

/** 调试覆盖：`$falcon.env.custom.debug_override_screen` 里的 `{w, h}` 直接当页面视口。
 *  用途只有一个 —— PC 模拟器（appx）的 `$falcon.env.deviceWidth/Height` 恒为一个内建常量
 *  （实测 800×480，改 env.json / cfg.json 都不动它），导致模拟器上一切按机型算的几何都错档。
 *  模拟器把 `resources/env.json` 的整个内容塞进 `env.custom`，于是可以用这个键把视口「说」给应用。
 *  真机上 custom 里没有这个键 → 整段不生效，走下面的正常逻辑。
 *  顶层即可读（实测：页面模块 import 阶段就能拿到），所以 viewport.js 的模块级常量也吃得到。 */
function debugScreen() {
  try {
    /* global $falcon */
    const c = ($falcon.env || {}).custom || {}
    const d = c.debug_override_screen || c.debugOverrideScreen
    if (!d) return null
    const w = Number(d.w || d.width)
    const h = Number(d.h || d.height)
    // 与 screenSize() 的合理区间一致，防止调试文件写错把布局算崩
    if (w >= 200 && h >= 100) return { w: w, h: h }
  } catch (err) {}
  return null
}

/** 屏幕尺寸（**页面布局视口**）。读不到/不合理退回 1020×240。结果进程内缓存。
 *  优先级：调试覆盖（模拟器）> env 的 screenWidth / screenHeight（**按原顺序，不交换宽高**）
 *  > deviceWidth / deviceHeight（面板尺寸，兜底修正）。旧版 max/min 把竖屏 SpaceX 720×1328
 *  当成 1328×720，vhPx 差 5.5 倍；deviceWidth / deviceHeight 在 X3S 上是面板尺寸（800×480），
 *  只作 screenWidth 缺失时的次选，且横屏机型上宽取大者。 */
export function screenSize() {
  if (cached) return cached
  const dbg = debugScreen()
  if (dbg) {
    cached = dbg
    return cached
  }
  let w = SCREEN_W
  let h = SCREEN_H
  try {
    /* global $falcon */
    const e = $falcon.env || {}
    const sw = Number(e.screenWidth) || 0
    const sh = Number(e.screenHeight) || 0
    const dw = Number(e.deviceWidth || e.width) || 0
    const dh = Number(e.deviceHeight || e.height) || 0
    if (sw > 0 && sh > 0) {
      w = sw
      h = sh
    } else if (dw > 0 && dh > 0) {
      // 面板尺寸兜底：横屏机型取宽者为宽；竖屏条目（两边都 ≥ 600：SpaceX 720×1328）保留原序。
      // X5 的面板是 254×800 + direction 270，短边 254 → 不是竖屏，交换回横屏
      if (dh >= 600 && dw >= 600 && dh > dw) {
        w = dw
        h = dh
      } else {
        w = Math.max(dw, dh)
        h = Math.min(dw, dh)
      }
      // X3S / X5 只报面板 800×480，页面视口却是 800×254（cfg.json 的 yoffset / direction）；
      // 800 宽一族的页面高按 254 封顶（真机实测，见 docs/X3S适配.md §一），更小的 A6P/A7 原值保留
      if (w <= 900 && h > 254) h = 254
    }
  } catch (err) {}
  if (!(w >= 200 && h >= 100)) {
    w = SCREEN_W
    h = SCREEN_H
  }
  cached = { w: w, h: h }
  return cached
}

/** 仅测试用：清掉 screenSize 缓存 */
export function _resetScreenCache() {
  cached = null
}

/**
 * 机型档（按 W、H 两维，不按比例）：
 *   portrait  竖屏（W<H 或 H≥600）：SpaceX 一类，横向布局不可直接复用
 *   small     内容区 < 640 的横屏小屏：A6 Pro / S6 Pro（560×170）、A7（640×172）
 *   wide      其余横屏长条：S7 / X7 / X7 Pro / X3 系
 */
export function tier() {
  const s = screenSize()
  if (s.h >= 600) return 'portrait'
  return contentWidthPx() < 640 ? 'small' : 'wide'
}

/** 1vh 的像素值（S7 2.4 / X3S·X5 2.54 / A6P 1.7） */
export function vhPx() {
  return screenSize().h / 100
}

/** vh 数 → px（**宽度用它，别直接写 vh 宽度**，见文件头） */
export function vh(n) {
  return Math.round((Number(n) || 0) * vhPx())
}

/**
 * 播放页能否走「控制区 + 常驻子面板」两列：内容区 ≥ 960 才行（见 TWO_COL_MIN_C）。
 * 否则改「控制区铺满 + 右侧抽屉」。其余页面的「窄屏」判定也用它（卡片列数等）。
 */
export function isNarrow() {
  return contentWidthPx() < TWO_COL_MIN_C
}

/**
 * 内容区宽度（px）= 视口宽 − 左栏。
 * `railVh` 默认 25（全应用统一的左栏宽）；播放页等自绘布局可传别的值。
 */
export function contentWidthPx(railVh) {
  const rail = vh(railVh === undefined ? RAIL_W : railVh)
  return Math.max(1, screenSize().w - rail)
}

/**
 * 播放页几何（px）—— 控制区 / 子面板 / 抽屉的唯一来源。
 *
 * 两列模式（isNarrow() = false）：控制区与子面板按内容区**铺满**：控制区取 480 为上限
 * （S7 恰好 480/480，与设计稿一致），余下全给子面板；子面板比 480 宽时歌词折行宽、
 * 进度条、定时面板都按 panelW 自适应（它们本来就只吃这个入参）。
 *
 * 抽屉模式（isNarrow() = true）：控制区 = 内容区；左列按封面宽 + 两侧留白算（66.67vh）；
 * 右列 = 控制区 − 左列，封顶 400（真机反馈「空间要聚集在中间」），整组由 .cp 居中；
 * 抽屉宽 = 内容区的 76%（X3 系 736 → 560，与原设计一致），封顶 560、保底 320。
 */
export function playerLayout() {
  const c = contentWidthPx()
  const narrow = isNarrow()
  // 左列 = 封面 63.33vh + 两侧留白 3.33vh；但不超过控制区的 40%（竖屏/极端窄屏上 vh 横向尺寸会爆）
  const leftW = Math.min(vh(66.67), Math.round(c * 0.4))
  if (narrow) {
    // 右列上限与控制行基准按设计稿的 vh 换算（S7 上分别是 400px / 320px = 166.67vh / 133.33vh）：
    // 写死 px 时 A6 Pro 上右列吃满 400 + 左列 113 = 513/518，整组没有居中余量；按 vh 收后才留出空白
    const rightMax = vh(166.67)
    const rightW = Math.max(200, Math.min(rightMax, c - leftW))
    // 抽屉宽 = 内容区 76%，上限按设计稿 560px（S7）= 233.33vh 换算；保底 200px 或内容区 − 48
    const drawerW = Math.max(200, Math.min(vh(233.33), Math.round(c * 0.76)))
    return {
      narrow: true,
      ctrlW: c,
      leftW: leftW,
      rightW: rightW,
      panelW: Math.min(drawerW, Math.max(200, c - 48)),
      // 控制键行按设计稿 320px（S7）= 133.33vh 换算，窄到装不下才跟着收
      controlsW: Math.min(vh(133.33), rightW)
    }
  }
  const ctrlW = Math.min(480, Math.round(c * 0.52))
  return {
    narrow: false,
    ctrlW: ctrlW,
    leftW: leftW,
    rightW: ctrlW - leftW,
    panelW: c - ctrlW,
    controlsW: Math.min(vh(133.33), ctrlW - leftW)
  }
}

/**
 * 卡片网格：按内容区宽度自动选列数（2/3/4），并给出该列数下每张卡的整数 px 宽。
 *
 * 卡宽在设计稿里是固定 vh（PlaylistCard 92.5vh）或百分比（AlbumCard），两者随机型都会失真 ——
 * 固定 vh 排「4 列」在 800 宽上放不下（末卡溢出被裁），百分比又随容器漂移。这里按「每张卡至少
 * CARD_MIN_VH 宽」反推列数，再把剩余宽度均分成整数 px 交给卡片的 widthPx，末列永远不会顶出右沿。
 * S7（1020 宽）给 4 列、X3S/X5（800 宽）给 3 列、A6 Pro（560 宽）给 2 列。
 *
 * @param minCardVh 单张卡**最小可接受**宽度（vh）；小于它就换少一列
 * @param gapVh     卡间距（vh，默认 5）
 * @param padVh     列表左右内边距合计（vh，默认 7：左 6 + 右 1）
 * @param max       列数上限（默认 4；页面「列数」菜单选了值就传它）
 * @returns {cols, cardWpx}
 */
export function fitColumns(minCardVh, gapVh, padVh, max) {
  const px = vhPx()
  const gap = (gapVh === undefined ? 5 : gapVh) * px
  const cap = max || CARD_MAX_COLS
  const minW = (minCardVh === undefined ? CARD_MIN_VH : minCardVh) * px
  const avail = gridAvailPx(padVh)
  let cols = cap
  while (cols > 1) {
    // cols 张卡 + (cols-1) 个间距（末卡的右间距由列表 padding 吃掉）
    if (minW * cols + gap * (cols - 1) <= avail) break
    cols--
  }
  return { cols: cols, cardWpx: cardWidthPx(cols, gapVh, padVh) }
}

/** 网格可用宽（px）= 内容区 − 列表左右内边距 */
function gridAvailPx(padVh) {
  return Math.max(1, contentWidthPx() - (padVh === undefined ? 7 : padVh) * vhPx())
}

/**
 * 指定列数下每张卡的 px 宽（均分剩余宽度）。
 * 用户显式选了列数（如「列数 4」）但屏幕装不下时，卡就变窄 —— 不溢出、不裁切。
 */
export function cardWidthPx(cols, gapVh, padVh) {
  const px = vhPx()
  const n = cols >= 1 && cols <= 4 ? Math.round(cols) : 4
  const gap = (gapVh === undefined ? 5 : gapVh) * px
  return Math.max(1, Math.floor((gridAvailPx(padVh) - gap * (n - 1)) / n))
}
