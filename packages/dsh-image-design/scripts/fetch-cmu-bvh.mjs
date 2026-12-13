// 拉取 CMU Graphics Lab Motion Capture Database 的少量样本（issue 010 Phase 5c）。
//
// 为什么只拉三条：Phase 5c 要的是「BVH → 意图片段」这条重定向链路可复现的证据，
// 不是动捕数据集本身。走路、跑步、挥手各一条，覆盖「双脚交替接触 + 腾空」与
// 「单脚站立 + 手臂高举」两类极端，体积合计不到 1MB。
//
// 出处（BVH 转换版，Bruce Hahne 2010 年从 CMU 原始 ASF/AMC 转换）：
//   https://github.com/una-dinosauria/cmu-mocap
//   commit 09a07f54f3bbb58797325f009282d0b2048a2871（钉死，上游随时可能动）
//   原始数据集：http://mocap.cs.cmu.edu/
// 条款：CMU 动捕库对研究与商业用途无限制，要求致谢：
//   "The data used in this project was obtained from mocap.cs.cmu.edu"
//
// 用法：node scripts/fetch-cmu-bvh.mjs [--force]
// 产物：assets/mocap/02_01.bvh（走路，344 帧）
//       assets/mocap/02_03.bvh（跑步，174 帧）
//       assets/mocap/141_16.bvh（挥手，300 帧）
//
// 安全纪律（下载物是不可信数据）：本脚本只把下载物当**字节**处理（永不 import、
// 永不 eval、永不作为子进程输入）；每次下载到内存后核对字节数与 SHA-256 再落盘，
// 任何一项对不上就拒写并返回非零退出码。解析 BVH 的代码在
// src/client/mannequin/bvh.ts（只在测试 / 运行时读本地文件，不碰网络）。

import { writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const COMMIT = '09a07f54f3bbb58797325f009282d0b2048a2871'
const BASE = `https://raw.githubusercontent.com/una-dinosauria/cmu-mocap/${COMMIT}/data`

/** 样本表：文件名 → 出处子路径 + 字节数 + SHA-256 + 描述。 */
const SAMPLES = [
  {
    name: '02_01.bvh',
    path: '002/02_01.bvh',
    bytes: 260091,
    sha256: 'cf56db43157acc3d200b3d4215523f54d354a8926bea67e1f6c8031bd335ba7e',
    note: 'subject 02 motion 01：walk（走），344 帧 @120Hz，2.86 秒',
  },
  {
    name: '02_03.bvh',
    path: '002/02_03.bvh',
    bytes: 135012,
    sha256: '6f4d38b92b041221030de2e1058903e0f7a8fa08f9c6c9efabf7df9a128011ac',
    note: 'subject 02 motion 03：run/jog（跑），174 帧 @120Hz，1.44 秒',
  },
  {
    name: '141_16.bvh',
    path: '141/141_16.bvh',
    bytes: 233582,
    sha256: 'd428d2c4fa8873d077537567ad32c95b9687a479a10522d314b203fddea37daf',
    note: 'subject 141 motion 16：Wave Hello（挥手），300 帧 @120Hz，2.49 秒',
  },
]

const here = dirname(fileURLToPath(import.meta.url))
const outDir = join(here, '..', 'assets', 'mocap')
const force = process.argv.includes('--force')

mkdirSync(outDir, { recursive: true })
let failed = false
for (const s of SAMPLES) {
  const out = join(outDir, s.name)
  if (existsSync(out) && !force) {
    console.log(`[fetch] 已存在，跳过：${out}（要重拉加 --force）`)
    continue
  }
  const url = `${BASE}/${s.path}`
  const res = await fetch(url)
  if (!res.ok) {
    console.error(`[fetch] 下载失败：HTTP ${res.status} ${url}`)
    failed = true
    continue
  }
  const buf = Buffer.from(await res.arrayBuffer())
  const sha = createHash('sha256').update(buf).digest('hex')
  if (sha !== s.sha256 || buf.length !== s.bytes) {
    console.error(`[fetch] 校验失败：${s.name}\n        期望 ${s.bytes} 字节 / ${s.sha256}\n        实得 ${buf.length} 字节 / ${sha}`)
    failed = true
    continue
  }
  writeFileSync(out, buf)
  console.log(`[fetch] ${buf.length} 字节，sha256 校验通过 → ${out}\n        ${s.note}\n        来源：${url}`)
}
if (failed) process.exitCode = 1
