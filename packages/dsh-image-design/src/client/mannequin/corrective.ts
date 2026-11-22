// 解剖矫正层（issue 009 Phase 2）：LBS 大屈曲的「糖果纸」体积塌缩修正。
//
// 现象与根因见 tests/pose-collapse.spec.ts 的头注：关节处顶点被两骨权重平均
// 拉向骨轴交点 → 关节「压扁」（修权重后跪坐膝仍有 ~0.90，是 LBS 的固有极限）。
//
// 修法（corrective morph 的测试内烘焙变体，不外置资产）：
//   · 对关节 j 的屈曲角 bin θ：摆出纯屈曲姿势，LBS 蒙皮一次；
//   · 「理想体积」= 每顶点按**主导骨单骨刚体**蒙皮（不混合 → 不塌）；
//   · Δpose = 理想 − LBS（模型空间位移），迭代 3 轮（把残余也收进来）；
//   · Δbind = 主导骨蒙皮矩阵 3×3 逆 × Δpose（拉回绑定空间：位移必须写在
//     蒙皮**前**的位置上，蒙皮后才能落回理想位置）；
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
import { BONE, JOINT_NAMES, type JointName } from './body.ts'
import type { JointRotations } from './poses.ts'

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
/** bin 姿势扫描：欧拉轴上的步进（弧度）与二分轮数。 */
const SCAN_STEP = 0.1
const SCAN_MAX = 2.8
const BISECT_ITERS = 40

/** 矫正关节定义：屈曲 = flexChain 三骨的几何夹角，bin 在 flexAxis 欧拉轴上构造。 */
export interface CorrectiveJointSpec {
  joint: JointName
  /** 关节中心骨名（弯折点，邻域中心）。 */
  centerBone: string
  /** 参与混合的两根骨（近端 / 远端），邻域顶点按主导骨 ∈ 此对筛选。 */
  bones: [string, string]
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
}

const tmpV = new THREE.Vector3()
const tmpV2 = new THREE.Vector3()
const tmpM = new THREE.Matrix4()

/** LBS 蒙皮一个顶点（模型空间）。 */
function skinVertex(input: CorrectiveInput, i: number, bind: THREE.Vector3, out: THREE.Vector3): void {
  out.set(0, 0, 0)
  for (let k = 0; k < 4; k++) {
    const w = input.skinWeight.getComponent(i, k)
    if (w === 0) continue
    const b = input.skinIndex.getComponent(i, k)
    tmpV.copy(bind).applyMatrix4(input.skinMatrixOf(b))
    out.addScaledVector(tmpV, w)
  }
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
  input.poseTo(joints)
  return flexDegOf(input, spec)
}

/**
 * 烘焙矫正位移场（确定性：同网格同权重 → 逐位一致）。
 */
export function bakeCorrective(input: CorrectiveInput, specs: CorrectiveJointSpec[]): CorrectiveData {
  const perJoint = new Map<string, CorrectiveJointField>()
  for (const spec of specs) {
    const centerIdx = input.boneIndex(spec.centerBone)
    if (centerIdx < 0) continue
    const pairIdx = spec.bones.map((n) => input.boneIndex(n))
    if (pairIdx.some((i) => i < 0)) continue
    // 邻域顶点：bind 位置距关节中心 < RADIUS，主导骨 ∈ 混合对
    const center = input.bindBonePos(centerIdx)
    const verts: number[] = []
    for (let i = 0; i < input.vertexCount; i++) {
      let inPair = false
      for (let k = 0; k < 4; k++) {
        if (input.skinWeight.getComponent(i, k) === 0) continue
        if (pairIdx.includes(input.skinIndex.getComponent(i, k))) { inPair = true; break }
      }
      if (!inPair) continue
      tmpV.set(input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2])
      if (tmpV.distanceTo(center) > NEIGHBOR_RADIUS) continue
      verts.push(i)
    }
    if (verts.length === 0) continue
    // 先摆回绑定态（全零表）再量 bind 基线：宿主的当前姿势不可信
    // （离线预览在求解姿势里调进来；viewer 在烘焙收尾也会重摆当前姿势）
    input.poseTo(zeroPose())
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
  return { perJoint }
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
  input.poseTo(bindZero(spec, dir * ((lo + hi) / 2)))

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
  // 各顶点的 bind 半径基线 r0：到**几何归属骨段轴线**（大腿侧 = 父骨原点→关节
  // 中心；小腿侧 = 关节中心→child 骨原点）的垂直距离。「塌缩」= 蒙皮后这个半径
  // 缩水（糖果纸），矫正 = 恢复半径。
  // ⚠ 理想目标的历史教训（2026-11-23）：「主导骨/几何归属骨单骨刚体位」不适定
  //   —— 权重泄漏 48% 的大腿皮顶点被拉到折弯那侧刚体位要移 150mm，邻居几乎不动
  //   （解本身逐位精确，目标跨邻居不连续）→ 网格撕裂成大薄面。半径保持的目标
  //   跨邻居连续、量级有界（≤塌缩量），且与环带门禁度量同源 ✓。
  const childBind = input.bindBonePos(input.boneIndex(spec.flexChain[2]))
  const r0 = new Map<number, number>()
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
      r0.set(i, perp.length())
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
      const v = bindPos.get(i)!
      // LBS 结果（蒙皮位置）
      skinVertex(input, i, v, tmpV2)
      const lbs = tmpV2.clone()
      // 半径恢复目标（模型空间）：把该顶点到**摆好姿势的归属骨段轴线**的垂直
      // 距离恢复到 r0
      const isParent = sideOf.get(i) === parentIdx
      const a = posedBonePos(input, isParent ? spec.bones[0] : spec.flexChain[1])
      const b = posedBonePos(input, isParent ? spec.flexChain[1] : spec.flexChain[2])
      const ab = tmpV.copy(b).sub(a).normalize()
      const t = lbs.clone().sub(a).dot(ab)
      const perp = lbs.clone().sub(a).addScaledVector(ab, -t)
      const r1 = perp.length()
      if (r1 < 1e-6) continue // 蒙皮后在轴上，无径向意义
      const delta = perp.multiplyScalar((r0.get(i)! - r1) / r1)
      // 拉回 bind 空间：**混合蒙皮映射** B = Σ wᵢ·Rᵢ（bind 位移 d 经蒙皮后的
      // 实际线性作用），d = B⁻¹·delta 一步精确解。
      // ⚠ 2026-11-23 两处修正：① 旧实现用主导骨 R_dom⁻¹ 近似 —— 只在单骨顶点
      //   成立，强混合顶点每轮过冲；② Matrix3() 构造初始为**单位阵**，累加前
      //   必须清零（B = I + ΣwR 是错的映射，det 实测 2.03，凸组合必 ≤ 1），
      //   曾发散出 100~700mm 的毒顶点。环带门禁量的是收敛好的顶点所以一直绿，
      //   毒顶点在运行时按姿势施放 = 2026-11-22 坐姿尖刺事故的真正根因
      //   （corrective-runtime-parity.spec.ts 已排除帧代数）。
      const B = new THREE.Matrix3()
      B.elements[0] = 0; B.elements[1] = 0; B.elements[2] = 0
      B.elements[3] = 0; B.elements[4] = 0; B.elements[5] = 0
      B.elements[6] = 0; B.elements[7] = 0; B.elements[8] = 0
      const Bi = new THREE.Matrix3()
      for (let k = 0; k < 4; k++) {
        const w = input.skinWeight.getComponent(i, k)
        if (w === 0) continue
        const b = input.skinIndex.getComponent(i, k)
        Bi.setFromMatrix4(input.skinMatrixOf(b))
        B.elements[0] += w * Bi.elements[0]; B.elements[1] += w * Bi.elements[1]
        B.elements[2] += w * Bi.elements[2]
        B.elements[3] += w * Bi.elements[3]; B.elements[4] += w * Bi.elements[4]
        B.elements[5] += w * Bi.elements[5]
        B.elements[6] += w * Bi.elements[6]; B.elements[7] += w * Bi.elements[7]
        B.elements[8] += w * Bi.elements[8]
      }
      const dBind = delta.applyMatrix3(B.clone().invert())
      const prev = acc.get(i)
      if (prev === undefined) acc.set(i, dBind)
      else prev.add(dBind)
    }
  }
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
}

/** 膝的矫正规格（几何读出：髋→膝→踝三骨链；bin 在欧拉 x 上构造，纯铰链）。 */
export const KNEE_CORRECTIVE_SPECS: CorrectiveJointSpec[] = [
  {
    joint: 'kneeL', centerBone: BONE.legL, bones: [BONE.upLegL, BONE.legL],
    flexChain: [BONE.upLegL, BONE.legL, BONE.footL], flexAxis: 'x',
  },
  {
    joint: 'kneeR', centerBone: BONE.legR, bones: [BONE.upLegR, BONE.legR],
    flexChain: [BONE.upLegR, BONE.legR, BONE.footR], flexAxis: 'x',
  },
]

/** 肘的矫正规格（009 实机验收「叉腰关节压扁」扩展）：屈曲轴实证 = 欧拉 z
 *  （0.58°折/° 全程单调，探针 2026-11-23）；bind 前臂自带 46.9° 放松弯，
 *  bin 键 = 新增折叠（bin 40 = 折到 86.9°），160° bin 超量程自动跳过。 */
export const ELBOW_CORRECTIVE_SPECS: CorrectiveJointSpec[] = [
  {
    joint: 'elbowL', centerBone: BONE.foreArmL, bones: [BONE.armL, BONE.foreArmL],
    flexChain: [BONE.armL, BONE.foreArmL, BONE.handL], flexAxis: 'z',
  },
  {
    joint: 'elbowR', centerBone: BONE.foreArmR, bones: [BONE.armR, BONE.foreArmR],
    flexChain: [BONE.armR, BONE.foreArmR, BONE.handR], flexAxis: 'z',
  },
]

/** 规格 → 关节名反查表（accumulate 按 field 关节名找回 flexChain）。 */
const SPEC_BY_JOINT = new Map<string, CorrectiveJointSpec>()
for (const s of [...KNEE_CORRECTIVE_SPECS, ...ELBOW_CORRECTIVE_SPECS]) SPEC_BY_JOINT.set(s.joint, s)
