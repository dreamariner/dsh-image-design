// 解剖矫正层（issue 009 Phase 2，issue 013 / 014 重构）：关节折痕的渲染体积修补。
//
// 现象与根因见 tests/pose-collapse.spec.ts 的头注：关节处顶点被两骨权重平均
// 拉向骨轴交点，关节「压扁」（修权重后跪坐膝仍有 ~0.90，是 LBS 的固有极限）。
//
// 当前流程（烘焙期，不外置资产）：
//   · 对关节 j 的屈曲角 bin θ：摆出纯屈曲姿势，按当前 skinMode（DQS / LBS）蒙皮；
//   · 半径基线 r0 = bind 顶点到归属骨段轴线的垂直距离；姿势半径 r1 = 蒙皮点到
//     摆好姿势的同一条骨段轴线的垂直距离；
//   · 径向单位方向固定取 bind 几何，DQS 用顶点自己的混合旋转 q_blend 转到姿势
//     （逆映射 q_blend⁻¹ 与之抵消，bind 空间直接写 uBind * step），LBS 用归属骨
//     刚体旋转再以 B⁻¹ 写回。旧实现用蒙皮后残差 perp / r1 的方向，r1 → 0 时
//     方向噪声会让相邻顶点反向甩出 4 到 7cm；
//   · 偏差 diff = r0 - r1 按上限夹住（1D 关节 JOINT_MAX_TOTAL，球窝 BALL_MAX_*）；
//   · 提供 meshIndex 时对位移场做 3 轮邻域拉普拉斯平滑，消除跨关节折痕的相邻
//     顶点位移跳变（issue 014）；
//   · 只留关节邻域且 |Δ| > 1.5mm 的顶点（稀疏，几千顶点级）。
//
// 屈曲角的口径（2026-11-23 重构，肘扩展 + 运行时复开的前提）：
//   **几何夹角**，不是欧拉分量。欧拉在级联下互相污染（anatomy.ts 头注：
//   肩 y/z 一转，肘的 x 就不再是屈曲），求解过渡态更会出现「欧拉 x 很大而
//   实际折叠方向不同」的态 —— 2026-11-22 运行时叠加尖刺事故的状态层根因
//   之一（对拍测试 corrective-runtime-parity.spec.ts 证明帧代数无罪）。
//   读出 = 三骨链（parent→center→child）当前姿势下的骨向夹角 = 折叠角，
//   与姿势怎么解出来的无关 ✓。bin 姿势构造也用同一读出：在指定欧拉轴上
//   扫描 + 二分，找到几何折叠角 = bin 的欧拉值（bind 处已带放松弯的关节
//   —— 本模型肘 bind 折 46.9° —— 小于 bind 折的 bin 自动跳过）。
//
// 运行时：按当前几何折叠角在相邻 bin 间线性插值，把 Δbind 叠加到 base 位置
// （蒙皮前）。渲染与测试蒙皮走同一模块 → 门禁与实机同一事实源 ✓。
//
// 分层：矫正层只管**渲染体积**，碰撞云不改（云从 LBS bind 导出，代表碰撞
// 口径；矫正把渲染顶点往外推，云已经偏保守，不会出现「渲染穿模云说不穿」
// 的反向失真）✓。

import * as THREE from 'three'
import {
  BONE, JOINT_NAMES, foreArmBones, shinBones, thighBones, upperArmBones, type JointName,
} from './body.ts'
import type { JointRotations } from './poses.ts'
import { dualQuatOf, type DualQuat } from './dqs.ts'

/** 屈曲 bin（度）：大屈曲区间分段烘焙。低于 bind 折角的 bin 烘焙时自动跳过。
 *  首位 15°：叉腰/奔跑的肘额外折叠 ~36°（2026-11-23 实测），40° 起步的 bin
 *  在预设姿势上从不激活（等于白做），15° 让折痕顶点的混合修正吃到预设。 */
const BINS = [15, 40, 80, 120, 160]
/** 关节邻域半径（米）：塌缩发生在关节两侧 ~10cm 内。 */
const NEIGHBOR_RADIUS = 0.14
/** 烘焙迭代轮数：把「矫正后的残余」也收进来。 */
const BAKE_ITERS = 3
/** 稀疏化阈值（米）：1.5mm 以下的位移不值得存。 */
const MIN_DELTA = 0.0015
/** 位移场邻域平滑（issue 014）：拉普拉斯迭代次数与混合权重。 */
const SMOOTH_ITERS = 3
const SMOOTH_LAMBDA = 0.5
/**
 * 一维关节（膝 / 肘）单顶点矫正上限（米）。
 *
 * 矫正层只是渲染侧的折痕修补，不是几何重建：实测裸 DQS 的环带半径已经在 0.97 到 1.0
 * 之间，需要补的只是关节折痕附近的少量径向亏空；旧实现把 r1 压到接近 0 的顶点按
 * (r0 - r1) / r1 放大并做病态逆映射，单顶点可达 56 到 71mm，相邻顶点方向相反，
 * 手动摆姿势时把膝 / 肘网格撕成 7 到 13 倍面积的尖刺。8mm 约等于皮肤与皮下组织
 * 可承受的局部位移量级，既够把环带拉回门禁，也不会形成肉眼可见的突起。
 */
const JOINT_MAX_TOTAL = 0.008
/** bin 姿势扫描：欧拉轴上的步进（弧度）与二分轮数。 */
const SCAN_STEP = 0.1
const SCAN_MAX = 2.8
const BISECT_ITERS = 40

/** 矫正关节定义：屈曲 = flexChain 三骨的几何夹角，bin 在 flexAxis 欧拉轴上构造。 */
export interface CorrectiveJointSpec {
  joint: JointName
  /** 关节中心骨名（弯折点，邻域中心）。 */
  centerBone: string
  /** 参与混合的两根骨（近端 / 远端），方向与分层按这一对算。 */
  bones: [string, string]
  /**
   * 邻域顶点按「蒙皮权重里有这些骨」筛选（缺省 = bones）。
   *
   * 官方骨架在肢体中段多一根**扭转骨**（upperleg02 / lowerarm02 …），膝 / 肘附近的
   * 近端顶点权重挂在扭转骨上而不是近端骨上 —— 只按 bones 筛会漏掉整个近端邻域，
   * 矫正场缺一块（issue 010 Phase 1a）。
   */
  skinBones?: string[]
  /** 屈曲读出三骨链（parent→center→child），折叠角 = 骨向夹角。 */
  flexChain: [string, string, string]
  /** bin 姿势用的欧拉轴（肘实证 = z：0.58°折/° 全程单调；膝 = x 纯铰链）。 */
  flexAxis: 'x' | 'y' | 'z'
}

/** 烘焙输入：宿主提供骨架/蒙皮访问（测试夹具、运行时与离线预览各实现一份）。 */
export interface CorrectiveInput {
  /** bind 顶点位置（模型空间，米）。 */
  position: Float32Array
  vertexCount: number
  skinIndex: { getComponent(i: number, k: number): number }
  skinWeight: { getComponent(i: number, k: number): number }
  /** 骨名 → 骨下标（-1 = 无）。 */
  boneIndex(name: string): number
  /** bind 姿态下骨的位置（模型空间）。 */
  bindBonePos(boneIdx: number): THREE.Vector3
  /** **当前姿势**下骨的蒙皮矩阵（bind → pose，模型空间）。 */
  skinMatrixOf(boneIdx: number): THREE.Matrix4
  /** 摆到指定姿势（含根位复位；调用后宿主自行 updateMatrixWorld）。 */
  poseTo(joints: JointRotations): void
  /** 网格三角形索引（可选）：提供时对矫正位移场做邻域平滑，避免同一三角内
   *  相邻顶点位移方向相反把网格拉裂。 */
  meshIndex?: ArrayLike<number>
  /**
   * 惰性烘焙（球窝关节的 2D 格子）前后要摆回原姿势：返回一个「恢复」函数。
   *
   * 为什么需要：2D 格子有上百个，全量烘焙要 1 秒以上（morph 拖滑杆会卡），所以只在运行时
   * 用到哪个格子烘哪个。烘焙会临时把骨架摆到格子姿势，烘完必须摆回去，否则渲染与后续读数
   * 全错。缺省（不提供）= 不建球窝关节场（测试夹具要量肩 / 髋塌陷时必须提供）。
   */
  snapshotPose?(): () => void
  /**
   * 烘焙时量「蒙皮结果」用哪种混合公式（issue 010 Phase 4）：
   *   · `'lbs'`（缺省）= 线性混合，矫正场按 LBS 的塌陷量烘焙；
   *   · `'dqs'` = 双四元数混合（`dqs.ts` 同口径），矫正场按 DQS 的残余塌陷烘焙。
   * 运行时若切 DQS，矫正层必须用 `'dqs'` 重烘 —— 用 LBS 场叠在 DQS 上会过矫
   * （实测跪坐膝环带 1.054 = 鼓 5%）。
   */
  skinMode?: 'lbs' | 'dqs'
}

/** 运行时累计的骨位访问（几何折叠角读出；骨骼已摆到当前姿势）。 */
export interface CorrectiveAngleCtx {
  bonePos(name: string): THREE.Vector3
}

export interface CorrectiveLayer {
  indices: Int32Array
  /** 3 × indices.length，bind 空间位移（米）。 */
  offsets: Float32Array
}

export interface CorrectiveJointField {
  bins: number[]
  layers: CorrectiveLayer[]
  /** bind 姿势的几何折叠角基线（度）：键口径 = 新增折叠 = 当前折角 − 基线。
   *  本模型肘 bind 折 46.9°、膝 8.1°（放松式绑定），不扣基线的键会系统性
   *  偏大（2026-11-23 实测：kneel 矫正量掉 2.5% 就是这个原因）。 */
  bindFoldDeg: number
}

export interface CorrectiveData {
  /** 关节名 → bins（度，升序）与对应位移层。 */
  perJoint: Map<string, CorrectiveJointField>
  /** 球窝关节（肩 / 髋）的 2D 场：关节名 → 场（格子惰性烘焙）。 */
  ball: Map<string, CorrectiveBallField>
}

const tmpV = new THREE.Vector3()
const tmpV2 = new THREE.Vector3()
const tmpM = new THREE.Matrix4()
const tmpQ = new THREE.Quaternion()

/** LBS 蒙皮一个顶点（模型空间）。 */
function skinVertex(input: CorrectiveInput, i: number, bind: THREE.Vector3, out: THREE.Vector3): void {
  if (input.skinMode === 'dqs') { skinVertexDqs(input, i, bind, out); return }
  out.set(0, 0, 0)
  for (let k = 0; k < 4; k++) {
    const w = input.skinWeight.getComponent(i, k)
    if (w === 0) continue
    const b = input.skinIndex.getComponent(i, k)
    tmpV.copy(bind).applyMatrix4(input.skinMatrixOf(b))
    out.addScaledVector(tmpV, w)
  }
}

// ── DQS 烘焙支持（issue 010 Phase 4）──────────────────────────────────────
// 双四元数按骨缓存，姿势一变就作废（poseWith 统一走这里，保证缓存与骨矩阵同帧）。
let dqCacheInput: CorrectiveInput | null = null
let dqCache = new Map<number, DualQuat>()

function poseWith(input: CorrectiveInput, joints: JointRotations): void {
  input.poseTo(joints)
  dqCacheInput = input
  dqCache = new Map()
}

function dualQuatOfBone(input: CorrectiveInput, bone: number): DualQuat {
  if (dqCacheInput !== input) { dqCacheInput = input; dqCache = new Map() }
  let dq = dqCache.get(bone)
  if (dq === undefined) {
    dq = dualQuatOf(input.skinMatrixOf(bone))
    dqCache.set(bone, dq)
  }
  return dq
}

/** DQS 蒙皮一个顶点时混合后的实部旋转（与 `dqs.ts` 的 `skinDualQuat` 同口径：符号对齐 + 归一化）。 */
function blendedDqsQuat(input: CorrectiveInput, i: number): THREE.Quaternion | null {
  let qx = 0, qy = 0, qz = 0, qw = 0
  let first = true
  let refX = 0, refY = 0, refZ = 0, refW = 1
  for (let k = 0; k < 4; k++) {
    const w = input.skinWeight.getComponent(i, k)
    if (w === 0) continue
    const dq = dualQuatOfBone(input, input.skinIndex.getComponent(i, k))
    if (first) { refX = dq.r.x; refY = dq.r.y; refZ = dq.r.z; refW = dq.r.w; first = false }
    const sign = (refX * dq.r.x + refY * dq.r.y + refZ * dq.r.z + refW * dq.r.w) < 0 ? -1 : 1
    qx += sign * w * dq.r.x; qy += sign * w * dq.r.y; qz += sign * w * dq.r.z; qw += sign * w * dq.r.w
  }
  const len = Math.hypot(qx, qy, qz, qw)
  if (first || len < 1e-12) return null
  return new THREE.Quaternion(qx / len, qy / len, qz / len, qw / len)
}

/**
 * 姿势空间位移 → bind 空间位移（必须与实际蒙皮公式同口径）。
 *
 * LBS 对 bind 位移的线性映射是 B = ΣwᵢRᵢ；DQS 对 bind 位移是刚体映射，线性部分是
 * 混合后实部 q_blend 的旋转矩阵（正交）。两种口径不能混用：DQS 模式下若拿 LBS 的
 * ΣwR 求逆，高屈曲时该矩阵在折叠方向上的奇异值趋近 0，B⁻¹ 会把 1cm 量级的径向修正
 * 放大成 7cm 左右的 bind 位移，DQS 再把它当刚体位移直接打出去，形成膝关节撕裂 /
 * 鼓包（issue 010 实机回访）。
 */
function bindDeltaForPoseDelta(
  input: CorrectiveInput,
  i: number,
  delta: THREE.Vector3,
  lbsMinDet = 0,
): THREE.Vector3 | null {
  if (input.skinMode === 'dqs') {
    const q = blendedDqsQuat(input, i)
    if (q === null) return null
    return delta.clone().applyQuaternion(q.invert())
  }
  const B = blendedMap(input, i)
  const det = B.determinant()
  if (Math.abs(det) < lbsMinDet || Math.abs(det) < 1e-9) return null
  return delta.clone().applyMatrix3(B.invert())
}

/** DQS 蒙皮一个顶点（与 `dqs.ts` 的 `skinDualQuat` 同口径：符号对齐 + 归一化）。 */
function skinVertexDqs(input: CorrectiveInput, i: number, bind: THREE.Vector3, out: THREE.Vector3): void {
  let qx = 0, qy = 0, qz = 0, qw = 0
  let dx = 0, dy = 0, dz = 0, dw = 0
  let first = true
  let refX = 0, refY = 0, refZ = 0, refW = 1
  for (let k = 0; k < 4; k++) {
    const w = input.skinWeight.getComponent(i, k)
    if (w === 0) continue
    const dq = dualQuatOfBone(input, input.skinIndex.getComponent(i, k))
    if (first) { refX = dq.r.x; refY = dq.r.y; refZ = dq.r.z; refW = dq.r.w; first = false }
    const sign = (refX * dq.r.x + refY * dq.r.y + refZ * dq.r.z + refW * dq.r.w) < 0 ? -1 : 1
    qx += sign * w * dq.r.x; qy += sign * w * dq.r.y; qz += sign * w * dq.r.z; qw += sign * w * dq.r.w
    dx += sign * w * dq.d.x; dy += sign * w * dq.d.y; dz += sign * w * dq.d.z; dw += sign * w * dq.d.w
  }
  const len = Math.hypot(qx, qy, qz, qw)
  if (first || len < 1e-12) { out.copy(bind); return }
  qx /= len; qy /= len; qz /= len; qw /= len
  dx /= len; dy /= len; dz /= len; dw /= len
  // 平移 = 2 · (q_d · conj(q_r)).xyz
  const tx = 2 * (dw * -qx + dx * qw - dy * qz + dz * qy)
  const ty = 2 * (dw * -qy + dx * qz + dy * qw - dz * qx)
  const tz = 2 * (dw * -qz - dx * qy + dy * qx + dz * qw)
  tmpV.copy(bind).applyQuaternion(tmpQ.set(qx, qy, qz, qw))
  out.set(tmpV.x + tx, tmpV.y + ty, tmpV.z + tz)
}

/** **当前姿势**下骨的位置（模型空间）：bind 位经该骨蒙皮矩阵推导。
 *  ⚠ 不让宿主直接供位 —— 宿主容易给世界系（viewer 骨在 holder 下），与模型系
 *  的几何混用会在 holder 缩放下错位（corrective-runtime-parity.spec.ts 抓过）。 */
function posedBonePos(input: CorrectiveInput, name: string): THREE.Vector3 {
  const idx = input.boneIndex(name)
  return input.bindBonePos(idx).clone().applyMatrix4(input.skinMatrixOf(idx))
}

/** flexChain 三骨的当前几何折叠角（度）：两段骨向的夹角，伸直 = 0。 */
function flexDegOf(input: CorrectiveInput, spec: CorrectiveJointSpec): number {
  const p = posedBonePos(input, spec.flexChain[0])
  const c = posedBonePos(input, spec.flexChain[1])
  const ch = posedBonePos(input, spec.flexChain[2])
  const d1 = tmpV.copy(c).sub(p).normalize()
  const d2 = tmpV2.copy(ch).sub(c).normalize()
  const dot = THREE.MathUtils.clamp(d1.dot(d2), -1, 1)
  return (Math.acos(dot) * 180) / Math.PI
}

/** 把 spec.joint 的欧拉 flexAxis 摆到 a（其余关节全零），量折叠角。 */
function flexAt(input: CorrectiveInput, spec: CorrectiveJointSpec, a: number): number {
  const joints: JointRotations = {}
  for (const j of JOINT_NAMES) joints[j] = { x: 0, y: 0, z: 0 }
  joints[spec.joint] = { x: 0, y: 0, z: 0 }
  joints[spec.joint][spec.flexAxis] = a
  poseWith(input, joints)
  return flexDegOf(input, spec)
}

/** 从网格三角形索引构建顶点邻接表（只保留 verts 集合内的边）。 */
function buildAdjacency(input: CorrectiveInput, verts: readonly number[]): Map<number, number[]> | null {
  if (input.meshIndex === undefined) return null
  const set = new Set(verts)
  const neigh = new Map<number, number[]>()
  for (const i of verts) neigh.set(i, [])
  const idx = input.meshIndex
  for (let t = 0; t + 2 < idx.length; t += 3) {
    const a = idx[t], b = idx[t + 1], c = idx[t + 2]
    if (!set.has(a) || !set.has(b) || !set.has(c)) continue
    neigh.get(a)!.push(b, c)
    neigh.get(b)!.push(a, c)
    neigh.get(c)!.push(a, b)
  }
  return neigh
}

/** 对矫正位移场做邻域拉普拉斯平滑：消除跨关节折痕的相邻顶点位移跳变。 */
function smoothOffsets(
  acc: Map<number, THREE.Vector3>,
  verts: readonly number[],
  neigh: Map<number, number[]> | null,
): void {
  if (neigh === null) return
  for (let it = 0; it < SMOOTH_ITERS; it++) {
    const next = new Map<number, THREE.Vector3>()
    for (const i of verts) {
      const ns = neigh.get(i)!
      if (ns.length === 0) continue
      const avg = new THREE.Vector3()
      for (const j of ns) {
        const d = acc.get(j)
        if (d !== undefined) avg.add(d)
      }
      avg.multiplyScalar(1 / ns.length)
      const cur = acc.get(i)
      if (cur === undefined && avg.lengthSq() < 1e-12) continue
      const out = cur === undefined ? new THREE.Vector3() : cur.clone().multiplyScalar(1 - SMOOTH_LAMBDA)
      out.addScaledVector(avg, SMOOTH_LAMBDA)
      next.set(i, out)
    }
    acc.clear()
    for (const [i, d] of next) acc.set(i, d)
  }
}

/**
 * 烘焙矫正位移场（确定性：同网格同权重 → 逐位一致）。
 */
export function bakeCorrective(
  input: CorrectiveInput,
  specs: CorrectiveJointSpec[],
  ballSpecs: CorrectiveBallSpec[] = BALL_CORRECTIVE_SPECS,
): CorrectiveData {
  const perJoint = new Map<string, CorrectiveJointField>()
  for (const spec of specs) {
    const centerIdx = input.boneIndex(spec.centerBone)
    if (centerIdx < 0) continue
    const pairIdx = spec.bones.map((n) => input.boneIndex(n))
    if (pairIdx.some((i) => i < 0)) continue
    const skinIdx = (spec.skinBones ?? spec.bones).map((n) => input.boneIndex(n))
    if (skinIdx.some((i) => i < 0)) continue
    // 邻域顶点：bind 位置距关节中心 < RADIUS，且蒙皮权重里有 skinBones 里的骨
    const center = input.bindBonePos(centerIdx)
    const verts: number[] = []
    for (let i = 0; i < input.vertexCount; i++) {
      let inPair = false
      for (let k = 0; k < 4; k++) {
        if (input.skinWeight.getComponent(i, k) === 0) continue
        if (skinIdx.includes(input.skinIndex.getComponent(i, k))) { inPair = true; break }
      }
      if (!inPair) continue
      tmpV.set(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2])
      if (tmpV.distanceTo(center) > NEIGHBOR_RADIUS) continue
      verts.push(i)
    }
    if (verts.length === 0) continue
    // 先摆回绑定态（全零表）再量 bind 基线：宿主的当前姿势不可信
    // （离线预览在求解姿势里调进来；viewer 在烘焙收尾也会重摆当前姿势）
    poseWith(input, zeroPose())
    const bindFoldDeg = flexDegOf(input, spec)
    const bins: number[] = []
    const layers: CorrectiveLayer[] = []
    for (const binDeg of BINS) {
      const layer = bakeBin(input, spec, verts, binDeg, bindFoldDeg)
      if (layer === null) continue
      bins.push(binDeg)
      layers.push(layer)
    }
    if (layers.length > 0) perJoint.set(spec.joint, { bins, layers, bindFoldDeg })
  }
  const ball = new Map<string, CorrectiveBallField>()
  // 球窝场只在 **DQS** 渲染下建（2026-12-09 实测）：
  //   · 需要 snapshotPose 才能惰性烘焙（烘完摆回原姿势），没有就整段跳过；
  //   · LBS 下实测**过矫**：格子层的位移大（均值 14~18mm、封顶 45mm），在扭转不同的姿势上
  //     插值会撑出去（上臂根 1.13~1.31、大腿根 1.38）。DQS 的体积损失本来就小，层位移小，
  //     修正温和（实测肩 0.962~1.018、髋 0.996~1.004）。LBS 路径保持原样（无球窝场）。
  if (input.snapshotPose !== undefined && input.skinMode === 'dqs') {
    for (const spec of ballSpecs) {
      const field = makeBallField(input, spec)
      if (field !== null) ball.set(spec.joint, field)
    }
  }
  return { perJoint, ball }
}

/**
 * 烘一个 bin：在 spec.flexAxis 上扫描 + 二分出「新增折叠角（当前几何折角 −
 * bind 基线）= binDeg」的欧拉值，摆出纯屈曲姿势后迭代求 Δbind。
 *
 * 键口径 = 新增折叠（几何折角 − bindFoldDeg）：对纯欧拉轴关节（膝）这恰好
 * 还原「欧拉 = bin」的旧烘焙（bind 折角在纯轴态下随欧拉线性叠加）；对肘
 * 这意味着 bin 40 = 折到 86.9°（bind 已折 46.9°），低于基线的 bin 自然可达。
 */
function bakeBin(
  input: CorrectiveInput,
  spec: CorrectiveJointSpec,
  verts: number[],
  binDeg: number,
  bindFoldDeg: number,
): CorrectiveLayer | null {
  const targetDeg = bindFoldDeg + binDeg
  // 先确定折叠方向：±0.05 rad 哪边折角变大（肘 +z / 膝 +x，不写死）
  const dir = flexAt(input, spec, 0.05) >= flexAt(input, spec, -0.05) ? 1 : -1
  // 线性扫描找第一个跨过目标的区间
  let lo = 0
  let hi = -1
  for (let a = SCAN_STEP; a <= SCAN_MAX; a += SCAN_STEP) {
    if (flexAt(input, spec, dir * a) >= targetDeg) {
      lo = a - SCAN_STEP
      hi = a
      break
    }
  }
  if (hi < 0) return null // 量程内到不了该 bin（如肘的 160° bin）
  // 二分收紧
  for (let it = 0; it < BISECT_ITERS; it++) {
    const mid = (lo + hi) / 2
    if (flexAt(input, spec, dir * mid) >= targetDeg) hi = mid
    else lo = mid
  }
  poseWith(input, bindZero(spec, dir * ((lo + hi) / 2)))

  // 累计的 bind 位移（每顶点）
  const acc = new Map<number, THREE.Vector3>()
  const bindPos = new Map<number, THREE.Vector3>()
  // 理想归属：**几何归属骨**（顶点 bind 位置在关节平面的哪一侧），不是权重
  // 主导骨 —— 权重在关节过渡带会泄漏（大腿皮上的顶点小腿权重最大），「主导骨
  // 刚体」把泄漏顶点锁进折弯那侧 = 环带恢复不满（2026-11-23 实测 sit 93.6%
  // vs 几何归属 ~100%）。几何归属才是皮肤应有的跟随：膝上方的大腿皮跟大腿走，
  // 无论权重怎么泄。
  const parentIdx = input.boneIndex(spec.bones[0])
  const childIdx = input.boneIndex(spec.bones[1])
  const centerBind = input.bindBonePos(input.boneIndex(spec.centerBone))
  const parentBind = input.bindBonePos(parentIdx)
  const upDir = parentBind.clone().sub(centerBind).normalize()
  const sideOf = new Map<number, number>()
  for (const i of verts) {
    const p = tmpV.set(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2])
    sideOf.set(i, p.clone().sub(centerBind).dot(upDir) >= 0 ? parentIdx : childIdx)
  }
  for (const i of verts) {
    bindPos.set(i, new THREE.Vector3(
      input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2],
    ))
  }
  // 每个顶点的 bind 径向单位向量 uB 与半径基线 r0：相对**几何归属骨段轴线**
  // （大腿侧 = 父骨原点→关节中心；小腿侧 = 关节中心→child 骨原点）。
  // 关键：径向方向取 bind 几何并随归属骨刚体旋转到姿势，不取蒙皮后点到轴线的
  // 残差方向。DQS 在关节折痕处能把 r1 压到接近 0，旧实现用 (r0 - r1) / r1 放大
  // 残差方向，r1 的噪声会让相邻顶点沿相反方向被甩出 4 到 7cm（膝 / 肘尖刺）。
  // 方向由 bind 几何决定，偏差按上限夹住，再用与渲染同口径的逆映射写回 bind。
  const childBind = input.bindBonePos(input.boneIndex(spec.flexChain[2]))
  const r0 = new Map<number, number>()
  const uBind = new Map<number, THREE.Vector3>()
  const sideBoneIdx = new Map<number, number>()
  {
    const aP = parentBind, bP = centerBind
    const aC = centerBind, bC = childBind
    for (const i of verts) {
      const isParent = sideOf.get(i) === parentIdx
      const a = isParent ? aP : aC
      const b = isParent ? bP : bC
      const ab = tmpV.copy(b).sub(a).normalize()
      const p = bindPos.get(i)!
      const t = p.clone().sub(a).dot(ab)
      const perp = p.clone().sub(a).addScaledVector(ab, -t)
      const r = perp.length()
      r0.set(i, r)
      uBind.set(i, r > 1e-6 ? perp.multiplyScalar(1 / r) : new THREE.Vector3(0, 1, 0))
      sideBoneIdx.set(i, input.boneIndex(isParent ? spec.bones[0] : spec.bones[1]))
    }
  }
  for (let iter = 0; iter < BAKE_ITERS; iter++) {
    // 当前 bind = 原 bind + acc
    for (const i of verts) {
      const v = bindPos.get(i)!
      v.set(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2])
      const d = acc.get(i)
      if (d !== undefined) v.add(d)
    }
    for (const i of verts) {
      const r0i = r0.get(i)!
      if (r0i < 1e-4) continue
      const v = bindPos.get(i)!
      // 当前蒙皮公式（DQS 或 LBS）下的姿势点
      skinVertex(input, i, v, tmpV2)
      const skinned = tmpV2.clone()
      // 到摆好姿势的归属骨段轴线的垂直距离 r1；与 r0 的差就是需要回正的径向量
      const isParent = sideOf.get(i) === parentIdx
      const a = posedBonePos(input, isParent ? spec.bones[0] : spec.flexChain[1])
      const b = posedBonePos(input, isParent ? spec.flexChain[1] : spec.flexChain[2])
      const ab = tmpV.copy(b).sub(a).normalize()
      const t = skinned.clone().sub(a).dot(ab)
      const perp = skinned.clone().sub(a).addScaledVector(ab, -t)
      const r1 = perp.length()
      const diff = r0i - r1
      if (Math.abs(diff) <= 1e-4) continue
      const step = THREE.MathUtils.clamp(diff, -JOINT_MAX_TOTAL, JOINT_MAX_TOTAL)
      let dBind: THREE.Vector3
      if (input.skinMode === 'dqs') {
        // DQS 对 bind 偏移是刚体旋转 q_blend，且矫正方向与逆映射都用同一个
        // q_blend ⇒ 往返抵消，bind 空间就是沿 uBind 的纯径向位移。不能再按
        // 归属骨刚体转方向：邻接顶点跨关节折痕会被硬切到父 / 子骨，143° 膝屈
        // 时相邻顶点位移方向差可达 12mm，残余三角形被拉成 6 倍面积（issue 014）。
        const q = blendedDqsQuat(input, i)
        if (q === null) continue
        dBind = uBind.get(i)!.clone().multiplyScalar(step)
      } else {
        // 姿势空间的径向单位方向：bind 径向随归属骨刚体旋转（不依赖 r1 残差方向）
        const Mside = input.skinMatrixOf(sideBoneIdx.get(i)!)
        const uPose = uBind.get(i)!.clone().transformDirection(Mside)
        const delta = uPose.multiplyScalar(step)
        // 拉回 bind 空间：与实际蒙皮同口径（DQS = q_blend⁻¹；LBS = B⁻¹），并按同一上限约束
        const mapped = bindDeltaForPoseDelta(input, i, delta)
        if (mapped === null) continue
        dBind = mapped
        if (dBind.length() > JOINT_MAX_TOTAL) dBind.setLength(JOINT_MAX_TOTAL)
      }
      const prev = acc.get(i)
      if (prev === undefined) acc.set(i, dBind)
      else {
        prev.add(dBind)
        if (prev.length() > JOINT_MAX_TOTAL) prev.setLength(JOINT_MAX_TOTAL)
      }
    }
  }
  // 邻域平滑（issue 014）：跨关节折痕的相邻顶点可能一个补「塌陷」一个拉「鼓包」，
  // 直接写入会在 1 到 2cm 的三角形上造出 8 到 12mm 的位移跳变，把本来只是压扁的
  // 网格拉成 5 到 6 倍面积；平滑后再乘渐隐窗。
  smoothOffsets(acc, verts, buildAdjacency(input, verts))
  // 稀疏化输出：乘距离渐隐窗（半程内全量，到邻域边界平滑归零）—— 硬边界会让
  // 界内顶点与界外 0 位移邻居撕开网格（2026-11-23 跪坐实渲染踩过）。半径保持目标
  // 下修正量有界且跨邻居连续，全量半径推到 0.75R。
  const R_INNER = NEIGHBOR_RADIUS * 0.75
  const indices: number[] = []
  const offsets: number[] = []
  for (const [i, d] of acc) {
    const dist = tmpV.set(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2])
      .distanceTo(input.bindBonePos(input.boneIndex(spec.centerBone)))
    const t = THREE.MathUtils.clamp((dist - R_INNER) / (NEIGHBOR_RADIUS - R_INNER), 0, 1)
    const fade = 1 - t * t * (3 - 2 * t)
    const f = d.multiplyScalar(fade)
    if (f.length() < MIN_DELTA) continue
    indices.push(i)
    offsets.push(f.x, f.y, f.z)
  }
  if (indices.length === 0) return null
  return { indices: new Int32Array(indices), offsets: new Float32Array(offsets) }
}

/** bin 姿势的关节表：其余全零，仅 spec.joint 的 flexAxis = a。 */
function bindZero(spec: CorrectiveJointSpec, a: number): JointRotations {
  const joints: JointRotations = {}
  for (const j of JOINT_NAMES) joints[j] = { x: 0, y: 0, z: 0 }
  joints[spec.joint][spec.flexAxis] = a
  return joints
}

/** 全零关节表 = 本骨架的绑定姿态（a-pose）。烘焙前先摆到这，保证 bind 基线
 *  与邻域中心都在同一口径上量（宿主的当前姿势不可信）。 */
function zeroPose(): JointRotations {
  const joints: JointRotations = {}
  for (const j of JOINT_NAMES) joints[j] = { x: 0, y: 0, z: 0 }
  return joints
}

/**
 * 按当前几何折叠角把矫正位移叠加进 out（index → bind 空间位移）。
 *
 * 折叠角从 ctx 的**摆好的**骨骼位置量（三骨链夹角），与欧拉无关 —— 这是
 * 2026-11-22 运行时尖刺事故的机制修复：求解过渡态的欧拉分量不可信。
 * 角度在两 bin 之间：位移线性插值（索引取两层并集，缺层按零）；
 * 超出最大 bin：取最大 bin 层；低于最小 bin：不修（小角度塌缩可忽略）。
 */
export function accumulateCorrective(
  data: CorrectiveData,
  out: Map<number, THREE.Vector3>,
  ctx: CorrectiveAngleCtx,
): void {
  out.clear()
  const p = new THREE.Vector3()
  const c = new THREE.Vector3()
  const ch = new THREE.Vector3()
  const d1 = new THREE.Vector3()
  const d2 = new THREE.Vector3()
  for (const [joint, field] of data.perJoint) {
    // 折叠角按烘焙时的 flexChain 口径量（field 只存 bins；链在 spec 里，
    // 数据侧用关节名反查 —— 烘焙与累计来自同一份 SPEC 表，链一致 ✓）
    const spec = SPEC_BY_JOINT.get(joint)
    if (spec === undefined) continue
    p.copy(ctx.bonePos(spec.flexChain[0]))
    c.copy(ctx.bonePos(spec.flexChain[1]))
    ch.copy(ctx.bonePos(spec.flexChain[2]))
    d1.copy(c).sub(p).normalize()
    d2.copy(ch).sub(c).normalize()
    const dot = THREE.MathUtils.clamp(d1.dot(d2), -1, 1)
    // 新增折叠 = 当前几何折角 − bind 基线（与烘焙 bin 同口径）
    const angleDeg = (Math.acos(dot) * 180) / Math.PI - field.bindFoldDeg
    if (angleDeg < field.bins[0]) continue
    // 定位区间
    let lo = field.bins.length - 1
    let hi = field.bins.length - 1
    let t = 1
    for (let b = 0; b < field.bins.length - 1; b++) {
      if (angleDeg >= field.bins[b] && angleDeg <= field.bins[b + 1]) {
        lo = b
        hi = b + 1
        t = (angleDeg - field.bins[b]) / (field.bins[b + 1] - field.bins[b])
        break
      }
    }
    const layerLo = field.layers[lo]
    const layerHi = field.layers[hi]
    // 索引并集（两层数组都小，线性查足够）
    for (let a = 0; a < layerLo.indices.length; a++) {
      const idx = layerLo.indices[a]
      const o = new THREE.Vector3(
        layerLo.offsets[a * 3], layerLo.offsets[a * 3 + 1], layerLo.offsets[a * 3 + 2],
      )
      if (layerHi !== layerLo) {
        const hIdx = layerHi.indices.indexOf(idx)
        const h = hIdx >= 0
          ? new THREE.Vector3(
              layerHi.offsets[hIdx * 3], layerHi.offsets[hIdx * 3 + 1], layerHi.offsets[hIdx * 3 + 2],
            )
          : new THREE.Vector3()
        o.lerp(h, t)
      }
      const ex = out.get(idx)
      if (ex === undefined) out.set(idx, o)
      else ex.add(o)
    }
    if (layerHi !== layerLo) {
      for (let a = 0; a < layerHi.indices.length; a++) {
        const idx = layerHi.indices[a]
        if (layerLo.indices.indexOf(idx) >= 0) continue // 上面已处理
        const o = new THREE.Vector3(
          layerHi.offsets[a * 3], layerHi.offsets[a * 3 + 1], layerHi.offsets[a * 3 + 2],
        ).multiplyScalar(t)
        const ex = out.get(idx)
        if (ex === undefined) out.set(idx, o)
        else ex.add(o)
      }
    }
  }
  for (const field of data.ball.values()) {
    accumulateBall(field, out, ctx)
  }
}

/** 膝的矫正规格（几何读出：髋→膝→踝三骨链；bin 在欧拉 x 上构造，纯铰链）。 */
export const KNEE_CORRECTIVE_SPECS: CorrectiveJointSpec[] = [
  {
    joint: 'kneeL', centerBone: BONE.legL, bones: [BONE.upLegL, BONE.legL],
    skinBones: [...thighBones('Left'), ...shinBones('Left')],
    flexChain: [BONE.upLegL, BONE.legL, BONE.footL], flexAxis: 'x',
  },
  {
    joint: 'kneeR', centerBone: BONE.legR, bones: [BONE.upLegR, BONE.legR],
    skinBones: [...thighBones('Right'), ...shinBones('Right')],
    flexChain: [BONE.upLegR, BONE.legR, BONE.footR], flexAxis: 'x',
  },
]

/** 肘的矫正规格（009 实机验收「叉腰关节压扁」扩展）：屈曲轴实证 = 欧拉 z
 *  （0.58°折/° 全程单调，探针 2026-11-23）；bind 前臂自带 46.9° 放松弯，
 *  bin 键 = 新增折叠（bin 40 = 折到 86.9°），160° bin 超量程自动跳过。 */
export const ELBOW_CORRECTIVE_SPECS: CorrectiveJointSpec[] = [
  {
    joint: 'elbowL', centerBone: BONE.foreArmL, bones: [BONE.armL, BONE.foreArmL],
    skinBones: [...upperArmBones('Left'), ...foreArmBones('Left')],
    flexChain: [BONE.armL, BONE.foreArmL, BONE.handL], flexAxis: 'z',
  },
  {
    joint: 'elbowR', centerBone: BONE.foreArmR, bones: [BONE.armR, BONE.foreArmR],
    skinBones: [...upperArmBones('Right'), ...foreArmBones('Right')],
    flexChain: [BONE.armR, BONE.foreArmR, BONE.handR], flexAxis: 'z',
  },
]

/** 规格 → 关节名反查表（accumulate 按 field 关节名找回 flexChain）。 */
const SPEC_BY_JOINT = new Map<string, CorrectiveJointSpec>()
for (const s of [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS]) SPEC_BY_JOINT.set(s.joint, s)

// ── 球窝关节的 2D 矫正（肩 / 髋，issue 010 Phase 4 余项）──────────────────────
//
// 膝 / 肘是铰链：塌陷只随屈曲角变，1D bin 够用。肩 / 髋是球窝：手臂 / 大腿指向哪里都塌，
// 实测（LBS）上臂根最差 0.886（run）、大腿根 0.856（sit），1D 键覆盖不了。所以键取两个：
//   · 键 1 = 仰角：肢体方向与「下垂方向」（父参考系 −up）的夹角，0 = 垂下，180 = 举过头顶；
//   · 键 2 = 方位角：肢体方向在水平面内相对「正前」的方位，0 = 前、+90 = 该侧外侧、±180 = 后。
// 两个键都从**摆好的骨位**量（父参考系 = up 骨对 + lateral 骨对），与欧拉无关（欧拉在级联下
// 互相污染，见文件头注）✓。
//
// 格子惰性烘焙：4 个关节 × 6 × 8 = 192 个格子，全量烘 1 秒以上（morph 拖滑杆会卡），
// 改成「用到哪个烘哪个」（每格 ~5ms，一次性），靠 `CorrectiveInput.snapshotPose` 烘完摆回原姿势。
// 每格是 (输入, 规格, i, j) 的纯函数 ⇒ 确定性 ✓。
//
// 修正目标与 1D 场同源：把「肢体侧邻域顶点」到远端骨段轴的垂直距离恢复到 bind 半径，
// 再用混合蒙皮映射 B⁻¹ 拉回 bind 空间。只管肢体侧（沿肢体轴 ≥ 1.5cm 的顶点）：肩盖 / 臀
// 不是绕肢体轴的圆柱，给它们「恢复半径」没有定义。

export type CorrectiveAxis = 'x' | 'y' | 'z'

export interface CorrectiveBallSpec {
  joint: JointName
  /** 关节中心骨（肩 = armL / 髋 = upLegL）。 */
  centerBone: string
  /** 远端骨（半径轴的远端：肘 / 膝）。 */
  distalBone: string
  /** 邻域顶点筛选骨集。 */
  skinBones: string[]
  /** 父参考系：up = bonePos(up[1]) − bonePos(up[0])；lateral = bonePos(lateral[1]) − bonePos(lateral[0])，指向该侧外侧。 */
  up: [string, string]
  lateral: [string, string]
  /** 烘焙时摆姿势用的两个欧拉轴（求解器自己搜，不写死语义）。 */
  axes: [CorrectiveAxis, CorrectiveAxis]
  /** [仰角 bins, 方位角 bins]（度，升序）。 */
  bins: [number[], number[]]
}

export interface CorrectiveBallField {
  spec: CorrectiveBallSpec
  bins1: number[]
  bins2: number[]
  /** cells[i * bins2.length + j]：undefined = 还没烘，null = 这个姿势到不了。 */
  cells: (CorrectiveLayer | null | undefined)[]
  /** 取格子（必要时烘焙）。 */
  cell(i: number, j: number): CorrectiveLayer | null
}

/** 仰角 bins：15° 起步（0° 附近方位角无定义），到 165°（举过头顶）。 */
const BALL_ELEV_BINS = [15, 45, 75, 105, 135, 165]
/** 方位角 bins：8 个方向（−180 与 +180 是同一个方向，运行时把 > 135° 的折回 −180 侧）。 */
const BALL_AZ_BINS = [-180, -135, -90, -45, 0, 45, 90, 135]
/** 只管肢体侧：沿肢体轴至少 1.5cm（关节缝本身是过渡带）。 */
const BALL_MIN_T = 0.015
/** 球窝关节单轮修正量上限（米）与一个格子层里的总位移上限（米）：与一维场同量级，
 *  只修补环带塌缩，不允许把肩 / 髋皮肤推成尖刺。 */
const BALL_MAX_STEP = 0.006
const BALL_MAX_TOTAL = 0.010

/** 读球窝关节的两个键（度）。`pos` 给骨名 → 摆好的骨位。 */
function ballKeysOf(
  pos: (name: string) => THREE.Vector3,
  spec: CorrectiveBallSpec,
): [number, number] {
  const up = pos(spec.up[1]).clone().sub(pos(spec.up[0])).normalize()
  const latRaw = pos(spec.lateral[1]).clone().sub(pos(spec.lateral[0]))
  const lat = latRaw.addScaledVector(up, -latRaw.dot(up)).normalize()
  const fwd = new THREE.Vector3().crossVectors(lat, up).normalize()
  const d = pos(spec.distalBone).clone().sub(pos(spec.centerBone)).normalize()
  const elev = (Math.acos(THREE.MathUtils.clamp(-d.dot(up), -1, 1)) * 180) / Math.PI
  const az = (Math.atan2(d.dot(lat), d.dot(fwd)) * 180) / Math.PI
  return [elev, az]
}

function wrapDeg(d: number): number {
  let v = d
  while (v > 180) v -= 360
  while (v < -180) v += 360
  return v
}

/** 混合蒙皮映射 B = Σ wᵢ·Rᵢ（3×3）。 */
function blendedMap(input: CorrectiveInput, i: number): THREE.Matrix3 {
  const B = new THREE.Matrix3()
  B.elements.fill(0)
  const Bi = new THREE.Matrix3()
  for (let k = 0; k < 4; k++) {
    const w = input.skinWeight.getComponent(i, k)
    if (w === 0) continue
    Bi.setFromMatrix4(input.skinMatrixOf(input.skinIndex.getComponent(i, k)))
    for (let c = 0; c < 9; c++) B.elements[c] += w * Bi.elements[c]
  }
  return B
}

interface BallPrep {
  verts: number[]
  adjacency: Map<number, number[]> | null
  /** 各顶点到远端骨段轴的 bind 半径。 */
  r0: Map<number, number>
  /** bind 径向单位向量（随肢体骨刚体旋转，不随蒙皮后残差方向翻转）。 */
  uBind: Map<number, THREE.Vector3>
}

function ballPrep(input: CorrectiveInput, spec: CorrectiveBallSpec): BallPrep {
  const center = input.bindBonePos(input.boneIndex(spec.centerBone))
  const distal = input.bindBonePos(input.boneIndex(spec.distalBone))
  const axis = distal.clone().sub(center).normalize()
  const skinIdx = spec.skinBones.map((n) => input.boneIndex(n))
  const verts: number[] = []
  const r0 = new Map<number, number>()
  const uBind = new Map<number, THREE.Vector3>()
  const rel = new THREE.Vector3()
  for (let i = 0; i < input.vertexCount; i++) {
    let inSet = false
    for (let k = 0; k < 4; k++) {
      if (input.skinWeight.getComponent(i, k) === 0) continue
      if (skinIdx.includes(input.skinIndex.getComponent(i, k))) { inSet = true; break }
    }
    if (!inSet) continue
    rel.set(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2]).sub(center)
    if (rel.length() > NEIGHBOR_RADIUS) continue
    const t = rel.dot(axis)
    if (t < BALL_MIN_T) continue
    const perp = rel.addScaledVector(axis, -t)
    const r = perp.length()
    if (r < 1e-4) continue
    verts.push(i)
    r0.set(i, r)
    uBind.set(i, perp.clone().multiplyScalar(1 / r))
  }
  return { verts, adjacency: buildAdjacency(input, verts), r0, uBind }
}

/** 求「仰角 = elev、方位角 = az」的欧拉姿势：粗搜 + 有限差分牛顿。到不了返回 null。 */
function solveBallPose(
  input: CorrectiveInput,
  spec: CorrectiveBallSpec,
  elev: number,
  az: number,
): { a: number; b: number } | null {
  const measure = (a: number, b: number): [number, number] => {
    const joints = zeroPose()
    joints[spec.joint][spec.axes[0]] = a
    joints[spec.joint][spec.axes[1]] = b
    poseWith(input, joints)
    return ballKeysOf((n) => posedBonePos(input, n), spec)
  }
  const err = (a: number, b: number): [number, number] => {
    const [e, z] = measure(a, b)
    return [e - elev, wrapDeg(z - az)]
  }
  let bestA = 0
  let bestB = 0
  let bestErr = Infinity
  const N = 8
  for (let i = 0; i <= N; i++) {
    for (let j = 0; j <= N; j++) {
      const a = -Math.PI + (2 * Math.PI * i) / N
      const b = -Math.PI + (2 * Math.PI * j) / N
      const [de, dz] = err(a, b)
      const n = Math.hypot(de, dz)
      if (n < bestErr) { bestErr = n; bestA = a; bestB = b }
    }
  }
  let a = bestA
  let b = bestB
  for (let it = 0; it < 14; it++) {
    const [e0, z0] = err(a, b)
    if (Math.hypot(e0, z0) < 0.75) break
    const h = 0.02
    const [ea, za] = err(a + h, b)
    const [eb, zb] = err(a, b + h)
    const j11 = (ea - e0) / h
    const j12 = (eb - e0) / h
    const j21 = (za - z0) / h
    const j22 = (zb - z0) / h
    const det = j11 * j22 - j12 * j21
    if (Math.abs(det) < 1e-6) break
    let da = -(j22 * e0 - j12 * z0) / det
    let db = -(-j21 * e0 + j11 * z0) / det
    const step = Math.hypot(da, db)
    if (step > 0.5) { da *= 0.5 / step; db *= 0.5 / step }
    a += da
    b += db
  }
  const [e1, z1] = err(a, b)
  if (Math.hypot(e1, z1) > 3) return null
  return { a, b }
}

function bakeBallCell(
  input: CorrectiveInput,
  spec: CorrectiveBallSpec,
  prep: BallPrep,
  elev: number,
  az: number,
): CorrectiveLayer | null {
  if (prep.verts.length === 0) return null
  const sol = solveBallPose(input, spec, elev, az)
  if (sol === null) return null
  const joints = zeroPose()
  joints[spec.joint][spec.axes[0]] = sol.a
  joints[spec.joint][spec.axes[1]] = sol.b
  poseWith(input, joints)
  const acc = new Map<number, THREE.Vector3>()
  const centerBoneIdx = input.boneIndex(spec.centerBone)
  for (let iter = 0; iter < BAKE_ITERS; iter++) {
    const a = posedBonePos(input, spec.centerBone)
    const b = posedBonePos(input, spec.distalBone)
    const ab = b.clone().sub(a).normalize()
    for (const i of prep.verts) {
      const bind = new THREE.Vector3(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2])
      const d = acc.get(i)
      if (d !== undefined) bind.add(d)
      skinVertex(input, i, bind, tmpV2)
      const skinned = tmpV2.clone()
      const t = skinned.clone().sub(a).dot(ab)
      const perp = skinned.clone().sub(a).addScaledVector(ab, -t)
      const r1 = perp.length()
      const r0 = prep.r0.get(i)!
      // 径向方向由 bind 几何经肢体骨刚体旋转得到（旧实现用 (r0-r1)/r1 放大残差
      // 方向，r1→0 时方向翻转 → 尖刺）；塌缩与鼓包都按同一稳定方向回正，并按上限夹住。
      const diff = r0 - r1
      if (Math.abs(diff) <= 1e-4) continue
      const Mside = input.skinMatrixOf(centerBoneIdx)
      const uPose = prep.uBind.get(i)!.clone().transformDirection(Mside)
      const delta = uPose.multiplyScalar(THREE.MathUtils.clamp(diff, -BALL_MAX_STEP, BALL_MAX_STEP))
      const dBind = bindDeltaForPoseDelta(input, i, delta, 0.25)
      if (dBind === null) continue
      if (dBind.length() > BALL_MAX_TOTAL) dBind.setLength(BALL_MAX_TOTAL)
      const prev = acc.get(i)
      if (prev === undefined) acc.set(i, dBind)
      else {
        prev.add(dBind)
        if (prev.length() > BALL_MAX_TOTAL) prev.setLength(BALL_MAX_TOTAL)
      }
    }
  }
  smoothOffsets(acc, prep.verts, prep.adjacency)
  const R_INNER = NEIGHBOR_RADIUS * 0.75
  const center = input.bindBonePos(input.boneIndex(spec.centerBone))
  const indices: number[] = []
  const offsets: number[] = []
  for (const [i, d] of acc) {
    const dist = new THREE.Vector3(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2])
      .distanceTo(center)
    const t = THREE.MathUtils.clamp((dist - R_INNER) / (NEIGHBOR_RADIUS - R_INNER), 0, 1)
    const fade = 1 - t * t * (3 - 2 * t)
    const f = d.multiplyScalar(fade)
    if (f.length() > BALL_MAX_TOTAL) f.setLength(BALL_MAX_TOTAL)
    if (f.length() < MIN_DELTA) continue
    indices.push(i)
    offsets.push(f.x, f.y, f.z)
  }
  if (indices.length === 0) return null
  return { indices: new Int32Array(indices), offsets: new Float32Array(offsets) }
}

/** 把 v 插进升序 bins（与已有 bin 相差 < 3° 时不插）。 */
function mergeBins(bins: number[], v: number): number[] {
  if (bins.some((b) => Math.abs(b - v) < 3)) return bins.slice()
  return [...bins, v].sort((x, y) => x - y)
}

function makeBallField(input: CorrectiveInput, spec: CorrectiveBallSpec): CorrectiveBallField | null {
  if (input.boneIndex(spec.centerBone) < 0 || input.boneIndex(spec.distalBone) < 0) return null
  if (spec.skinBones.some((n) => input.boneIndex(n) < 0)) return null
  const prep = ballPrep(input, spec)
  if (prep.verts.length === 0) return null
  // 把 bind 姿势的键插进 bins：否则绑定姿态落在两个格子之间，插值会把邻居格子的位移漏进来
  // （实测 a-pose 环带被撑到 1.509）。有了 bind 键这一格，静止姿态的修正量才是 0 ✓。
  poseWith(input, zeroPose())
  const [bindElev, bindAz] = ballKeysOf((n) => posedBonePos(input, n), spec)
  const bins1 = mergeBins(spec.bins[0], bindElev)
  const bins2 = mergeBins(spec.bins[1], bindAz)
  const cells: (CorrectiveLayer | null | undefined)[] = new Array(bins1.length * bins2.length).fill(undefined)
  const field: CorrectiveBallField = {
    spec,
    bins1,
    bins2,
    cells,
    cell(i: number, j: number): CorrectiveLayer | null {
      const k = i * bins2.length + j
      const cur = cells[k]
      if (cur !== undefined) return cur
      const restore = input.snapshotPose?.()
      const layer = bakeBallCell(input, spec, prep, bins1[i], bins2[j])
      restore?.()
      dqCacheInput = null
      cells[k] = layer
      return layer
    },
  }
  return field
}

/** 在升序 bins 里定位：返回 [lo, hi, t]（超出两端时夹住）。 */
function locateBin(bins: number[], v: number): [number, number, number] {
  const last = bins.length - 1
  if (v <= bins[0]) return [0, 0, 0]
  if (v >= bins[last]) return [last, last, 0]
  for (let b = 0; b < last; b++) {
    if (v >= bins[b] && v <= bins[b + 1]) {
      return [b, b + 1, (v - bins[b]) / (bins[b + 1] - bins[b])]
    }
  }
  return [last, last, 0]
}

function accumulateBall(
  field: CorrectiveBallField,
  out: Map<number, THREE.Vector3>,
  ctx: CorrectiveAngleCtx,
): void {
  const [elev, azRaw] = ballKeysOf((n) => ctx.bonePos(n), field.spec)
  if (elev < field.bins1[0]) return // 小角度不修（与 1D 场一致）
  // 方位角 > 最大 bin 时折回 −180 侧（−180 与 +180 是同一个方向）
  const az = azRaw > field.bins2[field.bins2.length - 1] ? azRaw - 360 : azRaw
  const [i0, i1, t1] = locateBin(field.bins1, elev)
  const [j0, j1, t2] = locateBin(field.bins2, az)
  const sum = new Map<number, THREE.Vector3>()
  const corners: [number, number, number][] = [
    [i0, j0, (1 - t1) * (1 - t2)],
    [i1, j0, t1 * (1 - t2)],
    [i0, j1, (1 - t1) * t2],
    [i1, j1, t1 * t2],
  ]
  for (const [ci, cj, w] of corners) {
    if (w <= 1e-6) continue
    const layer = field.cell(ci, cj)
    if (layer === null) continue
    for (let k = 0; k < layer.indices.length; k++) {
      const idx = layer.indices[k]
      const v = sum.get(idx)
      const o = new THREE.Vector3(
        layer.offsets[k * 3] * w, layer.offsets[k * 3 + 1] * w, layer.offsets[k * 3 + 2] * w,
      )
      if (v === undefined) sum.set(idx, o)
      else v.add(o)
    }
  }
  for (const [idx, o] of sum) {
    const ex = out.get(idx)
    if (ex === undefined) out.set(idx, o)
    else ex.add(o)
  }
}

/** 肩 / 髋的 2D 矫正规格（issue 010 Phase 4 余项）。 */
export const BALL_CORRECTIVE_SPECS: CorrectiveBallSpec[] = [
  {
    joint: 'shoulderL', centerBone: BONE.armL, distalBone: BONE.foreArmL,
    skinBones: [...upperArmBones('Left'), BONE.clavicleL, BONE.scapulaL],
    up: [BONE.spine3, BONE.neck], lateral: [BONE.armR, BONE.armL], axes: ['x', 'z'],
    bins: [BALL_ELEV_BINS, BALL_AZ_BINS],
  },
  {
    joint: 'shoulderR', centerBone: BONE.armR, distalBone: BONE.foreArmR,
    skinBones: [...upperArmBones('Right'), BONE.clavicleR, BONE.scapulaR],
    up: [BONE.spine3, BONE.neck], lateral: [BONE.armL, BONE.armR], axes: ['x', 'z'],
    bins: [BALL_ELEV_BINS, BALL_AZ_BINS],
  },
  {
    joint: 'hipL', centerBone: BONE.upLegL, distalBone: BONE.legL,
    skinBones: [...thighBones('Left'), BONE.pelvisL],
    up: [BONE.hips, BONE.spine], lateral: [BONE.upLegR, BONE.upLegL], axes: ['x', 'z'],
    bins: [BALL_ELEV_BINS, BALL_AZ_BINS],
  },
  {
    joint: 'hipR', centerBone: BONE.upLegR, distalBone: BONE.legR,
    skinBones: [...thighBones('Right'), BONE.pelvisR],
    up: [BONE.hips, BONE.spine], lateral: [BONE.upLegL, BONE.upLegR], axes: ['x', 'z'],
    bins: [BALL_ELEV_BINS, BALL_AZ_BINS],
  },
]
