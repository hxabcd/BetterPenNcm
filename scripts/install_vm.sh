#!/bin/bash
# 兼容入口：等价于 `bash scripts/install.sh --via vm`（构建 + 装；再给 --start 才起，--no-build 可跳过构建）。
#
# 与真机的差异：s7pro 包没配 adbd，走 SSH/dpctl 而不是 adb；VM 分支不备份数据、
# 不做失败回滚（dpctl 的退出码语义不如 adb 干净），装坏了重装即可。
#
# 薄壳只转发：`--via vm` 是 devctl 的固定通路写法，参数校验与报错都在 devctl 侧。
exec bash "$(cd "$(dirname "$0")" && pwd)/install.sh" --via vm "$@"
