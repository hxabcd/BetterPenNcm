<template>
  <div class="skp">
    <!-- 顶栏：左「进度控制」点击 = 返回上一个子面板（emit close）；右「定时播放」= emit timer。
         两个点击区各自挂 handler：平台没有 stopPropagation，互斥点击区不能挂共同父节点上 -->
    <div class="skp-bar">
      <div class="skp-head" @click="onClose">
        <text class="skp-title">进度控制</text>
      </div>
      <div class="skp-gap"></div>
      <div class="skp-timer" @click="onTimer">
        <image class="skp-timer-ico" :src="ICON.timer" />
        <text class="skp-timer-t">定时播放</text>
      </div>
    </div>

    <!-- 内容区：padding 12；时间行 64 + 间距 10 + 进度条行 28 + 间距 10 + 4 键行 56 = 168 -->
    <div class="skp-body">
      <!-- 时间行：拖动中显示拖动位置，否则显示真实进度 -->
      <div class="skp-time">
        <text class="skp-time-num">{{ posText }}</text>
        <text class="skp-time-slash">/</text>
        <text class="skp-time-num">{{ durText }}</text>
      </div>

      <!-- 进度条行：外框 456×28（上下 padding 4）→ 可拖线 456×20。
           触摸事件挂在可拖线上：按下只记起点、不跳；移动按两点 x 差算比例（见 onDown / onMove） -->
      <div class="skp-prog">
        <div
          class="skp-line"
          @touchstart="onDown"
          @touchmove="onMove"
          @touchend="onUp"
          @touchcancel="onUp"
        >
          <div class="skp-groove"></div>
          <div class="skp-fill" :style="fillStyle"></div>
          <div class="skp-knob" :style="knobStyle"></div>
        </div>
      </div>

      <!-- ±秒键：拖动之外的另一条定位通道。夹紧 0..duration 由本组件做；无时长（duration 为 0）不发 -->
      <div class="skp-keys">
        <div class="skp-key" @click="jump(-30000)">
          <text class="skp-key-t">-30s</text>
        </div>
        <div class="skp-key" @click="jump(-5000)">
          <text class="skp-key-t">-5s</text>
        </div>
        <div class="skp-key" @click="jump(5000)">
          <text class="skp-key-t">+5s</text>
        </div>
        <div class="skp-keylast" @click="jump(30000)">
          <text class="skp-key-t">+30s</text>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
/**
 * 拖动只认「两点 x 之差」的原因：触摸坐标字段因固件而异（core/platform/touch.js 实测：本固件
 * pageX 是相对触发节点的坐标，screenX 才是屏幕绝对的，同一触摸两者恒差 42px）。所以本组件不做
 * 点哪跳哪：按下只记起点、不跳，移动时按 (x − 起点x) / trackW 折算比例 —— 只要按下与移动取到
 * 同一字段，坐标原点在哪都会相互抵消，无需知道进度条在屏幕上的绝对起点。
 *
 * 组件自己不上底色/圆角：480×240 的深底与左侧圆角由播放页的子面板容器给。
 * 主题色运行时可换，只能内联（平台样式只认单类名选择器）。
 *
 * 页面可能挂两遍：本面板没有 mounted 副作用（不订阅播放器、不拉数据，st 全部由父级传入），
 * 重复挂载天然幂等。
 */
import { touchAxis } from '../../core/platform/touch.js'
import { fmtDur } from '../../core/infra/format.js'
import { accentMixin } from '../../ui/mixins/accent.js'
import { ICON } from '../../assets/icons.js'
import { vh } from '../../core/platform/viewport.js'

/* 可拖线宽 = 面板宽 − 内容区左右 padding（.skp-body 的 5vh × 2，按机型换算）。拖动比例、填充宽、手柄位置都用它做 px 反推
   （fillStyle / knobStyle / onMove），样式侧统一写 100%（.skp-body 已扣 padding），两者等价 */
const BODY_PAD = vh(10)

/* 拖动看门狗(ms)：部分固件不发 touchend（LyricBoard.vue 同样 60s 兜底）。拖动状态不复位的话
   进度显示会冻在拖到的位置、不再跟歌走 —— 超时按一次「松手」收尾。60s 足够长，正常操作打不断 */
const WATCHDOG_MS = 60000

export default {
  name: 'SeekPanel',
  /* 主题色只用在内联样式里（平台样式只认单类名选择器，运行时换色只能内联） */
  mixins: [accentMixin], 
  props: {
    /** player.state() 快照（positionMs / durationMs / cur / status 等） */
    st: { type: Object, default: function () { return {} } },
    /** 所在面板宽度（px）：可拖线的几何基准，见 BODY_PAD */
    panelW: { type: Number, default: 480 }
  },
  data() {
    return {
      ICON: ICON,
      /* 拖动比例 0~1；-1 = 未在拖动（不能拿 0 当哨兵 —— 0 是合法播放位置） */
      dragPct: -1
    }
  },
  computed: {
    /** 可拖线宽（px）：面板宽扣掉内容区 padding，与样式里的 100% 等效 */
    trackW() {
      return Math.max(1, (Number(this.panelW) || 480) - BODY_PAD)
    },

    /** 总时长 ms（0 = 无曲目 / 时长未知） */
    durMs() {
      const d = Number(this.st.durationMs) || 0
      return d > 0 ? d : 0
    },
    /** 真实播放进度 0~1（无时长按 0） */
    pct() {
      const d = this.durMs
      if (!d) return 0
      const p = (Number(this.st.positionMs) || 0) / d
      return p < 0 ? 0 : p > 1 ? 1 : p
    },

    /** 显示用进度：拖动中显示拖动位置，否则跟播放器 */
    shownPct() {
      return this.dragPct >= 0 ? this.dragPct : this.pct
    },
    /** 已播时间：拖动中显示拖动位置 */
    posText() {
      const d = this.durMs
      if (!d) return fmtDur(0)
      return fmtDur(this.dragPct >= 0 ? this.dragPct * d : this.st.positionMs)
    },
    durText() {
      return fmtDur(this.durMs)
    },

    /** 已播部分：宽度用 px 反推（百分比宽度在本渲染器不可靠），底色走主题色 */
    fillStyle() {
      return {
        width: Math.round(this.trackW * this.shownPct) + 'px',
        backgroundColor: this.accent.c
      }
    },
    /** 手柄位置：left 用 px；左右各探出半个手柄，靠样式里的负 margin 居中（已实测可用） */
    knobStyle() {
      return { left: Math.round(this.trackW * this.shownPct) + 'px' }
    }
  },
  methods: {
    onClose() {
      this.$emit('close')
    },
    onTimer() {
      this.$emit('timer')
    },
    /**
     * 相对当前位置跳 deltaMs。夹紧到 0..duration（把「超出范围的意图」落成端点，而不是拒发）；
     * duration 为 0 = 没有可定位的曲目，直接不发（避免把无效 seek 丢给页面）。
     */
    jump(deltaMs) {
      const d = this.durMs
      if (!d) return
      let pos = (Number(this.st.positionMs) || 0) + deltaMs
      if (pos < 0) pos = 0
      if (pos > d) pos = d
      this.$emit('seek', pos)
    },

    onDown(e) {
      const x = touchAxis(e, 'x')
      // 取不到坐标就当没按，别让进度条莫名跳走
      if (!isFinite(x)) return 
      if (!this.durMs) return 
      this._sx = x
      // 从当前进度起拖：按下时不跳
      this._sp = this.pct 
      this.dragPct = this.pct

      this.clearWatchdog()
      const self = this
      this._wd = setTimeout(function () {
        self.onUp()
      }, WATCHDOG_MS)
    },
    onMove(e) {
      if (this.dragPct < 0) return
      const x = touchAxis(e, 'x')
      if (!isFinite(x)) return
      let p = this._sp + (x - this._sx) / this.trackW
      if (p < 0) p = 0
      if (p > 1) p = 1
      this.dragPct = p
    },
    onUp() {
      this.clearWatchdog()
      if (this.dragPct < 0) return
      const p = this.dragPct
      // 先复位再发 seek：一次拖动只发一次
      this.dragPct = -1 
      const d = this.durMs
      // 拖的过程中时长丢了（换曲 / 停播）→ 不发明知无效的跳转
      if (!d) return 
      // 页面负责再夹紧 0..duration
      this.$emit('seek', Math.round(p * d)) 
    },
    clearWatchdog() {
      if (this._wd) {
        clearTimeout(this._wd)
        this._wd = null
      }
    }
  },
  beforeDestroy() {
    // 组件随子面板 v-if 卸载：别让看门狗在已销毁的实例上继续跑
    this.clearWatchdog()
  }
}
</script>

<style lang="less" scoped>
@import '../../styles/common.less';

/* 根节点铺满 480×240 子面板；底色与左侧圆角由父级容器给，这里不上底 */
.skp {
  width: 100%;
  height: 100%;
  flex-direction: column;
}

/* 顶栏 20vh（S7 48px）：底边 1px 分割线；左标题可点、右定时播放入口。
   纵向全部用 vh：旧值写死 px（48/64/28/56…合计 240），在 170/172 高的机型上 ±秒键行整个被裁 */
.skp-bar {
  width: 100%;
  height: 20vh;
  flex: none;
  flex-direction: row;
  align-items: center;
  padding-left: 5vh;
  padding-right: 5vh;
  border-bottom-width: 1px;
  border-bottom-style: solid;
  border-bottom-color: @line;
}

.skp-head {
  flex: none;
  flex-direction: row;
  align-items: center;
}
.skp-title {
  font-size: 10vh;
  font-weight: bold;
  color: @text;
}

/* 撑开：把「定时播放」推到右端（比 space-between 更保险，同 PageTopbar 的 fill 做法） */
.skp-gap {
  flex: 1;
}
.skp-timer {
  flex: none;
  flex-direction: row;
  align-items: center;
  padding: 2.5vh;
}
.skp-timer-ico {
  width: 10vh;
  height: 10vh;
}
.skp-timer-t {
  font-size: 8.33vh;
  color: @text;
  margin-left: 1.67vh;
}

/* 内容区：上下左右 5vh（S7 12px） */
.skp-body {
  width: 100%;
  flex: 1;
  flex-direction: column;
  padding: 5vh;
}
/* 时间行 26.67vh（S7 64px）：字号 16.67vh 粗体白 / 灰斜杠，水平居中，斜杠两侧各 3.33vh */
.skp-time {
  width: 100%; 
  height: 26.67vh;
  flex: none;
  flex-direction: row;
  align-items: center;
  justify-content: center;
}
.skp-time-num {
  font-size: 16.67vh;
  font-weight: bold;
  color: @text;
}
.skp-time-slash {
  font-size: 16.67vh;
  color: @text-2;
  margin-left: 3.33vh;
  margin-right: 3.33vh;
}

/* 进度条行 11.67vh（S7 28px）：上下 padding 1.67vh → 可拖线 8.33vh */
.skp-prog {
  width: 100%; 
  height: 11.67vh;
  flex: none;
  flex-direction: column;
  padding-top: 1.67vh;
  padding-bottom: 1.67vh;
  margin-top: 4.17vh;
}

/* 可拖线：宽度跟随 .skp-body 内容宽（= 面板宽 − 2×5vh），与 JS 的 trackW 等价；8.33vh 高 = 手柄直径 */
.skp-line {
  width: 100%; 
  height: 8.33vh;
  flex: none;
  position: relative;
}

/* 进度槽：3.33vh 高、圆角 1.67vh，在线里垂直居中（top 2.5vh） */
.skp-groove {
  position: absolute;
  left: 0;
  right: 0;
  top: 2.5vh;
  height: 3.33vh;
  border-radius: 1.67vh;
  background-color: @track-bg;
}

/* 已播部分：宽度由 fillStyle 给 px；底色书面值 @accent，运行时由内联样式覆盖成主题色 */
.skp-fill {
  position: absolute;
  left: 0;
  top: 2.5vh;
  height: 3.33vh;
  border-radius: 1.67vh;
  background-color: @accent;
}

/* 手柄 8.33vh 白圆：压线居中靠负 margin（负的绝对偏移会被当成 0，负 margin 已实测可用） */
.skp-knob {
  position: absolute;
  top: 0;
  width: 8.33vh;
  height: 8.33vh;
  margin-left: -4.17vh;
  border-radius: 4.17vh;
  background-color: @text;
}

/* 4 键行 23.33vh（S7 56px）；间距用 margin 不用 gap —— 本渲染器对 flex gap 无把握 */
.skp-keys {
  width: 100%; 
  height: 23.33vh;
  flex: none;
  flex-direction: row;
  margin-top: 4.17vh;
}

/* 四个键等分整行：flex:1 + 统一右间距 4.17vh，末键不留 margin（平台不支持 :last-child） */
.skp-key {
  flex: 1;
  height: 23.33vh;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  border-radius: 4.17vh;
  background-color: @card-bg;
  margin-right: 4.17vh;
}
.skp-keylast {
  flex: 1;
  height: 23.33vh;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  border-radius: 4.17vh;
  background-color: @card-bg;
}
.skp-key-t {
  font-size: 10vh;
  color: @text;
}
</style>
