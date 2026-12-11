

// 播放页几何的转发层。**真源已迁到 core/platform/viewport.js 的 playerLayout()**：
// 控制区 / 左列 / 右列 / 子面板 / 抽屉的 px 宽全部由内容区宽推导，播放页与 ControlPanel 直接消费它。
// 旧版这里有一套按 S7 写死的 PLY / LYRIC 常量与 seekGeometry() / lyricViewPx()（旧单列播放页的几何），
// 与现在的三列布局不符且全仓库无引用，已删除 —— 别再往这里加与 viewport.js 平行的常量。
//
// 本平台**没有元素测量 API**（getBoundingClientRect / offsetLeft / offsetParent 都不保证存在，量不到返回 0），
// 所以「点哪跳哪」这类需要绝对坐标的交互，只能由布局常量反推（进度条的几何在 SeekPanel.vue 内按 panelW 算）。
import { screenSize, vhPx, isNarrow, RAIL_W, vh, playerLayout } from '../../core/platform/viewport.js'

export { screenSize, vhPx, isNarrow, RAIL_W, vh, playerLayout }
