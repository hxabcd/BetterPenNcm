<template>
  <div class="sp">
    <!-- 子面板内容：歌词 / 评论 / 进度控制（内含定时播放子页）。
         两列子面板与窄屏抽屉共用这一份，播放页里不再复制同一段面板结构。 -->
    <lyric-board
      v-if="sub === 'lyric' && lyricOn"
      :lines="lines"
      :show-trans="showTrans"
      :full="full"
      :follow="follow"
      :dbl-tap="dblTap"
      :word-on="wordOn"
      :anim="anim"
      :empty-text="emptyText"
      :panel-w="panelW"
      @seekline="onSeekLine"
    />
    <div class="sp-off" v-else-if="sub === 'lyric'">
      <text class="sp-off-t">歌词已关闭</text>
    </div>
    <comment-panel v-else-if="sub === 'comment'" :song-id="songId" @toast="onToast" />
    <seek-panel
      v-else-if="sub === 'seek' && seekView === 'seek'"
      :st="st"
      :panel-w="panelW"
      @seek="onSeek"
      @timer="onTimer"
      @close="onClose"
    />
    <timer-panel v-else-if="sub === 'seek'" @back="onBack" @toast="onToast" />
  </div>
</template>

<script>
/**
 * 子面板容器：只负责「按 sub 选一块面板」并把面板事件抛给页面。
 * 宽度（panelW）由页面按内容区宽算好传入；样式侧铺满两列子面板或窄屏抽屉（父容器给底色与圆角）。
 * 不含 slot —— 页面级 v-if 整体切换安全（组件结构约定见 docs/UI架构与自检.md）。
 */
import LyricBoard from './LyricBoard.vue'
import CommentPanel from './CommentPanel.vue'
import SeekPanel from './SeekPanel.vue'
import TimerPanel from './TimerPanel.vue'

export default {
  name: 'SubPanel',
  components: {
    'lyric-board': LyricBoard,
    'comment-panel': CommentPanel,
    'seek-panel': SeekPanel,
    'timer-panel': TimerPanel
  },
  props: {
    // ''（空面板）/ lyric / comment / seek
    sub: { type: String, default: '' },
    // seek 面板内部页面：seek（进度控制）/ timer（定时播放）
    seekView: { type: String, default: 'seek' },
    lyricOn: { type: Boolean, default: true },
    lines: { type: Array, default: function () { return [] } },
    showTrans: { type: Boolean, default: true },
    full: { type: Boolean, default: true },
    follow: { type: Boolean, default: true },
    dblTap: { type: Boolean, default: true },
    wordOn: { type: Boolean, default: true },
    anim: { type: Boolean, default: true },
    emptyText: { type: String, default: '暂无歌词' },
    // 面板宽（px）：歌词折行宽与进度条几何的基准，由页面按内容区宽给出
    panelW: { type: Number, default: 480 },
    songId: { type: [Number, String], default: 0 },
    st: { type: Object, default: function () { return {} } }
  },
  methods: {
    onSeekLine(idx) {
      this.$emit('seekline', idx)
    },
    onToast(text) {
      this.$emit('toast', text)
    },
    onSeek(ms) {
      this.$emit('seek', ms)
    },
    onTimer() {
      this.$emit('timer')
    },
    onClose() {
      this.$emit('close')
    },
    onBack() {
      this.$emit('back')
    }
  }
}
</script>

<style lang="less" scoped>
@import '../../styles/common.less';

/* 铺满父容器（两列 .ply-sub 或窄屏抽屉 .ply-drawer，高度都由父级给定） */
.sp {
  width: 100%;
  height: 100%;
  flex-direction: column;
}
/* 「歌词已关闭」占位：占满剩余高度并居中 */
.sp-off {
  flex: 1;
  align-items: center;
  justify-content: center;
}
.sp-off-t {
  font-size: 7vh;
  color: @text-3;
}
</style>
