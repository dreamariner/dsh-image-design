// 拉取 MakeHuman 官方骨架与官方蒙皮权重（issue 010 Phase 1a，CC0）。
//
// 为什么不用自建骨架：自建 28 骨 + 距离权重有结构性缺陷（关节不随 morph、权重泄漏、
// 无关节扭转骨），官方 default.mhskel 的关节是**顶点索引数组**（关节中心 = 该顶点组的
// 均值），morph 目标本身会位移这些顶点 ⇒ 关节中心随体型自动跟随；default_weights.mhw
// 是官方逐骨权重（含 twist 骨与手指骨）。
//
// 出处：https://github.com/makehumancommunity/makehuman
//   commit a8bc2d54ff0ac92e78ff71431b1023eda42bf482（与基础网格同 commit）
//   makehuman/data/rigs/default.mhskel（文件内 license: "CC0"）
//   makehuman/data/rigs/default_weights.mhw（文件内 license: "CC0"）
// 钉死 commit 是为了可复现：上游随时可能改骨架。
//
// 用法：node scripts/fetch-makehuman-rig.mjs [--force]
// 产物：assets/makehuman-rig/default.mhskel
//       assets/makehuman-rig/default_weights.mhw
//       （随后跑 scripts/build-mannequin-body.mjs 生成 GLB）

import { writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const COMMIT = 'a8bc2d54ff0ac92e78ff71431b1023eda42bf482'
const BASE = `https://raw.githubusercontent.com/makehumancommunity/makehuman/${COMMIT}/makehuman/data/rigs`
const FILES = ['default.mhskel', 'default_weights.mhw']

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, '..', 'assets', 'makehuman-rig')
const force = process.argv.includes('--force')

mkdirSync(outDir, { recursive: true })
for (const name of FILES) {
  const out = join(outDir, name)
  if (existsSync(out) && !force) {
    console.log(`[fetch] 已存在，跳过：${out}（要重拉加 --force）`)
    continue
  }
  const url = `${BASE}/${name}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status} ${url}`)
  const buf = Buffer.from(await res.arrayBuffer())
  writeFileSync(out, buf)
  console.log(`[fetch] ${buf.length} 字节 → ${out}\n       来源：${url}`)
}
