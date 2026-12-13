// 素体人偶资产构建：MakeHuman 基础网格 + **官方骨架** + **官方权重** → 带蒙皮的 GLB。
//
// 为什么换成官方骨架（issue 010 Phase 1a）：
//   · 自建 28 骨把关节中心写死成 base.obj 的地标，morph 不动骨架 ⇒ 腿变长、肩变宽时
//     枢轴不动，弯腿在错误的位置折（根因 1）。
//   · 官方 default.mhskel 的每个关节是**顶点索引数组**，关节中心 = 该顶点组的均值；
//     MakeHuman 的 morph 目标本身会位移这些顶点 ⇒ 关节中心随体型自动跟随。
//   · 官方 default_weights.mhw 是逐骨权重，含扭转骨（upperarm02 / lowerarm02 /
//     upperleg02 / lowerleg02）与手指 / 脚趾骨；自算的 1/d³ 距离权重有 48% 泄漏顶点。
//
// 资产出处（CC0，可商用）：
//   MakeHuman 基础网格 hm08，https://github.com/makehumancommunity/makehuman
//   commit a8bc2d54ff0ac92e78ff71431b1023eda42bf482
//   data/3dobjs/base.obj（文件头写明 2020 年 9 月以 CC0 释出）
//   data/rigs/default.mhskel（文件内 license: "CC0"）
//   data/rigs/default_weights.mhw（文件内 license: "CC0"）
//
// 流程：
//   1) 读 base.obj：全部 19158 顶点 + body 组的面（helper / joint 立方体无面）
//   2) 读 default.mhskel / default_weights.mhw
//   3) 取骨子集（101 根官方骨 + 5 根合成叶子骨），官方名 → 运行时名
//   4) 关节位置 = 关节顶点组的均值（morph 后可按同一顶点组重算 ⇒ 关节跟随体型）
//   5) 权重：官方逐骨权重；被删骨（面部 / 舌 / 眼 / 乳房 / root）的权重并入最近的
//      保留祖先骨；每顶点取前 4 根归一化
//   6) 法线（面积加权）
//   7) 写 GLB（节点只有平移；关节顶点组写进节点 extras，运行时读 userData）
//
// 用法：node scripts/build-mannequin-body.mjs [in.obj] [out.glb] [mhskel] [mhw]

import { Document, NodeIO, VertexLayout } from '@gltf-transform/core'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const inPath = process.argv[2] ?? join(here, '..', 'assets', 'makehuman-base.obj')
const outPath = process.argv[3] ?? join(here, '..', 'assets', 'mannequin-body.glb')
const skelPath = process.argv[4] ?? join(here, '..', 'assets', 'makehuman-rig', 'default.mhskel')
const weightsPath = process.argv[5] ?? join(here, '..', 'assets', 'makehuman-rig', 'default_weights.mhw')

for (const [p, hint] of [
  [inPath, '用 scripts/fetch-makehuman-base.mjs 拉取'],
  [skelPath, '用 scripts/fetch-makehuman-rig.mjs 拉取'],
  [weightsPath, '用 scripts/fetch-makehuman-rig.mjs 拉取'],
]) {
  if (!existsSync(p)) {
    console.error(`找不到输入：${p}\n${hint}`)
    process.exit(1)
  }
}

// ── 1) 解析 OBJ ────────────────────────────────────────────────────────────
const verts = []
const faces = []
const bodyVerts = new Set()
let group = ''
for (const line of readFileSync(inPath, 'utf8').split('\n')) {
  if (line.startsWith('g ')) {
    group = line.trim().slice(2)
  } else if (line.startsWith('v ')) {
    const p = line.trim().split(/\s+/)
    verts.push([Number(p[1]), Number(p[2]), Number(p[3])])
  } else if (line.startsWith('f ') && group === 'body') {
    const idx = line.trim().split(/\s+/).slice(1).map((t) => Number(t.split('/')[0]) - 1)
    for (let i = 1; i + 1 < idx.length; i++) faces.push([idx[0], idx[i], idx[i + 1]])
    for (const i of idx) bodyVerts.add(i)
  }
}
if (verts.length === 0 || faces.length === 0) throw new Error('OBJ 解析为空')
// body 组是前 N 个连续顶点（MakeHuman HM08 的约定；N = 13380）。helper / joint 立方体
// 在 N 之后：它们没有面，但**必须留在顶点数组里** —— 关节中心靠它们的形变后位置重算。
const bodyVertexCount = Math.max(...bodyVerts) + 1
if (bodyVerts.size !== bodyVertexCount) {
  throw new Error(`body 顶点不是从 0 起的连续块：${bodyVerts.size} 个 / 最大下标 ${bodyVertexCount - 1}`)
}
console.log(`[build] 顶点 ${verts.length}（body ${bodyVertexCount}）/ 三角面 ${faces.length}`)

// ── 2) 官方骨架与权重 ──────────────────────────────────────────────────────
const skel = JSON.parse(readFileSync(skelPath, 'utf8'))
const weightsFile = JSON.parse(readFileSync(weightsPath, 'utf8'))
if (skel.license !== 'CC0' || weightsFile.license !== 'CC0') {
  throw new Error(`骨架 / 权重许可不是 CC0：${skel.license} / ${weightsFile.license}`)
}
const officialBones = skel.bones
const officialJoints = skel.joints
const officialWeights = weightsFile.weights

// ── 3) 骨子集与命名（官方名 → 运行时名）────────────────────────────────────
//   运行时沿用 mixamorig 风格命名（rig.ts / body.ts 的既有词汇），官方名记在 extras。
//   子集：脊柱 5 + 颈 3 + 头（中央）+ 每侧 锁骨 / 肩胛 / 上臂 2 / 前臂 2 / 腕 /
//   掌骨 4 / 手指 15 / 骨盆 / 大腿 2 / 小腿 2 / 足 / 脚趾 14。
//   去掉：面部 / 舌 / 眼 / 乳房 / special* / root（root 的权重并入 Hips）。
const CENTRAL = {
  spine05: 'mixamorigHips',
  spine04: 'mixamorigSpine',
  spine03: 'mixamorigSpine1',
  spine02: 'mixamorigSpine2',
  spine01: 'mixamorigSpine3',
  neck01: 'mixamorigNeck',
  neck02: 'mixamorigNeck1',
  neck03: 'mixamorigNeck2',
  head: 'mixamorigHead',
}
const PER_SIDE = {
  clavicle: 'Shoulder',
  shoulder01: 'Scapula',
  upperarm01: 'Arm',
  upperarm02: 'ArmTwist',
  lowerarm01: 'ForeArm',
  lowerarm02: 'ForeArmTwist',
  wrist: 'Hand',
  metacarpal1: 'HandIndexMeta',
  metacarpal2: 'HandMiddleMeta',
  metacarpal3: 'HandRingMeta',
  metacarpal4: 'HandPinkyMeta',
  'finger1-1': 'HandThumb1',
  'finger1-2': 'HandThumb2',
  'finger1-3': 'HandThumb3',
  'finger2-1': 'HandIndex1',
  'finger2-2': 'HandIndex2',
  'finger2-3': 'HandIndex3',
  'finger3-1': 'HandMiddle1',
  'finger3-2': 'HandMiddle2',
  'finger3-3': 'HandMiddle3',
  'finger4-1': 'HandRing1',
  'finger4-2': 'HandRing2',
  'finger4-3': 'HandRing3',
  'finger5-1': 'HandPinky1',
  'finger5-2': 'HandPinky2',
  'finger5-3': 'HandPinky3',
  pelvis: 'Pelvis',
  upperleg01: 'UpLeg',
  upperleg02: 'UpLegTwist',
  lowerleg01: 'Leg',
  lowerleg02: 'LegTwist',
  foot: 'Foot',
  'toe1-1': 'ToeBig1',
  'toe1-2': 'ToeBig2',
  'toe2-1': 'ToeIndex1',
  'toe2-2': 'ToeIndex2',
  'toe2-3': 'ToeIndex3',
  'toe3-1': 'ToeMiddle1',
  'toe3-2': 'ToeMiddle2',
  'toe3-3': 'ToeMiddle3',
  'toe4-1': 'ToeRing1',
  'toe4-2': 'ToeRing2',
  'toe4-3': 'ToeRing3',
  'toe5-1': 'ToePinky1',
  'toe5-2': 'ToePinky2',
  'toe5-3': 'ToePinky3',
}
const SIDES = ['L', 'R']
/** 官方骨名 → 运行时骨名（只含保留的骨）。 */
const kept = new Map()
for (const [official, runtime] of Object.entries(CENTRAL)) kept.set(official, runtime)
for (const side of SIDES) {
  for (const [official, suffix] of Object.entries(PER_SIDE)) {
    const name = `${official}.${side}`
    // 大脚趾只有两节（toe1-3 不存在），按实际存在与否收录。
    if (officialBones[name] === undefined) continue
    kept.set(name, `mixamorig${side === 'L' ? 'Left' : 'Right'}${suffix}`)
  }
}

/** 官方骨的运行时父骨名：最近的保留祖先；root 被丢弃，spine05 与 pelvis 改挂。 */
function runtimeParent(official) {
  if (official === 'spine05') return null
  if (official === 'pelvis.L' || official === 'pelvis.R') return CENTRAL.spine05
  let p = officialBones[official]?.parent ?? null
  while (p !== null && p !== undefined) {
    if (kept.has(p)) return kept.get(p)
    p = officialBones[p]?.parent ?? null
  }
  throw new Error(`官方骨 ${official} 没有可用的保留祖先`)
}

/** 骨定义：运行时名 / 官方名 / 父骨 / head 与 tail 的顶点组。 */
const bones = []
for (const [official, runtime] of kept) {
  const def = officialBones[official]
  bones.push({
    name: runtime,
    official,
    parent: runtimeParent(official),
    head: officialJoints[def.head],
    tail: officialJoints[def.tail],
  })
}
// 合成叶子骨：官方骨尾端的参考点（头长、手长、足球心）。它们没有权重，只给运行时
// 提供「骨轴指向哪」的参考（rig.ts 的 boneAxis / 踝的 twist 轴）。
const SYNTHETIC = [
  { name: 'mixamorigHeadTop', parent: 'mixamorigHead', joint: 'head____tail' },
  { name: 'mixamorigLeftHandEnd', parent: 'mixamorigLeftHand', joint: 'wrist.L____tail' },
  { name: 'mixamorigRightHandEnd', parent: 'mixamorigRightHand', joint: 'wrist.R____tail' },
  { name: 'mixamorigLeftToeBase', parent: 'mixamorigLeftFoot', joint: 'foot.L____tail' },
  { name: 'mixamorigRightToeBase', parent: 'mixamorigRightFoot', joint: 'foot.R____tail' },
]
for (const s of SYNTHETIC) {
  const ids = officialJoints[s.joint]
  if (ids === undefined) throw new Error(`官方骨架没有关节 ${s.joint}`)
  bones.push({ name: s.name, official: null, parent: s.parent, head: ids, tail: ids })
}

// 父先于子的确定性顺序（运行时按名字查，顺序只影响 GLB 的 joints 数组）。
{
  const children = new Map()
  for (const b of bones) {
    const list = children.get(b.parent) ?? []
    list.push(b)
    children.set(b.parent, list)
  }
  const ordered = []
  const visit = (parent) => {
    for (const b of children.get(parent) ?? []) {
      ordered.push(b)
      visit(b.name)
    }
  }
  visit(null)
  if (ordered.length !== bones.length) throw new Error('骨层级不成树（有环或孤儿）')
  bones.length = 0
  bones.push(...ordered)
}
const boneIndex = new Map(bones.map((b, i) => [b.name, i]))
for (const b of bones) {
  if (b.parent !== null && !boneIndex.has(b.parent)) throw new Error(`骨 ${b.name} 的父骨 ${b.parent} 不在子集里`)
}

// ── 4) 顶点变换 ───────────────────────────────────────────────────────────
// MakeHuman 单位 = 分米；角色左 = +x，面朝 +z。地面偏移沿用「全部顶点的最低点」
// （= joint-ground 辅助立方体的底面），与旧资产逐位一致 ⇒ 骨位与 basePositionDm
// 不变，morph / 测量管线零影响。真正脚底的高度由运行时按**身体顶点**量（见
// targets.ts 的 soleY），辅助顶点不进探针。
const DM = 0.1
const footBottom = Math.min(...verts.map((v) => v[1]))
const SCALE = DM
const OFFSET_Y = -footBottom * SCALE
const positions = verts.map((v) => [v[0] * SCALE, v[1] * SCALE + OFFSET_Y, v[2] * SCALE])

/** 顶点组的均值（米）。关节中心就是这么定义的（官方 shared/skeleton.py 同策略）。 */
const groupCenter = (ids) => {
  const c = [0, 0, 0]
  for (const i of ids) {
    const p = positions[i]
    if (p === undefined) throw new Error(`关节顶点组越界：${i}`)
    c[0] += p[0]; c[1] += p[1]; c[2] += p[2]
  }
  return c.map((v) => v / ids.length)
}

// ── 5) 蒙皮权重（官方 mhw）─────────────────────────────────────────────────
const MAX_INFLUENCE = 4
/** 被删骨的权重并入哪个官方骨（最近的保留祖先；root → spine05）。 */
function mergeTargetOf(official) {
  if (kept.has(official)) return official
  if (official === 'root') return 'spine05'
  let p = officialBones[official]?.parent ?? null
  while (p !== null && p !== undefined) {
    if (kept.has(p)) return p
    p = officialBones[p]?.parent ?? null
  }
  throw new Error(`被删骨 ${official} 没有可并入的保留祖先`)
}
const perVertex = Array.from({ length: positions.length }, () => new Map())
const dropped = new Set()
for (const [official, rows] of Object.entries(officialWeights)) {
  const target = mergeTargetOf(official)
  if (!kept.has(official)) dropped.add(official)
  const bi = boneIndex.get(kept.get(target))
  for (const [vi, w] of rows) {
    if (w <= 0) continue
    const acc = perVertex[vi]
    if (acc === undefined) throw new Error(`权重顶点越界：${official} → ${vi}`)
    acc.set(bi, (acc.get(bi) ?? 0) + w)
  }
}
console.log(`[build] 被删骨 ${dropped.size} 根的权重已并入最近的保留祖先（如 ${[...dropped].slice(0, 6).join(', ')} …）`)

const skinIndices = new Uint16Array(positions.length * MAX_INFLUENCE)
const skinWeights = new Float32Array(positions.length * MAX_INFLUENCE)
let truncated = 0
let unweighted = 0
for (let vi = 0; vi < positions.length; vi++) {
  const entries = [...perVertex[vi].entries()].sort((a, b) => b[1] - a[1])
  if (entries.length === 0) {
    // 兜底：没有任何权重的顶点挂到最近的骨（避免 NaN 蒙皮）。
    unweighted++
    const p = positions[vi]
    let best = 0
    let bd = Infinity
    for (let bi = 0; bi < bones.length; bi++) {
      const q = groupCenter(bones[bi].head)
      const d = Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2])
      if (d < bd) { bd = d; best = bi }
    }
    skinIndices[vi * MAX_INFLUENCE] = best
    skinWeights[vi * MAX_INFLUENCE] = 1
    continue
  }
  if (entries.length > MAX_INFLUENCE) truncated++
  const take = entries.slice(0, MAX_INFLUENCE)
  let sum = 0
  for (const [, w] of take) sum += w
  for (let k = 0; k < take.length; k++) {
    skinIndices[vi * MAX_INFLUENCE + k] = take[k][0]
    skinWeights[vi * MAX_INFLUENCE + k] = take[k][1] / sum
  }
}
console.log(`[build] 权重：超 4 影响的顶点 ${truncated} 个（截断到前 4 并归一化），无权重顶点 ${unweighted} 个`)

// ── 5b) 四指收拢（把基础网格张开的四指收成自然的手）────────────────────────
// 基础网格（hm08）的四指本来是张开的（指间夹角 25–35°、指尖横距 7cm），侧视像耙子。
// 本段把四指的**指尖位置**改排到「等间距 1.9cm」的目标，指长与指宽不变：
//   ① 远端 7cm 的连通分量聚成 4 指 + 1 拇指（指尖是彼此断开的连通块）；
//   ② 四指沿「横过手掌」方向各自平移（差量按沿指轴衰减：掌缘 0 → 指尖全量）；
//   ③ 归属用**高斯软权重**（不是硬归属）→ 指间蹼部拿到两指位移的平滑混合，不撕裂。
// 2026-11-18 三次失败记录（勿回退）：
//   ① 远端横坐标整体缩放（0.45）→ 四指压成一片、指面翻成尖刺（成品是薄片不是手）；
//   ② 硬归属 + 目标间距 1.45cm → 指根蹼部被压出褶皱/锯齿，视觉更脏；
//   ③ 软归属 + 目标间距 1.9cm（现版）→ 指尖横距 7→5.7cm，蹼部只被压缩约 3mm，
//      实机（三档平滑法线）复查无破面。
// 与指骨的关系：收拢后的「并拢」姿态就是指骨的静止位，Phase 2 的手型意图仍可在此
// 基础上外展 / 卷曲（外展是绕掌面法向的小角度旋转，不受烘焙影响）✓。
{
  const dominantBoneOf = (vi) => {
    let bw = 0
    let bj = 0
    for (let k = 0; k < MAX_INFLUENCE; k++) {
      const w = skinWeights[vi * MAX_INFLUENCE + k]
      if (w > bw) { bw = w; bj = skinIndices[vi * MAX_INFLUENCE + k] }
    }
    return bones[bj]?.name ?? ''
  }
  // 邻接表：三角形共享边 → 面邻接
  const adj = new Map()
  const addAdj = (a, b) => {
    if (!adj.has(a)) adj.set(a, [])
    adj.get(a).push(b)
  }
  for (const [a, b, c] of faces) {
    addAdj(a, b); addAdj(b, a); addAdj(a, c); addAdj(c, a); addAdj(b, c); addAdj(c, b)
  }
  const FINGER_PITCH = 0.019 // 指尖目标间距（米）
  const TIP_REGION = 0.07 // 指尖聚类用的远端长度（米）
  const GATHER_START = 0.55 // 平移开始爬升的位置（掌长占比）
  const SIGMA_THETA = 0.18 // 指间软归属的高斯带宽（弧度）
  for (const side of ['Left', 'Right']) {
    const handName = `mixamorig${side}Hand`
    // 手骨组：腕 + 掌骨 + 指骨（合成叶子 HandEnd 没有权重，不会出现在这里）。
    const wrist = groupCenter(bones[boneIndex.get(handName)].head)
    const handVerts = []
    for (let vi = 0; vi < positions.length; vi++) {
      if (dominantBoneOf(vi).startsWith(handName)) handVerts.push(vi)
    }
    if (handVerts.length < 100) continue
    const distOf = (vi) => {
      const p = positions[vi]
      return Math.hypot(p[0] - wrist[0], p[1] - wrist[1], p[2] - wrist[2])
    }
    const handLen = Math.max(...handVerts.map(distOf))
    const tipSet = new Set(handVerts.filter((vi) => distOf(vi) > handLen - TIP_REGION))
    const seen = new Set()
    const clusters = []
    for (const s0 of tipSet) {
      if (seen.has(s0)) continue
      const comp = []
      const stack = [s0]
      seen.add(s0)
      while (stack.length > 0) {
        const v = stack.pop()
        comp.push(v)
        for (const nb of adj.get(v) ?? []) {
          if (tipSet.has(nb) && !seen.has(nb)) { seen.add(nb); stack.push(nb) }
        }
      }
      if (comp.length >= 20) clusters.push(comp)
    }
    if (clusters.length !== 5) {
      console.log(`[gather] ${side} 指聚类数 ${clusters.length}（期望 5），跳过收拢`)
      continue
    }
    const centroid = (comp) => {
      const c = [0, 0, 0]
      for (const vi of comp) { c[0] += positions[vi][0]; c[1] += positions[vi][1]; c[2] += positions[vi][2] }
      return [c[0] / comp.length, c[1] / comp.length, c[2] / comp.length]
    }
    const cents = clusters.map(centroid)
    // 拇指 = 离其余四指质心最远的那一簇
    let thumbIdx = 0
    let thumbDist = -1
    for (let i = 0; i < cents.length; i++) {
      const others = cents.filter((_, k) => k !== i)
      const oc = [0, 0, 0]
      for (const o of others) { oc[0] += o[0]; oc[1] += o[1]; oc[2] += o[2] }
      oc[0] /= others.length; oc[1] /= others.length; oc[2] /= others.length
      const d = Math.hypot(cents[i][0] - oc[0], cents[i][1] - oc[1], cents[i][2] - oc[2])
      if (d > thumbDist) { thumbDist = d; thumbIdx = i }
    }
    const fingerIdx = cents.map((_, i) => i).filter((i) => i !== thumbIdx)
    const fc = [0, 0, 0]
    for (const i of fingerIdx) { fc[0] += cents[i][0]; fc[1] += cents[i][1]; fc[2] += cents[i][2] }
    fc[0] /= fingerIdx.length; fc[1] /= fingerIdx.length; fc[2] /= fingerIdx.length
    // 手轴（腕 → 四指质心）与横过手掌的方向（4 指偏移的主轴）
    const ax = [fc[0] - wrist[0], fc[1] - wrist[1], fc[2] - wrist[2]]
    const al = Math.hypot(ax[0], ax[1], ax[2]) || 1
    const A = [ax[0] / al, ax[1] / al, ax[2] / al]
    const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
    const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
    const norm3 = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l] }
    const proj = (v, a) => { const d = dot3(v, a); return [v[0] - a[0] * d, v[1] - a[1] * d, v[2] - a[2] * d] }
    let E1 = Math.abs(A[0]) > 0.9 ? [0, 0, 1] : [1, 0, 0]
    E1 = norm3(proj(E1, A))
    const E2 = norm3(cross3(A, E1))
    let s11 = 0, s22 = 0, s12 = 0
    for (const i of fingerIdx) {
      const q = proj([cents[i][0] - fc[0], cents[i][1] - fc[1], cents[i][2] - fc[2]], A)
      const a1 = dot3(q, E1), a2 = dot3(q, E2)
      s11 += a1 * a1; s22 += a2 * a2; s12 += a1 * a2
    }
    let U = [s11, s12]
    for (let it = 0; it < 24; it++) {
      const nxt = [U[0] * s11 + U[1] * s12, U[0] * s12 + U[1] * s22]
      const l = Math.hypot(nxt[0], nxt[1]) || 1
      U = [nxt[0] / l, nxt[1] / l]
    }
    let Uv = [E1[0] * U[0] + E2[0] * U[1], E1[1] * U[0] + E2[1] * U[1], E1[2] * U[0] + E2[2] * U[1]]
    Uv = norm3(proj(Uv, A))
    // 拇指应在 U 的正侧（食指挨着拇指）；**先定方向再算偏移**，
    // 否则翻转 U 之后偏移量的符号与实际平移方向相反（会把四指往外掰开）。
    const thumbO = dot3([cents[thumbIdx][0] - fc[0], cents[thumbIdx][1] - fc[1], cents[thumbIdx][2] - fc[2]], Uv)
    if (thumbO < 0) { Uv = [-Uv[0], -Uv[1], -Uv[2]] }
    const fingerOs = fingerIdx.map((i) => dot3([cents[i][0] - fc[0], cents[i][1] - fc[1], cents[i][2] - fc[2]], Uv))
    const order = fingerIdx.map((i, k) => ({ i, o: fingerOs[k] })).sort((a, b) => a.o - b.o)
    const deltaOf = new Map()
    const span = FINGER_PITCH * 3
    order.forEach((f, k) => {
      const target = -span / 2 + k * FINGER_PITCH
      deltaOf.set(f.i, target - f.o)
    })
    const thetaOf = (p) => {
      const q = proj([p[0] - fc[0], p[1] - fc[1], p[2] - fc[2]], A)
      return Math.atan2(dot3(q, E2), dot3(q, E1))
    }
    const fingerTheta = new Map()
    for (const i of fingerIdx) fingerTheta.set(i, thetaOf(cents[i]))
    const tipAlong = new Map()
    for (const i of fingerIdx) fingerTheta.has(i) && tipAlong.set(i, Math.max(...clusters[i].map((vi) => {
      const p = positions[vi]
      return (p[0] - wrist[0]) * A[0] + (p[1] - wrist[1]) * A[1] + (p[2] - wrist[2]) * A[2]
    })))
    const palmEnd = handLen * GATHER_START
    let moved = 0
    for (const vi of handVerts) {
      const p = positions[vi]
      const along = (p[0] - wrist[0]) * A[0] + (p[1] - wrist[1]) * A[1] + (p[2] - wrist[2]) * A[2]
      if (along <= palmEnd) continue
      const th = thetaOf(p)
      let wsum = 0
      const ws = []
      for (const i of fingerIdx) {
        let d = th - fingerTheta.get(i)
        if (d > Math.PI) d -= Math.PI * 2
        if (d < -Math.PI) d += Math.PI * 2
        const w = Math.exp(-(d * d) / (2 * SIGMA_THETA * SIGMA_THETA))
        ws.push(w); wsum += w
      }
      if (wsum < 1e-6) continue
      let delta = 0, ramp = 0
      fingerIdx.forEach((i, k) => {
        const w = ws[k] / wsum
        if (w < 1e-4) return
        delta += w * deltaOf.get(i)
        const tip = tipAlong.get(i)
        const t = Math.min(1, Math.max(0, (along - palmEnd) / Math.max(1e-4, tip - palmEnd)))
        ramp += w * t
      })
      const d = delta * ramp
      if (Math.abs(d) < 1e-6) continue
      positions[vi] = [p[0] + Uv[0] * d, p[1] + Uv[1] * d, p[2] + Uv[2] * d]
      moved++
    }
    console.log(`[gather] ${side} 四指收拢：聚类 5（拇指 idx=${thumbIdx}），移动顶点 ${moved}`)
  }
}

// ── 5c) 关节位置（收拢之后量：手指的关节立方体跟着指尖一起被收拢过）──────────
const boneWorld = new Map()
for (const b of bones) {
  const head = groupCenter(b.head)
  const tail = groupCenter(b.tail)
  boneWorld.set(b.name, head)
  b.tailWorld = tail
  b.length = Math.hypot(tail[0] - head[0], tail[1] - head[1], tail[2] - head[2])
}
const bodyHeight = boneWorld.get('mixamorigHeadTop')[1]
console.log(`[build] 身高 ${bodyHeight.toFixed(3)} m（${bones.length} 根骨：官方 ${kept.size} + 合成 ${SYNTHETIC.length}）`)

// ── 6) 法线（面积加权）─────────────────────────────────────────────────────
const normals = new Float32Array(positions.length * 3)
for (const [a, b, c] of faces) {
  const pa = positions[a], pb = positions[b], pc = positions[c]
  const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2]
  const vx = pc[0] - pa[0], vy = pc[1] - pa[1], vz = pc[2] - pa[2]
  const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx
  for (const i of [a, b, c]) {
    normals[i * 3] += nx; normals[i * 3 + 1] += ny; normals[i * 3 + 2] += nz
  }
}
for (let i = 0; i < positions.length; i++) {
  const l = Math.hypot(normals[i * 3], normals[i * 3 + 1], normals[i * 3 + 2]) || 1
  normals[i * 3] /= l; normals[i * 3 + 1] /= l; normals[i * 3 + 2] /= l
}

// ── 7) 写 GLB ──────────────────────────────────────────────────────────────
const doc = new Document()
doc.createBuffer()
const buffer = doc.getRoot().listBuffers()[0]

const posArr = new Float32Array(positions.length * 3)
for (let i = 0; i < positions.length; i++) {
  posArr[i * 3] = positions[i][0]; posArr[i * 3 + 1] = positions[i][1]; posArr[i * 3 + 2] = positions[i][2]
}
const idxArr = new Uint32Array(faces.length * 3)
for (let i = 0; i < faces.length; i++) {
  idxArr[i * 3] = faces[i][0]; idxArr[i * 3 + 1] = faces[i][1]; idxArr[i * 3 + 2] = faces[i][2]
}

const posAcc = doc.createAccessor('POSITION').setType('VEC3').setArray(posArr).setBuffer(buffer)
const nrmAcc = doc.createAccessor('NORMAL').setType('VEC3').setArray(normals).setBuffer(buffer)
const jntAcc = doc.createAccessor('JOINTS_0').setType('VEC4').setArray(skinIndices).setBuffer(buffer)
const wgtAcc = doc.createAccessor('WEIGHTS_0').setType('VEC4').setArray(skinWeights).setBuffer(buffer)
const idxAcc = doc.createAccessor().setType('SCALAR').setArray(idxArr).setBuffer(buffer)

// 逆绑定矩阵：骨的世界矩阵是纯平移 → 逆矩阵是纯平移取负
const ibm = new Float32Array(bones.length * 16)
const nodeOf = new Map()
for (let bi = 0; bi < bones.length; bi++) {
  const b = bones[bi]
  const p = boneWorld.get(b.name)
  const m = new Float32Array(16)
  m[0] = 1; m[5] = 1; m[10] = 1; m[15] = 1
  m[12] = -p[0]; m[13] = -p[1]; m[14] = -p[2]
  ibm.set(m, bi * 16)
  const node = doc.createNode(b.name)
  const parent = b.parent === null ? null : nodeOf.get(b.parent)
  const pp = b.parent === null ? null : boneWorld.get(b.parent)
  const local = pp === null ? p : [p[0] - pp[0], p[1] - pp[1], p[2] - pp[2]]
  node.setTranslation(local)
  // 关节顶点组：运行时按 morph 后的顶点位置重算关节中心（rig.rebindRig）。
  node.setExtras({
    official: b.official,
    head: b.head,
    tail: b.tail,
    ...(b.official === null ? { synthetic: true } : {}),
  })
  nodeOf.set(b.name, node)
}
for (const b of bones) {
  const parent = b.parent === null ? null : nodeOf.get(b.parent)
  if (parent !== null) parent.addChild(nodeOf.get(b.name))
}
const ibmAcc = doc.createAccessor().setType('MAT4').setArray(ibm).setBuffer(buffer)

const material = doc.createMaterial('MannequinClay')
  .setBaseColorFactor([0.72, 0.74, 0.78, 1])
  .setRoughnessFactor(0.82)
  .setMetallicFactor(0)

const prim = doc.createPrimitive()
  .setAttribute('POSITION', posAcc)
  .setAttribute('NORMAL', nrmAcc)
  .setAttribute('JOINTS_0', jntAcc)
  .setAttribute('WEIGHTS_0', wgtAcc)
  .setIndices(idxAcc)
  .setMaterial(material)

const mesh = doc.createMesh('MannequinBody').addPrimitive(prim)
const meshNode = doc.createNode('Body').setMesh(mesh)
// bodyVertexCount 之后的顶点是 helper / joint 立方体：无面、不渲染，但参与关节中心
// 的重算。运行时据此把它们排除出探针 / 碰撞 / 落地集合（旧资产里 joint-ground 的
// 4 个顶点被自算权重挂到双脚，把落地探针带偏 2.8cm）。
meshNode.setExtras({ bodyVertexCount, sourceCommit: 'a8bc2d54ff0ac92e78ff71431b1023eda42bf482' })
const skin = doc.createSkin('BodySkin').setInverseBindMatrices(ibmAcc)
for (const b of bones) skin.addJoint(nodeOf.get(b.name))
skin.setSkeleton(nodeOf.get('mixamorigHips'))
meshNode.setSkin(skin)

const scene = doc.createScene('Scene').addChild(meshNode)
scene.addChild(nodeOf.get('mixamorigHips'))
doc.getRoot().setDefaultScene(scene)

// ⚠ 必须用 SEPARATE 布局（每个属性一个 bufferView）：默认的 interleaved 会把
//   JOINTS_0（UNSIGNED_SHORT）与 POSITION / NORMAL / WEIGHTS_0（FLOAT）混进同
//   一个交错视图 —— glTF 不允许（视图内各 accessor 的 componentType 必须一致），
//   three.js 读出来全是乱值（蒙皮索引变成顶点坐标，实测：模型整个人散架）。
const io = new NodeIO().setVertexLayout(VertexLayout.SEPARATE)
const out = await io.writeBinary(doc)
writeFileSync(outPath, out)
console.log(`[build] ${outPath}（${(out.length / 1024 / 1024).toFixed(2)} MB，${positions.length} 顶点 / ${faces.length} 面 / ${bones.length} 骨）`)

// 骨表（构建日志；运行时读 GLB 节点 extras，不读这个文件）
console.log('[build] 骨表（运行时名 ← 官方名，长度 cm）：')
for (const b of bones) {
  console.log(`  ${b.name.padEnd(30)} ← ${String(b.official ?? '(合成)').padEnd(16)} 父=${String(b.parent ?? '-').padEnd(28)} 长 ${(b.length * 100).toFixed(1).padStart(5)}  head ${b.head.length}v / tail ${b.tail.length}v`)
}
