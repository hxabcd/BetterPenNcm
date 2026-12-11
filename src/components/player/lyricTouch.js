// 歌词面板的触摸交互：拖动 / 松手惯性 / 单击与双击判定 / 缺 touchend 的看门狗。
// 与「窗口化排版」分开：这边只管指针状态机，行盒与窗口计算留在 LyricBoard。
// 依赖宿主组件提供的 topOff / geo / syncWindow / stopAnim / locked / dblTap / rowTop / rowsAll。
// 平台事实：rAF 不调度 → 用 lyricClock 的 scheduleFrame（定时器驱动）；触摸坐标字段因固件而异 → touchAxis。

import { touchAxis } from '../../core/platform/touch.js'
import { log } from '../../core/infra/log.js'
import { scheduleFrame, cancelFrame, FRAME_MS } from './lyricClock.js'

// 拖动看门狗：部分固件不发 touchend，拖动状态不复位会让自动跟歌永久失效（60s 足够长，正常操作打不断）
const WATCHDOG_MS = 60000
const INERTIA_MIN = 0.04
const INERTIA_FRICTION = 0.94
const TAP_SLOP = 6
const TAP_MAX_MS = 400
const DBL_MS = 600
const DBL_SLOP = 12

export const lyricTouchMixin = {
  data() {
    return {
      // 是否正在拖动。模板不读它，但 watch(active) / snapToCurrent / relayoutAfterRows 都要判它
      dragging: false
    }
  },
  created() {
    this._dragRaf = 0
    this._inertia = false
    this._inertiaRaf = 0
    this._speed = 0
    this._lastY = 0
    this._lastMoveAt = 0
  },
  beforeDestroy() {
    this.resetTouchState()
  },
  methods: {
    applyDrag(y) {
      const g = this.geo
      let v = this._startOff + (y - this._startY)
      if (v > g.max) v = g.max
      if (v < g.min) v = g.min
      if (Math.abs(v - this.topOff) < 0.05) return
      this.topOff = v
      this.syncWindow(v, v)
    },
    dragFrame() {
      this._dragRaf = 0
      if (!this.dragging) return
      this.applyDrag(this._lastY)
    },
    inertiaFrame() {
      if (!this._inertia) {
        this._inertiaRaf = 0
        return
      }
      const now = Date.now()
      let dt = now - (this._inertiaAt || now)
      if (dt > 40) dt = 40
      if (dt <= 0) dt = 16
      this._inertiaAt = now
      this._speed *= Math.pow(INERTIA_FRICTION, dt / 16)
      const g = this.geo
      let v = this.topOff + this._speed * dt
      if (v >= g.max) {
        v = g.max
        this._speed = 0
      }
      if (v <= g.min) {
        v = g.min
        this._speed = 0
      }
      this.topOff = v
      this.syncWindow(v, v)
      if (Math.abs(this._speed) < INERTIA_MIN) {
        this._inertia = false
        this._inertiaRaf = 0
            return
      }
      const self = this
      this._inertiaRaf = scheduleFrame(function () {
        self.inertiaFrame()
      })
    },
    resetTouchState() {
      if (this._dragRaf) cancelFrame(this._dragRaf)
      if (this._inertiaRaf) cancelFrame(this._inertiaRaf)
      if (this._wd) clearTimeout(this._wd)
      this._dragRaf = 0
      this._inertiaRaf = 0
      this._inertia = false
      this._wd = null
      this.dragging = false
      this._speed = 0

      // 注意不清 _lastTap：双击的第二次按下要保留第一次抬起的信息
    },
    onDown(e) {
      const y = touchAxis(e, 'y')
      if (!isFinite(y)) return
      this.logRawOnce(e)
      this.stopAnim() 
      this.resetTouchState()
      this._startY = y
      this._lastY = y
      this._startOff = this.topOff
      this._moved = 0
      this._downT = Date.now()
      this._lastMoveAt = this._downT
      if (this.locked) return
      this.dragging = true
      const self = this
      this._wd = setTimeout(function () {
        self.onUp()
      }, WATCHDOG_MS)
    },
    onMove(e) {
      const y = touchAxis(e, 'y')
      if (!isFinite(y)) return
      const d = Math.abs(y - this._startY)
      if (d > this._moved) this._moved = d
      if (this.locked || !this.dragging) return
      const now = Date.now()
      const dt = now - this._lastMoveAt
      if (dt > 0) this._speed = (y - this._lastY) / dt
      this._lastY = y
      this._lastMoveAt = now
      if (!this._dragRaf) {
        const self = this
        this._dragRaf = scheduleFrame(function () {
          self.dragFrame()
        })
      }
    },
    onUp(e) {
      if (this.locked) {
        const dl = Date.now() - this._downT
        if (this._moved <= TAP_SLOP && dl <= TAP_MAX_MS) this.onTap(e)
        else this._lastTap = null
        return
      }
      if (!this.dragging) return
      const y = touchAxis(e, 'y')
      if (isFinite(y)) this.applyDrag(y)
      this.dragging = false
      if (this._dragRaf) {
        cancelFrame(this._dragRaf)
        this._dragRaf = 0
      }
      if (this._wd) {
        clearTimeout(this._wd)
        this._wd = null
      }
      const dt = Date.now() - this._downT
      if (this._moved <= TAP_SLOP && dt <= TAP_MAX_MS) {
        this.onTap(e)
        return
      }

      if (Math.abs(this._speed) > INERTIA_MIN) {
        this._inertia = true
        this._inertiaAt = Date.now()
            const self = this
        this._inertiaRaf = scheduleFrame(function () {
          self.inertiaFrame()
        })
      } else {
        this._speed = 0
      }
    },
    onTap(e) {
      if (!this.dblTap) return
      const y = touchAxis(e, 'y')
      const yy = isFinite(y) ? y : this._startY
      const now = Date.now()
      const last = this._lastTap
      this._lastTap = { t: now, y: yy }
      if (!last || !isFinite(yy)) return
      if (now - last.t > DBL_MS) return
      if (!isFinite(last.y) || Math.abs(yy - last.y) > DBL_SLOP) return
      this._lastTap = null
      const idx = this.lineAtY(yy)
      log('lyric', '双击歌词 y=' + Math.round(yy) + ' off=' + Math.round(this.topOff) +
        ' 行数=' + this.lines.length + ' 渲染=' + this.rowsView.length +
        ' act=' + this.active + ' -> idx=' + idx)
      if (idx >= 0) this.$emit('seekline', idx)
    },
    lineAtY(yPx) {
      const rows = this.rowsAll
      const n = rows.length
      if (!n || !isFinite(yPx)) return -1
      const t = yPx - this.topOff
      if (t < 0) return -1
      for (let k = 0; k < n; k++) {
        const top = this.rowTop(k)
        if (t < top) return -1
        if (t < top + rows[k].h) return rows[k].i
      }
      return -1
    },
    logRawOnce(e) {
      if (this._rawLogged) return
      this._rawLogged = true
      const pick = function (o) {
        if (!o) return '-'
        return [o.pageY, o.clientY, o.screenY, o.y].join('/')
      }
      const list = e && (e.changedTouches || e.touches || e.targetTouches)
      const t = (list && (list[0] || list)) || e || {}
      log('lyric', '坐标字段 pageY/clientY/screenY/y = ' + pick(t) +
        ' off=' + Math.round(this.topOff))
    }
  }
}