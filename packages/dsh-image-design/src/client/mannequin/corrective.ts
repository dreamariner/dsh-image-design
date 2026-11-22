// 解剖矫正层（issue 009 Phase 2）：LBS 大屈曲的「糖果纸」体积塌缩修正。
//
// 现象与根因见 tests/pose-collapse.spec.ts 的头注：关节处顶点被两骨权重平均
// 拉向骨轴交点 → 膝盖「压扁」（修权重后跪坐膝仍有 ~0.90，是 LBS 的固有极限）。
//
// 修法（corrective morph 的测试内烘焙变体，不外置资产）：
//   · 对关节 j 的屈曲角 bin θ：摆出纯屈曲姿势，LBS 蒙皮一次；
//   · 「理想体积」= 每顶点按**主导骨单骨刚体**蒙皮（不混合 → 不塌）；
//   · Δpose = 理想 − LBS（模型空间位移），迭代 3 轮（把残余也收进来）；
//   · Δbind = 主导骨蒙皮矩阵 3×3 逆 × Δpose（拉回绑定空间：位移必须写在
//     蒙皮**前**的位置上，蒙皮后才能落回理想位置）；
//   · 只留关节邻域且 |Δ| > 1.5mm 的顶点（稀疏，几千顶点级）。
//
// 运行时：按当前屈曲角在相邻 bin 间线性插值，把 Δbind 叠加到 base 位置
// （蒙皮前）。渲染与测试蒙皮走同一模块 → 门禁与实机同一事实源 ✓。
//
// 范围裁定：先做膝（欧拉 x = 屈曲轴，单参数干净；塌缩门禁也是膝）。肘的欧拉
// 轴与屈曲不同构（y 分量混入摆动，见 anatomy.ts 标定注），要用分解后的
// swing 角做参数，留作后续扩展。
//
// 分层：矫正层只管**渲染体积**，碰撞云不改（云从 LBS bind 导出，代表碰撞
// 口径；矫正把渲染顶点往外推，云已经偏保守，不会出现「渲染穿模云说不穿」
// 的反向失真）✓。

import * as THREE from 'three'
import { JOINT_NAMES, type JointName } from './body.ts'
import type { JointRotations } from './poses.ts'

/** 矫正关节定义：欧拉 x = 屈曲角（flexSign = 屈曲方向的欧拉符号）。 */
export interface CorrectiveJointSpec {
  joint: JointName
  /** 关节中心骨名（弯折点，邻域中心）。 */
  centerBone: string
  /** 参与混合的两根骨（近端 / 远端），邻域顶点按主导骨 ∈ 此对筛选。 */
  bones: [string, string]
  /** 屈曲方向（欧拉 x 符号）：膝 +1（坐/跪 x 正 = 屈）。 */
  flexSign: 1 | -1
}

/** 烘焙输入：宿主提供骨架/蒙皮访问（测试夹具与运行时各实现一份）。 */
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

export interface CorrectiveLayer {
  indices: Int32Array
  /** 3 × indices.length，bind 空间位移（米）。 */
  offsets: Float32Array
}

export interface CorrectiveData {
  /** 关节名 → bins（度，升序）与对应位移层。 */
  perJoint: Map<string, { bins: number[]; layers: CorrectiveLayer[] }>
}

/** 屈曲角 bin（度）：大屈曲区间分段烘焙。 */
const BINS = [40, 80, 120, 160]
/** 关节邻域半径（米）：塌缩发生在关节两侧 ~10cm 内。 */
const NEIGHBOR_RADIUS = 0.14
/** 烘焙迭代轮数：把「矫正后的残余」也收进来。 */
const BAKE_ITERS = 3
/** 稀疏化阈值（米）：1.5mm 以下的位移不值得存。 */
const MIN_DELTA = 0.0015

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

/** 顶点的主导骨下标（权重最大的那根）。 */
function dominantIndex(input: CorrectiveInput, i: number): number {
  let bw = -1
  let bj = -1
  for (let k = 0; k < 4; k++) {
    const w = input.skinWeight.getComponent(i, k)
    if (w > bw) { bw = w; bj = input.skinIndex.getComponent(i, k) }
  }
  return bj
}

/**
 * 烘焙矫正位移场（确定性：同网格同权重 → 逐位一致）。
 */
export function bakeCorrective(input: CorrectiveInput, specs: CorrectiveJointSpec[]): CorrectiveData {
  const perJoint = new Map<string, { bins: number[]; layers: CorrectiveLayer[] }>()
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
    const bins: number[] = []
    const layers: CorrectiveLayer[] = []
    for (const binDeg of BINS) {
      const layer = bakeBin(input, spec, verts, binDeg)
      if (layer === null) continue
      bins.push(binDeg)
      layers.push(layer)
    }
    if (layers.length > 0) perJoint.set(spec.joint, { bins, layers })
  }
  return { perJoint }
}

/** 烘一个 bin：纯屈曲姿势 → 迭代求 Δbind。 */
function bakeBin(
  input: CorrectiveInput,
  spec: CorrectiveJointSpec,
  verts: number[],
  binDeg: number,
): CorrectiveLayer | null {
  // 纯屈曲姿势：其余关节全零
  const joints: JointRotations = {}
  for (const j of JOINT_NAMES) joints[j] = { x: 0, y: 0, z: 0 }
  joints[spec.joint] = { x: (spec.flexSign * (binDeg * Math.PI)) / 180, y: 0, z: 0 }
  input.poseTo(joints)

  // 累计的 bind 位移（每顶点）
  const acc = new Map<number, THREE.Vector3>()
  const bindPos = new Map<number, THREE.Vector3>()
  for (const i of verts) {
    bindPos.set(i, new THREE.Vector3(
      input.position[i * 3], input.position[i * 3 + 1], input.position[i * 3 + 2],
    ))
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
      const dom = dominantIndex(input, i)
      const domMat = input.skinMatrixOf(dom)
      const v = bindPos.get(i)!
      // LBS 结果
      skinVertex(input, i, v, tmpV2)
      const lbs = tmpV2.clone()
      // 理想 = 主导骨单骨刚体
      const ideal = tmpV.copy(v).applyMatrix4(domMat).clone()
      // 残余（模型空间）→ 拉回 bind 空间（主导骨蒙皮矩阵 3×3 逆）
      const residual = ideal.sub(lbs)
      tmpM.copy(domMat)
      const inv3 = new THREE.Matrix3().setFromMatrix4(tmpM).invert()
      const dBind = residual.applyMatrix3(inv3)
      const prev = acc.get(i)
      if (prev === undefined) acc.set(i, dBind)
      else prev.add(dBind)
    }
  }
  // 稀疏化输出
  const indices: number[] = []
  const offsets: number[] = []
  for (const [i, d] of acc) {
    if (d.length() < MIN_DELTA) continue
    indices.push(i)
    offsets.push(d.x, d.y, d.z)
  }
  if (indices.length === 0) return null
  return { indices: new Int32Array(indices), offsets: new Float32Array(offsets) }
}

/**
 * 按当前关节角把矫正位移叠加进 out（index → bind 空间位移）。
 *
 * 角度在两 bin 之间：位移线性插值（索引取两层并集，缺层按零）；
 * 超出最大 bin：取最大 bin 层；低于最小 bin：不修（小角度塌缩可忽略）。
 */
export function accumulateCorrective(
  data: CorrectiveData,
  joints: JointRotations,
  out: Map<number, THREE.Vector3>,
): void {
  out.clear()
  for (const [joint, { bins, layers }] of data.perJoint) {
    const r = joints[joint as JointName]
    if (r === undefined) continue
    const angleDeg = (Math.abs(r.x) * 180) / Math.PI
    if (angleDeg < bins[0]) continue
    // 定位区间
    let lo = bins.length - 1
    let hi = bins.length - 1
    let t = 1
    for (let b = 0; b < bins.length - 1; b++) {
      if (angleDeg >= bins[b] && angleDeg <= bins[b + 1]) {
        lo = b
        hi = b + 1
        t = (angleDeg - bins[b]) / (bins[b + 1] - bins[b])
        break
      }
    }
    const layerLo = layers[lo]
    const layerHi = layers[hi]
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

/** 膝的矫正规格（欧拉 x 正 = 屈曲，双侧同号）。 */
export const KNEE_CORRECTIVE_SPECS: CorrectiveJointSpec[] = [
  { joint: 'kneeL', centerBone: 'mixamorigLeftLeg', bones: ['mixamorigLeftUpLeg', 'mixamorigLeftLeg'], flexSign: 1 },
  { joint: 'kneeR', centerBone: 'mixamorigRightLeg', bones: ['mixamorigRightUpLeg', 'mixamorigRightLeg'], flexSign: 1 },
]
