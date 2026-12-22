// issue 011 M5：求解器关节表 ↔ 引擎 16 体段状态的双向映射。
//
// 求解器的关节表是「21 关节欧拉表 + 根位」，引擎是「16 个刚体原点 + 相对绑定姿态的朝向」。
// 两边的朝向口径有一处关键差异：求解器把脊柱 / 颈部 / 扭转骨的旋转分摊到多节骨上（复合
// 朝向不变，但中间骨的位置会跟着走），引擎是每体段一个刚体。所以映射不读宿主骨头的实时
// 位置，而是直接按「引擎体段树 + 关节表」做正向运动学：
//   · 每个引擎关节的局部旋转 = 表里对应关节欧拉的乘积（肩 = 锁骨 × 肩，颈 = 颈 × 头）；
//   · 刚体原点按引擎模型的锚点与绑定偏移从骨盆一路推下去；
//   · 反解时，锁骨 / 头 / 趾保留参考表中的值，把引擎的复合旋转拆回去（肩 = 锁骨⁻¹ × 引擎
//     肩，颈 = 引擎颈 × 头⁻¹），于是参考姿势的应用结果与引擎内部状态逐位一致。
//
// 关节欧拉与四元数的换算跟 rig.ts 的 applyRigPose 完全同源：XYZ 顺序、z 分量乘 zSign。

import * as THREE from 'three'
import type { JointName } from '../body.ts'
import type { JointRotations } from '../poses.ts'
import type { EngineModel } from './model.ts'

export interface Vec3Lite {
  x: number
  y: number
  z: number
}

export interface PoseState {
  root: Vec3Lite
  joints: JointRotations
}

type EulerLite = { x: number; y: number; z: number }

/** 表里欧拉（度/弧度与 rig 同口径，XYZ，z 已乘 zSign）→ 四元数。 */
export function tableQuat(r: EulerLite | undefined, zSign: number): THREE.Quaternion {
  const e = r ?? { x: 0, y: 0, z: 0 }
  return new THREE.Quaternion().setFromEuler(new THREE.Euler(e.x, e.y, e.z * zSign, 'XYZ'))
}

/** 四元数 → 表里的欧拉分量（与 tableQuat 互逆；z 已除回 zSign）。 */
export function quatTable(q: THREE.Quaternion, zSign: number): EulerLite {
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ')
  return { x: e.x, y: e.y, z: e.z * zSign }
}

/**
 * 引擎关节名 → 表里的关节链（从父到子接顺序）。
 *
 * 只列引擎参与求解的关节；表里其余关节（骨盆、锁骨、头、趾）不在引擎里，反解时保留
 * 参考值（骨盆来自引擎根，其它从参考表拷贝）。
 */
const CHAIN: Record<string, readonly JointName[]> = {
  spine: ['spine'],
  chest: ['chest'],
  neck: ['neck', 'head'],
  shoulderL: ['clavicleL', 'shoulderL'],
  shoulderR: ['clavicleR', 'shoulderR'],
  elbowL: ['elbowL'],
  elbowR: ['elbowR'],
  wristL: ['wristL'],
  wristR: ['wristR'],
  hipL: ['hipL'],
  hipR: ['hipR'],
  kneeL: ['kneeL'],
  kneeR: ['kneeR'],
  ankleL: ['ankleL'],
  ankleR: ['ankleR'],
}

/** 引擎关节的局部目标旋转（父体段局部系）：表里对应关节链的乘积。 */
export function jointLocalQuat(name: string, joints: JointRotations, zSign: number): THREE.Quaternion {
  const chain = CHAIN[name]
  if (chain === undefined) return new THREE.Quaternion()
  let q = new THREE.Quaternion()
  for (const j of chain) q = q.multiply(tableQuat(joints[j], zSign))
  return q
}

/**
 * 把表里需要从参考值拆分的关节（锁骨、头）的参考四元数算出来：反解引擎关节旋转时，
 * 肩 / 颈是「参考前缀 × 引擎剩余」，前缀要逐位取参考表，不能从引擎里猜。
 */
export function referenceSplit(name: string, ref: JointRotations, zSign: number): THREE.Quaternion | null {
  if (name === 'shoulderL') return tableQuat(ref.clavicleL, zSign)
  if (name === 'shoulderR') return tableQuat(ref.clavicleR, zSign)
  if (name === 'neck') return tableQuat(ref.head, zSign)
  return null
}

/**
 * 把引擎关节的局部相对旋转映射回表里的关节欧拉。
 *
 * @param engineQ 引擎关节的子相对父旋转（父体段局部系）
 * @param ref 参考关节表（提供锁骨 / 头的拆分基准）
 */
export function jointTableFromEngine(
  name: string,
  engineQ: THREE.Quaternion,
  ref: JointRotations,
  zSign: number,
): { joint: JointName; value: EulerLite }[] {
  const chain = CHAIN[name]
  if (chain === undefined) return []
  if (name === 'shoulderL' || name === 'shoulderR') {
    const clav = chain[0]!
    const shoulder = chain[1]!
    const split = referenceSplit(name, ref, zSign)!
    const q = split.clone().invert().multiply(engineQ)
    return [
      { joint: clav, value: { ...(ref[clav] ?? { x: 0, y: 0, z: 0 }) } },
      { joint: shoulder, value: quatTable(q, zSign) },
    ]
  }
  if (name === 'neck') {
    const neck = chain[0]!
    const head = chain[1]!
    const qHead = referenceSplit(name, ref, zSign)!
    const q = engineQ.clone().multiply(qHead.clone().invert())
    return [
      { joint: neck, value: quatTable(q, zSign) },
      { joint: head, value: { ...(ref[head] ?? { x: 0, y: 0, z: 0 }) } },
    ]
  }
  return [{ joint: chain[0]!, value: quatTable(engineQ, zSign) }]
}

/**
 * 正向运动学：关节表 + 根位 → 每个引擎体段的世界原点与朝向（相对绑定姿态）。
 *
 * 引擎模型的刚体原点与锚点都是绑定位；关节局部旋转按 CHAIN 取表里对应关节的乘积。
 */
export function poseToBodyState(
  model: EngineModel,
  state: PoseState,
  zSign: number,
): { x: THREE.Vector3[]; d: THREE.Quaternion[] } {
  const n = model.bodies.length
  const x: THREE.Vector3[] = Array.from({ length: n }, () => new THREE.Vector3())
  const d: THREE.Quaternion[] = Array.from({ length: n }, () => new THREE.Quaternion())
  const jointByChild = new Array<number>(n).fill(-1)
  model.joints.forEach((j, ji) => { jointByChild[j.child] = ji })
  for (let i = 0; i < n; i++) {
    const b = model.bodies[i]!
    if (b.parent < 0) {
      x[i]!.set(state.root.x, state.root.y, state.root.z)
      d[i]!.copy(tableQuat(state.joints.pelvis, zSign))
      continue
    }
    const ji = jointByChild[i]
    const j = ji >= 0 ? model.joints[ji]! : null
    const p = model.bodies[b.parent]!
    if (j === null) {
      x[i]!.copy(x[b.parent]!).add(new THREE.Vector3(b.origin.x - p.origin.x, b.origin.y - p.origin.y, b.origin.z - p.origin.z).applyQuaternion(d[b.parent]!))
      d[i]!.copy(d[b.parent]!)
      continue
    }
    const local = jointLocalQuat(j.name, state.joints, zSign)
    d[i]!.copy(d[b.parent]!).multiply(local)
    x[i]!.copy(x[b.parent]!).add(j.anchorParent.clone().applyQuaternion(d[b.parent]!))
    if (j.anchorChild.lengthSq() > 1e-18) {
      x[i]!.sub(j.anchorChild.clone().applyQuaternion(d[i]!))
    }
  }
  return { x, d }
}

/**
 * 反向映射：每个引擎体段的实时世界状态 → 关节表 + 根位。
 *
 * 参考表提供不在引擎里的关节（锁骨、头、趾）以及肩 / 颈的拆分基准；引擎关节的其余
 * 旋转全部来自实时状态。
 */
export function bodyStateToPose(
  model: EngineModel,
  x: readonly THREE.Vector3[],
  d: readonly THREE.Quaternion[],
  ref: JointRotations,
  zSign: number,
): PoseState {
  const joints: JointRotations = {}
  for (const j of Object.keys(ref) as JointName[]) {
    const r = ref[j]!
    joints[j] = { x: r.x, y: r.y, z: r.z }
  }
  const rootIndex = model.bodies.findIndex((b) => b.parent < 0)
  const rootBody = model.bodies[rootIndex]!
  const root: Vec3Lite = rootIndex >= 0
    ? { x: x[rootIndex]!.x, y: x[rootIndex]!.y, z: x[rootIndex]!.z }
    : { x: 0, y: 0, z: 0 }
  const pelvis = tableQuat(rootBody ? d[rootIndex]! : new THREE.Quaternion(), zSign)
  joints.pelvis = quatTable(pelvis, zSign)
  for (const j of model.joints) {
    const qRel = d[j.parent]!.clone().invert().multiply(d[j.child]!)
    const mapped = jointTableFromEngine(j.name, qRel, ref, zSign)
    for (const m of mapped) joints[m.joint] = m.value
  }
  return { root, joints }
}
