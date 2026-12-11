<template>
  <page-shell :rail="rail" @rail="onRail">
    <page-topbar title="下载队列" :sub="sub" />
    <scroller class="dlq-list">
      <!-- 进行中始终只有一条；取消入口是行右侧按钮，单击即取消、不确认（整行不是命中区） -->
      <div class="dlq-row" v-if="tasks.active">
        <image class="dlq-ico" :src="ICON.download" />
        <text class="dlq-nm">{{ tasks.active.name || ('歌曲 ' + tasks.active.id) }}</text>
        <text class="dlq-st" :style="stStyle">{{ activeText(tasks.active) }}</text>
        <div class="dlq-x" @click="onCancel(tasks.active)">
          <image class="dlq-x-ico" :src="ICON.stop" />
        </div>
      </div>

      <!-- 排队中按 WAIT_PAGE 分片：一次多选几百首下载时队列会很长 -->
      <div class="dlq-row" v-for="t in waiting" :key="'w' + t.id">
        <image class="dlq-ico" :src="ICON.seek" />
        <text class="dlq-nm">{{ t.name || ('歌曲 ' + t.id) }}</text>
        <text class="dlq-st" :style="stStyle">排队中</text>
        <div class="dlq-x" @click="onCancel(t)">
          <image class="dlq-x-ico" :src="ICON.stop" />
        </div>
      </div>
      <div class="dlq-more" v-if="waitingMore" @click="loadMoreWaiting">
        <text class="dlq-more-t" :style="{ color: accent.light }">{{ moreLabel(waitingMore, '个') }}</text>
      </div>

      <!-- 已完成（成功/失败/取消）没有取消按钮，但保留同宽空位 .dlq-xgap，三个分组的状态列才对得齐。
           已完成的任务**只展示一次**：离开本页时 ackFinished() 清掉 -->
      <div class="dlq-row" v-for="t in finished" :key="'f' + t.id + '-' + t.at">
        <image class="dlq-ico" :src="stateIcon(t.state)" />
        <text class="dlq-nm">{{ t.name || ('歌曲 ' + t.id) }}</text>
        <text class="dlq-st" :style="stateStyle(t.state)">{{ stateText(t) }}</text>
        <div class="dlq-xgap"></div>
      </div>
      <div class="dlq-more" v-if="finishedMore" @click="loadMoreFinished">
        <text class="dlq-more-t" :style="{ color: accent.light }">{{ moreLabel(finishedMore, '条') }}</text>
      </div>
      <empty-hint v-if="empty" :text="emptyText" />
    </scroller>
    <hint-toast :text="toast" />
  </page-shell>
</template>

<script>
/* 数据来自 download.js 的 dlTasks()：只含 counted 项（用户下载通道的任务）；
   播放时的后台缓存不算任务，不在这里出现。
   取消后 .part 与元数据保留（重新下载会续传），已完成的任务不受影响；
   没打开过本页的话「已完成」会一直留着（下载页左栏队列键浅红高亮 = 有结果没看）。 */
import PageShell from '../../components/PageShell.vue'
import PageTopbar from '../../components/PageTopbar.vue'
import EmptyHint from '../../components/EmptyHint.vue'
import HintToast from '../../components/HintToast.vue'
import { ICON, railBack, railBtn } from '../../ui/rail.js'
import { dlTasks, ackFinished, cancelTask, cancelDownload, dlApi } from '../../services/player/download.js'
import { bindDl } from '../../ui/mixins/dlsub.js'
import { log } from '../../core/infra/log.js'
import { accentMixin } from '../../ui/mixins/accent.js'
import { TOK } from '../../ui/tokens.js'
import { toastMixin } from '../../ui/mixins/toast.js'
import { armMixin } from '../../ui/mixins/arm.js'
import { pageFrameMixin } from '../../ui/mixins/frame.js'
import { moreText } from '../../ui/paging.js'
import { contentWidthPx, vh } from '../../core/platform/viewport.js'

const EMPTY = { active: null, waiting: [], finished: [] }
// 排队中首屏 + 每次展开（与进行中/已完成合计控制在平台 ≤50 行内）
const WAIT_PAGE = 30 
// 已完成首屏 + 每次展开
const FIN_PAGE = 10 

export default {
  name: 'dlqueue',
  mixins: [accentMixin, toastMixin, armMixin, pageFrameMixin],
  components: { 'page-shell': PageShell, 'page-topbar': PageTopbar, 'hint-toast': HintToast, 'empty-hint': EmptyHint },
  data() {
    return {
      ICON: ICON,
      tasks: EMPTY,
      // 排队列表的渲染分片（一次多选几百首时 waiting 可能几百条）
      waitShown: WAIT_PAGE, 
      // 已完成列表的渲染分片（内存上限 50 条，一次全铺 + 排队页会超预算）
      finShown: FIN_PAGE 
    }
  },
  computed: {
    sub() {
      // 「取消全部」的待确认提示只能靠这条常显副题撑住（toast 两秒就没了）
      if (this.isArmed('stopall')) return this.armRailText('取消', this.cancelable)
      const a = this.tasks.active ? 1 : 0
      const w = this.tasks.waiting.length
      const f = this.tasks.finished.length
      if (!a && !w && !f) return ''
      const parts = []
      if (a) parts.push('下载中 1')
      if (w) parts.push('排队 ' + w)
      if (f) parts.push('已完成 ' + f)
      return parts.join(' · ')
    },
    empty() {
      return !this.tasks.active && !this.tasks.waiting.length && !this.tasks.finished.length
    },

    /** 排队中只渲染前 waitShown 条（sub 仍报整队数量） */
    waiting() {
      return this.tasks.waiting.slice(0, this.waitShown)
    },
    waitingMore() {
      return Math.max(0, this.tasks.waiting.length - this.waiting.length)
    },
    finished() {
      return this.tasks.finished.slice(0, this.finShown)
    },
    finishedMore() {
      return Math.max(0, this.tasks.finished.length - this.finished.length)
    },
    emptyText() {
      return '无下载任务'
    },

    /** 「取消全部」的作用范围：进行中 + 排队中（已完成的不再是任务） */
    cancelable() {
      return (this.tasks.active ? 1 : 0) + this.tasks.waiting.length
    },

    /* 左栏「取消全部」键：未按下是深色键底、按下是实心固定红（TOK.danger）—— 两种底都用白版图标。
       行内取消按钮没有待确认态（单击即取消），同样是白版 ICON.stop + 次级面底。 */

    /* 状态列宽（px）：设计 165vh ≈ 内容区 41%，但 >100vh 的 vh 宽度会被平台截到 100vh（S7 396 → 240，
       失败原因看不全）。按内容区宽反推、封顶 165vh：S7 394 / X3 302 / A6 Pro 212 */
    stW() {
      return Math.round(Math.min(vh(165), contentWidthPx() * 0.41)) + 'px'
    },

    /* 进行中 / 排队中的状态列（无状态色） */
    stStyle() {
      return { width: this.stW }
    },
    rail() {
      return [
        railBack(),
        railBtn('stopall', ICON.stop, false, '', this.isArmed('stopall'), !this.cancelable)
      ]
    }
  },
  mounted() {
    this._dead = false
    const self = this
    // 下载活动订阅（可见性门控；回调体是整页刷新，门控收益最大）
    this._dlOff = bindDl(this, dlApi, function () {
      self.refresh()
    })
    log('dlqueue', '下载队列页挂载')
  },
  beforeDestroy() {
    // armed / toast 的计时器由 ui/arm.js、ui/toast.js 的 beforeDestroy 自动清
    this._dead = true
    if (this._dlOff) this._dlOff()
    this._dlOff = null
    // 已完成的任务「展示一次后出列」：本页已展示过 → 离开时出列
    ackFinished()
  },
  methods: {
    /** 「加载更多」文案（import 的 helper 模板里不能裸调，走 methods 暴露） */
    moreLabel(n, unit) {
      return moreText(n, unit)
    },
    loadMoreWaiting() {
      if (!this.waitingMore) return
      this.waitShown = Math.min(this.waitShown + 20, this.tasks.waiting.length)
    },
    loadMoreFinished() {
      if (!this.finishedMore) return
      this.finShown = Math.min(this.finShown + FIN_PAGE, this.tasks.finished.length)
    },

    /** 重读队列快照；签名判重：活动快照 ~400ms 一发，不判重就是持续重渲染 */
    refresh() {
      const t = dlTasks()
      const a = t.active
      const sig = (a ? a.id + ':' + a.pct + ':' + (a.stopping ? 1 : 0) : '') + '|' +
        t.waiting.length + '|' + t.finished.length +
        '|' + (t.finished.length ? t.finished[0].id + ':' + t.finished[0].at : '')
      if (sig === this._sig) return
      this._sig = sig
      // 新的一轮下载会话开始：排队列表的展开进度复位（否则上一轮展开到几百条会带进来）
      const wasActive = this.tasks.active
      this.tasks = t
      if (t.active && !wasActive) this.waitShown = WAIT_PAGE
      // 队列空了：「取消全部」失去目标，待确认态不要悬在左栏上（键此刻也已置灰）
      if (!t.active && !t.waiting.length && this.isArmed('stopall')) this.disarm()
    },
    activeText(t) {
      if (t.stopping) return '正在停止…'
      return t.pct ? t.pct + '%' : '下载中'
    },
    stateIcon(st) {
      if (st === 'done') return ICON.ok
      if (st === 'failed') return ICON.fail
      return ICON.cancel
    },
    stateText(t) {
      if (t.state === 'done') return '已完成'
      if (t.state === 'failed') return '失败' + (t.error ? '：' + t.error : '')
      return '已取消'
    },

    /** 状态文字颜色 + 列宽（内联 style —— 平台不支持 .a.b 复合选择器，也不认 :style 数组，只能合成一个对象） */
    stateStyle(st) {
      const w = this.stW
      if (st === 'done') return { color: TOK.ok, width: w }
      // 失败色用主题色浅色（原 @accent-2）
      if (st === 'failed') return { color: this.accent.light, width: w }
      return { color: TOK.text3, width: w }
    },

    /* 行内取消按钮：**单击即取消、不做二次确认** —— 目标只有这一首，误触代价是重新点一次下载
       （.part 与元数据都还在，续传即可）。只有「取消全部」才走两次点按确认。 */
    onCancel(t) {
      const id = String(t.id)
      const ok = cancelTask(id)
      this.showToast(ok ? '已取消：' + (t.name || id) : '任务已结束')
      log('dlqueue', '中断任务 ' + id + ' ok=' + ok)
      this.refresh()
    },

    /** 左栏「取消全部」：整批作废（两次点按确认；范围 = 进行中 + 排队中） */
    onRailKey(key) {
      if (key !== 'stopall') return
      const n = this.cancelable
      if (!n) return
      if (this.isArmed('stopall')) {
        this.disarm()
        cancelDownload()
        this.showToast('已取消 ' + n + ' 个任务')
        log('dlqueue', '取消全部任务 ' + n + ' 个')
        this.refresh()
        return
      }
      this.arm('stopall')
    }
  }
}
</script>

<style lang="less" scoped>
@import '../../styles/common.less';

.dlq-list {
  flex: 1;
  padding-top: 1vh;
}

/* 行高 20vh ≈ 48px：点击区给大（本页是唯一的中断入口） */
.dlq-row {
  height: 20vh;
  flex-direction: row;
  align-items: center;
  padding-left: 4vh;
  padding-right: 4vh;
  border-bottom-width: 1px;
  border-bottom-style: solid;
  border-bottom-color: @line;
}
.dlq-ico {
  width: 9vh;
  height: 9vh;
  flex: none;
  margin-right: 3vh;
}
.dlq-nm {
  flex: 1;
  font-size: @fs-strong;
  color: @text;
  lines: 1;
  text-overflow: ellipsis;
  padding-right: 2.5vh;
}
.dlq-more {
  height: 18vh;
  align-items: center;
  justify-content: center;
}
.dlq-more-t {
  font-size: @fs-dim;
  /* 书面值是默认（红）主题；运行时由模板内联 style 给当前主题色 */
  color: @accent-2; 
}
/* 状态列：定宽 + 省略号（失败原因可能较长）。宽度由模板内联给（见 stW），这里只是兜底 */
.dlq-st {
  width: 100vh;
  flex: none;
  font-size: @fs-mute;
  color: @text-3;
  lines: 1;
  text-overflow: ellipsis;
  text-align: right;
}

/* 行内取消按钮：14vh ≈ 34px（与本地下载页状态卡的拉取/同步按钮同高，小屏够点）。
   单击即取消，所以**固定**次级面底 + 白 ×，没有待确认态。 */
.dlq-x {
  width: 14vh;
  height: 14vh;
  flex: none;
  background-color: @panel-2;
  border-radius: @radius;
  margin-left: 2.5vh;
  align-items: center;
  justify-content: center;
}
.dlq-x-ico {
  width: 8vh;
  height: 8vh;
}

/* 已完成分组的同宽占位（没有取消按钮，但状态列要对齐）：宽度/左边距与 .dlq-x 成对维护，
   且**不带底色**（带底色就成了一个空方块） */
.dlq-xgap {
  width: 14vh;
  height: 14vh;
  flex: none;
  margin-left: 2.5vh;
}
</style>
