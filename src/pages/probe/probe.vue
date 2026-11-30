<template>
  <view class="probe">
    <view class="phead">
      <text class="phead-a">PROBE {{ status }}</text>
      <text class="phead-b">tick={{ tick }}</text>
    </view>

    <!-- 绝对定位：top/left、top/right、bottom+left/right 拉伸 -->
    <view class="pabs">
      <view :style="styleA"></view>
      <view :style="styleB"></view>
      <view :style="styleC"></view>
    </view>

    <!-- 含 slot 组件的 v-if 结构切换 -->
    <view class="pzone">
      <p-slot v-if="showA"><view :style="styleD"></view></p-slot>
      <view v-else :style="styleE"></view>
    </view>

    <!-- 不含 slot 组件的 v-if 结构切换 -->
    <view class="pzone2">
      <p-noslot v-if="showB"></p-noslot>
      <view v-else :style="styleF"></view>
    </view>

    <!-- CSS 能力探针：四种过渡/动画写法各占一个方块，同时右移 80px，
         监听 transitionend / animationend 判定是否真的在插值。结果看日志 `[probe] css ...`。 -->
    <view class="pcss">
      <view class="pcss-a" :style="cssA" @transitionend="cssEnd('a')"></view>
      <view class="pcss-b" :style="cssB" @transitionend="cssEnd('b')"></view>
      <view class="pcss-c" :style="cssC" @transitionend="cssEnd('c')"></view>
      <view class="pcss-d" :style="cssD" @animationend="cssEnd('d')"></view>
      <text class="pcss-t">{{ cssText }}</text>
    </view>
  </view>
</template>

<style lang="less" scoped>
@import '../../styles/common.less';

.probe {
  width: 1020px;
  height: 240px;
  position: relative;
  background-color: #101418;
}
.phead {
  position: absolute;
  top: 6px;
  left: 280px;
  display: flex;
  flex-direction: row;
}
.phead-a {
  font-size: 18px;
  color: @text;
}
.phead-b {
  font-size: 18px;
  color: #ffcc00;
  margin-left: 16px;
}
.pabs {
  position: absolute;
  top: 36px;
  left: 280px;
  width: 260px;
  height: 170px;
}
.pzone {
  position: absolute;
  top: 40px;
  left: 620px;
}
.pzone2 {
  position: absolute;
  top: 110px;
  left: 620px;
}

.pcss {
  position: absolute;
  left: 4px;
  top: 212px;
  height: 24px;
  flex-direction: row;
  align-items: center;
}
.pcss-a {
  width: 18px;
  height: 18px;
  margin-right: 10px;
  background-color: #3366ff;
}
.pcss-b {
  width: 18px;
  height: 18px;
  margin-right: 10px;
  background-color: #33ff99;
}

.pcss-c {
  width: 18px;
  height: 18px;
  margin-right: 10px;
  background-color: #ffaa33;
  transition: transform 300ms linear;
}
.pcss-d {
  width: 18px;
  height: 18px;
  margin-right: 10px;
  background-color: #cc66ff;
}
.pcss-t {
  font-size: 14px;
  color: @text;
}
@keyframes pcss-spin {
  0% {
    transform: rotate(0deg);
  }
  100% {
    transform: rotate(360deg);
  }
}
</style>

<script>

// 临时能力探针页（复核用，独立 appid 构建，不随正式版发布）：
//   1. storage.getStorageInfo 是否存在 / storage 大值写入
//   2. fs.readdir 返回形状
//   3. FLAC 直链 playFile 可播性（PC 端 range_server.py 提供 /probe.flac）
//   4. position:absolute 的 top/left/right 组合（页面上色块，截图判读）
//   5. v-if 切换含 slot / 不含 slot 组件（页面上色块，3 秒翻转）
//   6. 导航层自测：nav.js 的「逻辑页 → 实例槽位」push/pop 语义 + 边界情况
//      （平台回退弹层后的槽位释放、15 层深度压力、连点合并、degrade），
//      日志 `[nav]` / `[navtest]`，PC 侧断言见 scripts/nav_selftest.sh。
//   7. 能力矩阵与体检表：`[caps]` 一行结论（core/platform/caps.js）+ `[env]` 环境/几何/音频/宿主/产物身份
//      （pages/probe/envreport.js）。换新机型先看这两批，再看 `[cap]` 的逐项实测。
// FLAC 直链主机取自构建时注入的 LOG_SRV（同机不同端口），避免把内网 IP 写进源码。
// 日志走 core/infra/log.js：console.warn 兜底进 /data/applog/YD_PEN_APP.log。
import { log, brief } from '../../core/infra/log.js'
import { sleep } from '../../core/infra/util.js'
import { readNames } from '../../core/platform/fsutil.js'
import { getStorage, setStorage, removeStorage } from '../../core/infra/store.js'
import { LOG_SRV } from '../../core/infra/logconfig.generated.js'
import { startNavSelfTest, navTestPending } from './navtest.js'
import { runCapability, capabilityPending } from './capability.js'
import { runEnvReport, envReportPending } from './envreport.js'
import ProbeSlot from '../../components/ProbeSlot.vue'
import ProbeNoSlot from '../../components/ProbeNoSlot.vue'

// 页面会挂两遍：模块级 started 是 bootOnce 的第一道防重
let started = false

function flacUrl() {
  const host = LOG_SRV ? LOG_SRV.replace(/^https?:\/\//, '').split('/')[0].split(':')[0] : ''
  return host ? 'http://' + host + ':8889/probe.flac' : ''
}

export default {
  name: 'probe',
  components: { 'p-slot': ProbeSlot, 'p-noslot': ProbeNoSlot },
  data() {
    return {
      status: 'INIT',
      tick: 0,
      showA: true,
      showB: true,
      styleA:
        'position:absolute;top:0px;left:0px;width:20px;height:20px;background-color:#ff3333;',
      styleB:
        'position:absolute;top:0px;right:0px;width:20px;height:20px;background-color:#33ff33;',
      styleC:
        'position:absolute;bottom:0px;left:0px;right:0px;height:12px;background-color:#3388ff;',
      styleD: 'width:16px;height:16px;background-color:#ff00ff;',
      styleE: 'width:16px;height:16px;background-color:#00ffff;',
      styleF: 'width:16px;height:16px;background-color:#ffff00;',

      // CSS 能力探针：四种写法的内联样式（初始 transform 0，稍后改成 80px）
      cssA: '',
      cssB: '',
      cssC: '',
      cssD: '',
      cssText: '',
      cssCounts: { a: 0, b: 0, c: 0, d: 0 }
    }
  },
  mounted() {
    this.bootOnce()
  },
  methods: {
    bootOnce() {
      // 页面会挂两遍
      if (started) return 
      started = true
      const vm = this
      setInterval(function () {
        vm.tick = vm.tick + 1
      }, 1000)
      setInterval(function () {
        vm.showA = !vm.showA
        vm.showB = !vm.showB
      }, 3000)
      runTests(vm)
      runCssProbe(vm)
      // 能力自检（bridge/fs/exec/http/sqlite/curl/weapi）：换机型时先看这批 `[cap]` 日志
      runCapability()
      // 体检表（env 全量 / 几何 / 音频 / 宿主 / 产物身份）：`[env]` 日志，与 `[caps]` 一行互为印证
      runEnvReport()

      // 导航自测与本页原有流程并行：原有流程耗时较长（FLAC 播放），自测只依赖 mounted 后
      // 能调 $falcon.navTo，尽早开始以便在原有流程「DONE 后 10 秒 closeApp」之前跑完
      startNavSelfTest()
    },

    // 过渡/动画结束事件（平台若不支持这些事件，计数会一直是 0）
    cssEnd(k) {
      this.cssCounts[k] = (this.cssCounts[k] || 0) + 1
      this.cssText =
        'a=' + this.cssCounts.a + ' b=' + this.cssCounts.b +
        ' c=' + this.cssCounts.c + ' d=' + this.cssCounts.d
    }
  }
}

const BOX = 'width:18px;height:18px;background-color:#3366ff;'

// rAF：500ms 内回调几次。0 = 完全不调度（歌词面板拖动/换行卡住就是这个原因）
function probeRaf() {
  return new Promise(function (done) {
    if (typeof requestAnimationFrame !== 'function') {
      log('probe', 'css rAF 不存在')
      return done()
    }
    const t0 = Date.now()
    let n = 0
    let shown = false
    const finish = function () {
      if (shown) return
      shown = true
      log('probe', 'css rAF 500ms 帧数=' + n)
      done()
    }
    const loop = function () {
      n++
      if (Date.now() - t0 < 500) requestAnimationFrame(loop)
      else finish()
    }
    requestAnimationFrame(loop)
    // 一帧都不来也要收尾
    setTimeout(finish, 900) 
  })
}

// setTimeout 链：8 次 16ms 的真实间隔（判断定时器精度够不够做帧驱动）
function probeTimers() {
  return new Promise(function (done) {
    const gaps = []
    let last = Date.now()
    let i = 0
    const step = function () {
      const now = Date.now()
      gaps.push(now - last)
      last = now
      if (++i < 8) setTimeout(step, 16)
      else {
        log('probe', 'css setTimeout16 间隔=' + gaps.join('/'))
        done()
      }
    }
    setTimeout(step, 16)
  })
}

// 过渡/动画：把四个方块右移 80px，看 transitionend / animationend 是否在 700ms 内到达
function probeTransitions(vm) {
  return new Promise(function (done) {
    vm.cssA = BOX + 'transform:translateX(0px);transition:transform 300ms linear;'
    vm.cssB = BOX + 'transform:translateX(0px);transition-property:transform;transition-duration:300ms;transition-timing-function:linear;'
    vm.cssC = BOX + 'transform:translateX(0px);'
    vm.cssD = BOX + 'animation:pcss-spin 400ms linear;'
    setTimeout(function () {
      vm.cssA = BOX + 'transform:translateX(80px);transition:transform 300ms linear;'
      vm.cssB = BOX + 'transform:translateX(80px);transition-property:transform;transition-duration:300ms;transition-timing-function:linear;'
      vm.cssC = BOX + 'transform:translateX(80px);'
      setTimeout(function () {
        const c = vm.cssCounts
        log('probe', 'css 过渡事件 简写=' + c.a + ' 分开三属性=' + c.b +
          ' class内=' + c.c + ' 动画=' + c.d)
        done()
      }, 700)
    }, 120)
  })
}

async function runCssProbe(vm) {
  // 等首帧
  await new Promise(function (r) { setTimeout(r, 900) }) 
  log('probe', 'css 探针开始')
  await probeRaf()
  await probeTimers()
  await probeTransitions(vm)
  log('probe', 'css 探针结束')
}

async function runTests(vm) {
  log('probe', 'BOOT page=probe')
  vm.status = 'STORAGE'
  await testStorage()
  vm.status = 'FS'
  await testReaddir()
  vm.status = 'FLAC'
  await testFlac()
  vm.status = 'DONE'
  log('probe', 'DONE')

  // 留 10 秒供截图/切后台，再自行退出
  setTimeout(waitNavTestThenClose, 10000)
}

// 原有流程 DONE 后 10 秒退出；若导航自测（含深度压力）还没跑完则顺延，避免退出截断自测。
// 自测跑完后再留 10 秒：PC 侧要在这段时间里停止 logserver，避免应用退出时的页面卸载事件
// 混进 nav_selftest.sh 的「无非预期 page-unload」断言。探针原有退出行为不变，只推迟时机。
function waitNavTestThenClose() {
  if (navTestPending() || capabilityPending() || envReportPending()) {
    setTimeout(waitNavTestThenClose, 500)
    return
  }
  setTimeout(function () {
    try {
      $falcon.closeApp()
    } catch (e) {}
  }, 10000)
}

async function testStorage() {
  try {
    const m = await import('storage')
    const S = (m && m.default) || m
    log('probe', 'storage keys=' + brief(Object.keys(S)))
    log('probe', 'getStorageInfo=' + typeof S.getStorageInfo)
    if (typeof S.getStorageInfo === 'function') {
      try {
        const info = await S.getStorageInfo()
        log('probe', 'storageInfo=' + brief(info))
      } catch (e) {
        log('probe', 'storageInfo FAIL ' + (e && e.message))
      }
    }
  } catch (e) {
    log('probe', 'storage import FAIL ' + (e && e.message))
  }

  try {
    const big = new Array(512 * 1024 + 1).join('x')
    const t0 = Date.now()
    const okW = await setStorage('__probe_big', big)
    const t1 = Date.now()
    const back = await getStorage('__probe_big')
    log(
      'probe',
      'storeBig ok=' + okW + ' readLen=' + (back ? back.length : -1) + ' writeMs=' + (t1 - t0)
    )
    await removeStorage('__probe_big')
  } catch (e) {
    log('probe', 'storeBig FAIL ' + (e && e.message))
  }
}

async function testReaddir() {
  try {
    /* global $dataDir */
    const m = await import('fs')
    const F = (m && m.default) || m
    const arr = await F.readdir($dataDir)
    const first = arr && arr.length ? arr[0] : null
    log(
      'probe',
      'readdir len=' + (arr && arr.length) + ' firstType=' + typeof first + ' first=' + brief(first)
    )
  } catch (e) {
    log('probe', 'readdir FAIL ' + (e && e.message))
  }
  try {
    /* global $dataDir */
    const names = await readNames($dataDir)
    log('probe', 'readNames len=' + names.length + ' first=' + brief(names[0]))
  } catch (e) {
    log('probe', 'readNames FAIL ' + (e && e.message))
  }
}

async function testFlac() {
  const url = flacUrl()
  log('probe', 'flacUrl=' + (url ? 'set' : 'EMPTY (LOG_SRV 未注入)'))
  if (!url) return

  let SP = null
  try {
    const m = await import('soundPlayer')
    const M = (m && m.default) || m
    SP = M.SoundPlayer || M
  } catch (e) {
    log('probe', 'SP import FAIL ' + (e && e.message))
    return
  }
  if (typeof SP !== 'function') return

  let sp = null
  try {
    sp = new SP()
  } catch (e) {
    log('probe', 'SP new FAIL ' + (e && e.message))
    return
  }

  const counts = {}
  const lastArgs = {}
  const names = [
    'mediaPlayerPositionChanged',
    'mediaPlayerDurationChanged',
    'mediaPlayerEndChanged',
    'mediaPlayerEndWithErrorChanged',
    'mediaPlayerProgressChanged'
  ]
  for (let i = 0; i < names.length; i++) {
    const n = names[i]
    try {
      const sig = sp[n]
      if (!sig || typeof sig.on !== 'function') {
        log('probe', 'sig missing ' + n)
        continue
      }
      sig.on(function () {
        const a = []
        for (let k = 0; k < arguments.length; k++) a.push(arguments[k])
        counts[n] = (counts[n] || 0) + 1
        if (counts[n] <= 3) log('probe', 'ev ' + n + '#' + counts[n] + ' args=' + brief(a, 200))
        lastArgs[n] = a
      })
    } catch (e) {
      log('probe', 'sig bind FAIL ' + n + ' ' + (e && e.message))
    }
  }

  function snap() {
    const o = {}
    for (const k in counts) o[k] = counts[k]
    return o
  }
  function delta(before) {
    const o = {}
    for (const k in counts) {
      const d = counts[k] - (before[k] || 0)
      if (d > 0) o[k] = d
    }
    return o
  }
  async function step(tag, pos, rate, ms) {
    const before = snap()
    let uuid = null
    try {
      uuid = sp.playFile(url, pos, rate, true, true)
    } catch (e) {
      log('probe', tag + ' play FAIL ' + (e && e.message))
      return
    }
    log('probe', tag + ' uuid=' + brief(uuid))
    await sleep(ms)
    log('probe', tag + ' delta=' + brief(delta(before)))
    log('probe', tag + ' lastPos=' + brief(lastArgs['mediaPlayerPositionChanged'], 120))
    log('probe', tag + ' lastDur=' + brief(lastArgs['mediaPlayerDurationChanged'], 120))
    try {
      sp.stop()
    } catch (e) {}
    await sleep(800)
  }

  await step('flac-p0', 0, 1.0, 6000)
  await step('flac-seek5', 5000, 1.0, 4000)
}
</script>
