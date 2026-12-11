// 卡片尺寸口径（唯一来源）：固定尺寸，以 S7（1020×240，1vh = 2.4px）设计稿为基准换算成 vh。
// 首页「正在播放」大卡、首页四张小卡、本地下载三张卡都从这里取宽度 —— 任何机型同一物理比例，
// 不随内容区宽缩放（否则宽屏会把卡压窄、文字空间变小）；一屏露出几张由屏宽自然决定。
//
// 宽度必须内联成 px：平台会把 >100vh 的 **vh 宽度**静默截到 100vh（大卡 186vh 会被截成 100vh）；
// 也不能写百分比 —— percent 基准是 scroller 内容盒，卡片还带 padding/边框/间距，会算过右沿且随机型漂移。
import { vh } from '../core/platform/viewport.js'

// 设计稿（S7）px ÷ 2.4 得 vh
const DESIGN_BIG_VH = 200 // 480px
const DESIGN_CARD_VH = 70.4 // 169px

// 相对设计稿的收窄比例（两卡分开调）
const BIG_SCALE = 0.93
const CARD_SCALE = 0.87

/** 首页「正在播放」大卡宽度（px）：186vh（S7 446px） */
export function bigCardW() {
  return vh(DESIGN_BIG_VH * BIG_SCALE)
}

/** 小卡宽度（px）：61.25vh（S7 147px）；首页四张小卡与本地下载三张卡共用 */
export function smallCardW() {
  return vh(DESIGN_CARD_VH * CARD_SCALE)
}
