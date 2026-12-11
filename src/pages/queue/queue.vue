<template>
  <page-shell :rail="rail" @rail="onRail">
    <page-topbar :title="'播放列表'" :sub="barSub">

      <div class="qu-all" v-if="multi" @click="toggleAll">
        <text class="qu-all-t" :style="{ color: accent.light }">{{ allPicked ? "全不选" : "全选" }}</text>
      </div>
    </page-topbar>
    <scroller class="qu-list" @scroll="onScroll">

      <!-- 当前曲不在窗口里（播放自动往后走了 / 用户展开过别处）→ 一键回到当前曲 -->
      <div class="qu-loc" v-if="songs.length && !inWindow" @click="recenter">
        <text class="qu-loc-t" :style="{ color: accent.light }">当前播放第 {{ st.index + 1 }} 首 · 点此定位</text>
      </div>

      <!-- 已播段折成一行，不在首屏铺几百行（平台一次渲染 ≤50 行）；点一次往前展开一段 -->
      <div class="qu-more" v-if="beforeCount" @click="expandBefore">
        <text class="qu-more-t" :style="{ color: accent.light }">前面还有 {{ beforeCount }} 首 · 点此展开</text>
      </div>

      <!-- 锚点：零高度、固定在顶部装饰之后、所有行之前。不能拿 v-for 行的 ref 数组当锚点——
           窗口上滑后平台会复用同 key 的行，$refs 顺序会混入「旧窗口的行」，锚点位置就错 -->
      <div class="qu-anchor" ref="topAnchor" />
      <div class="qu-row" v-for="r in rows" :key="r.id" :style="r.rowStyle" @click="onRow(r.i)">

        <!-- 多选态：序号列换成勾选圈（未选空心环 / 已选红底白勾）；
             两个独立 v-if、不用 v-else——平台编译器不稳 -->
        <div class="qu-markbox" v-if="multi">
          <div class="qu-mark" :style="r.markStyle">

            <!-- 圈底是实心主题色 → 图标走 fgIcon（亮色预设自动换深色版，否则白图标看不见） -->
            <image v-if="r.sel" class="qu-chk" :src="fgIcon('check')" />
          </div>
        </div>
        <text class="qu-i" :style="r.idxStyle" v-if="!multi">{{ r.no }}</text>
        <text class="qu-nm" :style="r.nameStyle">{{ r.name }}</text>
        <text class="qu-ar">{{ r.artist }}</text>
        <text class="qu-du">{{ r.dur }}</text>
      </div>
      <div class="qu-more" v-if="afterCount" @click="expandAfter">
        <text class="qu-more-t" :style="{ color: accent.light }">{{ moreLabel(afterCount, "首") }}</text>
      </div>
      <empty-hint v-if="!songs.length" text="播放列表为空" />
    </scroller>

    <hint-toast :text="toast" />
  </page-shell>
</template>

<script>

import PageShell from "../../components/PageShell.vue";
import PageTopbar from "../../components/PageTopbar.vue";
import EmptyHint from "../../components/EmptyHint.vue";
import HintToast from "../../components/HintToast.vue";
import { railBack, railBtn, ICON } from '../../ui/rail.js';
import { player } from '../../services/player/player.js';
import { queueViewSig, sigFeed } from '../../services/player/sig.js';
import { downloadSongs, startText, resultText } from '../../services/player/download.js';
import { toPlaylist } from '../../services/player/acts.js';
import { selPicked } from '../../ui/dlselect.js';
import { fmtDur } from '../../core/infra/format.js';
import { log } from '../../core/infra/log.js';
import { accentMixin } from '../../ui/mixins/accent.js';
import { TOK } from '../../ui/tokens.js';
import { toastMixin } from '../../ui/mixins/toast.js';
import { armMixin } from '../../ui/mixins/arm.js';
import { multiSelectMixin } from '../../ui/mixins/multi.js';
import { pageFrameMixin } from '../../ui/mixins/frame.js';
import { bindPageVis } from '../../ui/vis.js';
import { PAGE_QUEUE, moreText } from '../../ui/paging.js';
import { queueScrollMixin } from './queueScroll.js';

export default {
  name: "queue",
  mixins: [accentMixin, toastMixin, armMixin, multiSelectMixin, pageFrameMixin, queueScrollMixin],
  components: { "page-shell": PageShell, "page-topbar": PageTopbar, "hint-toast": HintToast, "empty-hint": EmptyHint },
  data() {
    return {
      ICON: ICON,
      st: player.state(),

      /* 渲染窗口（全局下标，左闭右开）：只渲染 [start, end)，不是整个队列。
         队列可能来自「播放全部」的整张歌单（几百上千首），整列铺出来会撞平台的一次渲染 ≤50 行预算 */
      start: 0,
      end: 0,
    };
  },
  computed: {
    songs() {
      return this.st.queue || [];
    },

    /* 实际窗口（start/end 夹进当前队列长度，删除/清空后不会越界）。
       队列总长 ≤ PAGE_QUEUE 时整列渲染、不折叠（一批就装得下，没有「前面还有 N 首」的意义） */
    win() {
      const n = this.songs.length;
      if (!n) return { start: 0, end: 0, list: [] };
      if (n <= PAGE_QUEUE) return { start: 0, end: n, list: this.songs };
      let start = Math.max(0, Math.min(this.start, n - 1));
      let end = Math.min(Math.max(this.end, start + 1), n);
      if (end <= start) {
        start = 0;
        end = Math.min(n, PAGE_QUEUE);
      }
      return { start: start, end: end, list: this.songs.slice(start, end) };
    },

    /* 整窗行视图一次算好，模板只读字段。必须放 computed：模板 `v-for="r in rows"` 编译成取字段，
       放 methods 会拿到函数 → 整窗 0 行、页面中间空（theme_verify.py 第四道现在会扫 v-for 集合名） */
    rows() {
      const st = this.st || {}
      const cur = Number(st.index)
      const light = this.accent.light
      const multi = this.multi
      const list = this.win.list
      const base = this.win.start
      const out = []
      for (let i = 0; i < list.length; i++) {
        const s = list[i]
        const g = base + i
        const on = g === cur
        const sel = multi ? this.isSel(s.id) : false
        let rowStyle = {}
        if (multi && sel) rowStyle = { backgroundColor: this.accent.a12 }
        else if (on) rowStyle = { backgroundColor: this.accent.a14 }
        out.push({
          id: s.id,
          i: i,
          no: g + 1,
          name: s.name,
          artist: s.artist,
          dur: fmtDur(s.durationMs),
          sel: sel,
          on: on,
          rowStyle: rowStyle,
          idxStyle: { color: on ? light : TOK.text3 },
          nameStyle: { color: on ? light : TOK.text },
          markStyle: sel
            ? { backgroundColor: this.accent.c, borderColor: TOK.text }
            : { backgroundColor: TOK.none, borderColor: TOK.markBorder }
        })
      }
      return out
    },

    beforeCount() {
      return this.win.start;
    },

    afterCount() {
      return this.songs.length - this.win.end;
    },

    inWindow() {
      const i = Number(this.st.index);
      if (!(i >= 0)) return true;
      return i >= this.win.start && i < this.win.end;
    },
    sub() {
      const n = this.songs.length;
      if (!n) return "";

      // 随机模式下列表是打乱后的临时队列（原始顺序没动，切回其它模式即恢复）
      return (
        "共 " +
        n +
        " 首 · 正在播第 " +
        (this.st.index + 1) +
        " 首" +
        (this.st.loopMode === "shuffle" ? " · 随机顺序" : "")
      );
    },

    // 顶栏副题：待确认提示必须常显，不能只放 toast
    barSub() {
      if (this.isArmed("rm")) return this.armRailText("移除", this.selIds.length);
      if (this.multi) return this.multiBarSub; 
      return this.sub;
    },

    /* 左栏：多选态第一槽位变「退出多选」（× 图标） */
    rail() {
      if (this.multi) {
        return [
          railBack(ICON.stop), 
          railBtn("topl", ICON.plplus),
          railBtn("dl", ICON.download),

          // armed → 实心固定红底（TOK.danger）：白图标压得住，与非危险键同一套取图
          railBtn("rm", ICON.trash, false, "", this.isArmed("rm")),
        ];
      }

      // 空列表 → 置灰
      return [railBack(), railBtn("multi", ICON.multi, false, "", false, !this.songs.length)];
    },
  },
  created() {

    // 首帧就用当前曲做窗口锚点（mounted 之前先算好，避免闪一下空列表）
    this.initWindow();
  },
  mounted() {
    const self = this;
    this._scrollY = 0; // 滚动位置只用于锚定计算，不进 data（高频更新不需要重渲染）

    // 播放态订阅：先判重、再判可见（本页不用快照里的 positionMs，整页每 tick 重渲染纯属白费，见 sig.js）
    this._feed = sigFeed(queueViewSig);
    this._visible = true;
    this._off = player.on(function (s) {
      self.onTick(s);
    });
    this._visOff = bindPageVis(this, function (on) {
      const was = self._visible;
      self._visible = on;
      if (on && !was) self.onTick(player.state());
    });
    log("queue", "播放列表页挂载，队列 " + this.songs.length + " 首");

    // 整列渲染（≤50 首）时窗口覆盖全部，当前曲可能在首屏之外 → 进来先滚到当前曲附近
    this.locateOnOpen();
  },
  beforeDestroy() {

    // armed / toast 的计时器由 ui/arm.js、ui/toast.js 的 beforeDestroy 自动清
    this._destroyed = true; // 延迟的滚动锚定回调不要再碰已退出的页面
    if (this._off) player.off(this._off);
    this._off = null;
    if (this._visOff) this._visOff();
    this._visOff = null;
  },
  methods: {

    // 播放器 tick：隐藏时不落 data；可见时按队列视角签名判重
    onTick(s) {
      if (!this._visible) return;
      if (!this._feed(s)) return;
      this.st = s;
    },

    // 窗口内行下标 → 队列全局下标（窗口只渲染一段，播放/勾选必须用全局下标）
    globalIndex(i) {
      return this.win.start + i;
    },

    moreLabel(n, unit) {
      return moreText(n, unit);
    },

    // 点行：多选态 = 勾选，否则跳播（在播那首 = 退出本页回播放页）
    onRow(i) {
      const g = this.globalIndex(i);
      if (this.multi) {
        const s = this.songs[g];
        if (s) this.toggleSel(s.id); 
        return;
      }
      this.pick(g);
    },
    pick(g) {
      if (g === this.st.index) {
        this.$page.finish();
        return;
      }
      player.playAt(g);
      log("queue", "跳播第 " + (g + 1) + " 首");
      this.$page.finish();
    },

    /* 多选 / 移除：状态机在 ui/multi.js，本页只给范围与计数口径 */
    multiList() {
      return this.songs;
    },
    onMultiEnter() {
      log("queue", "进入多选，队列 " + this.songs.length + " 首");
    },

    // 移除键：两次点按确认（第一次 → 实心红 + 顶栏常显「再点一次」）——状态/计时走 armMixin
    armRemove() {
      if (!this.selIds.length) {
        this.showToast("未选中歌曲");
        return;
      }
      if (this.isArmed("rm")) {
        this.doRemove();
        return;
      }
      this.arm("rm");
    },

    /* 执行移除（在播曲也可以移除）：
         删完一首不剩 → 停播回空态（emptied）；
         删到了在播曲 → 接着播「原来的下一首」（switched；当时是暂停态则只换曲不出声）。 */
    doRemove() {
      this.disarm();
      const ids = this.selIds.slice();
      const r = player.removeFromQueue(ids);
      if (!r.removed) {
        this.showToast("没有可移除的歌曲");
        return;
      }
      this.exitMulti();

      // 队列长度/当前曲都变了：窗口重新以当前曲为锚点（否则可能停在只剩一行的旧窗口）
      this.initWindow();

      // 删到 ≤50 首后窗口整列渲染，当前曲可能不在首屏 → 重新定位
      this.locateOnOpen();
      if (r.emptied) {
        this.showToast("播放列表已清空，停止播放");
        log("queue", "移除 " + r.removed + " 首 → 队列清空，播放器空态");
        return;
      }
      if (r.switched) {
        this.showToast("已移除 " + r.removed + " 首，接着播放下一首");
        log("queue", "多选移除 " + r.removed + " 首（含在播曲）→ 接下一首");
        return;
      }
      this.showToast("已从播放队列移除 " + r.removed + " 首");
      log("queue", "多选移除 " + r.removed + " 首");
    },

    onBack() {

      // 多选态：返回键是「退出多选」（图标 ×，见 rail()），不退页面
      if (this.exitMultiIfAny()) return;
      this.$page.finish();
    },
    onRailKey(key) {
      if (key === "multi") this.enterMulti();
      else if (key === "rm") this.armRemove();
      else if (key === "topl") this.doToPlaylist();
      else if (key === "dl") this.doDownload();
    },

    // 收藏到歌单：把选中的队列曲目带去歌单选择页（顺序 = 队列顺序）
    doToPlaylist() {
      if (!this.selIds.length) {
        this.showToast("未选中歌曲");
        return;
      }
      const picked = selPicked(this.selIds, this.songs);
      const n = toPlaylist(picked);
      if (!n) {
        this.showToast("未选中歌曲");
        return;
      }
      log("queue", "收藏到歌单 " + n + " 首 → 选择页");
      this.exitMulti();
    },

    // 下载选中：走用户下载通道（按设置里的下载音质），完成后 toast 汇总
    async doDownload() {
      if (!this.selIds.length) {
        this.showToast("未选中歌曲");
        return;
      }
      const picked = selPicked(this.selIds, this.songs);
      if (!picked.length) return;
      const n = picked.length;
      this.exitMulti();
      this.showToast(startText(n));
      log("queue", "多选下载 " + n + " 首");
      const self = this;
      downloadSongs(picked).then(function (r) {
        if (self._dead) return;
        self.showToast(resultText(r));
        log("queue", "下载结果 " + JSON.stringify(r));
      });
    },
  },
};
</script>

<style lang="less" scoped>
@import "../../styles/common.less";

.qu-list {
  flex: 1;
}

/* 滚动锚点：高度 0、不参与视觉，只为拿到「第一行之前」的位置 */
.qu-anchor {
  height: 0;
}

/* 折叠 / 加载更多行：18vh 与其它列表页一致（@row-h = 23vh 的行高见 .qu-row） */
.qu-more {
  height: 18vh;
  align-items: center;
  justify-content: center;
}
.qu-more-t {
  font-size: @fs-dim;
  color: @accent-2; /* 默认（红）的书面值；运行时由模板内联 style 给主题色 */
}

/* 「当前曲不在窗口里」的定位行：比普通行矮（14vh），不抢列表焦点 */
.qu-loc {
  height: 14vh;
  align-items: center;
  justify-content: center;
  border-bottom-width: 1px;
  border-bottom-style: solid;
  border-bottom-color: @line;
}
.qu-loc-t {
  font-size: @fs-mute;
  color: @accent-2;
}
.qu-row {
  height: @row-h;
  flex-direction: row;
  align-items: center;

  /* 左右留白 4vh：与 SongRow 的行几何保持一致 */
  padding-left: 4vh;
  padding-right: 4vh;
  border-bottom-width: 1px;
  border-bottom-style: solid;
  border-bottom-color: @line;
}

/* 序号列宽 10.6vh = 勾选圈 9vh + 两侧描边 0.8vh×2；
   与 .qu-markbox 同宽 → 进出多选时后续列不跳动 */
.qu-i {
  width: 10.6vh;
  flex: none;
  font-size: @fs-mute;
  color: @text-3;
}

/* 多选态的勾选圈容器：宽度与序号列一致，行不跳动 */
.qu-markbox {
  width: 10.6vh;
  flex: none;
  align-items: center;
}

/* 勾选圈：直径 9vh → 圆角写半值 4.5vh（平台不认 50%） */
.qu-mark {
  width: 9vh;
  height: 9vh;
  border-radius: 4.5vh; /* 平台不认 50%，写半值 */
  border-width: 0.8vh;
  border-style: solid;
  align-items: center;
  justify-content: center;
}
.qu-chk {
  width: 5.4vh;
  height: 5.4vh;
}
.qu-nm {
  flex: 1;
  font-size: @fs-strong;
  color: @text;
  lines: 1;
  text-overflow: ellipsis;
  padding-right: 3vh;
}
/* 歌手列：设计 104vh，但 >100vh 的宽度会被平台静默截到 100vh（与 SongRow 同口径，直接写 100vh） */
.qu-ar {
  width: 100vh;
  flex: none;
  font-size: @fs-dim;
  color: @text-2;
  lines: 1;
  text-overflow: ellipsis;
  padding-right: 2.5vh;
}
.qu-du {
  width: 26vh;
  flex: none;
  font-size: @fs-mute;
  color: @text-3;
  text-align: right;
}

/* 多选态顶栏右侧的「全选 / 全不选」：占满顶栏高度当点击区（同曲目列表页 .lst-all） */
.qu-all {
  height: @topbar-h;
  flex-direction: row;
  align-items: center;
  justify-content: center;
  padding-left: 5vh;
  padding-right: 5vh;
}
.qu-all-t {
  font-size: @fs-dim;
  color: @accent-2; /* 默认（红）的书面值；运行时由模板内联 style 给主题色 */
}
</style>
