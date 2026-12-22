// 体型 → 质量与惯量（issue 010 Phase 1d）。
//
// 物理层（Phase 3）要的是「每体段一个刚体：质量、质心、惯量」。体重与体型不是
// 一个标量：同样的 70kg 可以是肌肉型的四肢粗、也可以是脂肪型的腰粗，质心高度与
// 各段惯量完全不同，平衡与接触摩擦都跟着变。所以这里按**形变后的真实网格**量：
//
//   体段体积：从骨轴沿轴切片，每片从轴心向四周打射线取最外侧交点 → 截面面积
//             （星形假设；四肢与躯干在绑定姿态下都满足），沿轴积分得体积。
//   密度：受体脂 / 肌肉调制的组织密度（脂肪 ≈ 900、肌肉 ≈ 1060、骨与内脏更高），
//         体脂高 → 密度低，肌肉高 → 密度高。
//   质心 / 惯量：按切片体积加权；每片当作薄圆盘累加（轴向 ½mr²、横向 ¼mr² + ms²）。
//
// 只在体型变化时算一次（滑杆拖动会重算，但不进每帧循环）。

import * as THREE from 'three'
import {
  BONE, footBones, foreArmBones, handBones, shinBones, thighBones, upperArmBones, type Side,
} from './body.ts'

/** 体段类别（决定基础密度）。 */
export type MassKind = 'head' | 'torso' | 'arm' | 'leg' | 'hand' | 'foot'

/** 体段规格：轴（a→b）+ 骨组（三角形归属）+ 轴向范围。 */
export interface MassSegmentSpec {
  name: string
  kind: MassKind
  aBone: string
  bBone: string
  bones: readonly string[]
  tLo?: number
  tHi?: number
}

const sides: Side[] = ['Left', 'Right']

function armSpecs(side: Side): MassSegmentSpec[] {
  const s = side === 'Left' ? 'L' : 'R'
  const arm = side === 'Left' ? BONE.armL : BONE.armR
  const fore = side === 'Left' ? BONE.foreArmL : BONE.foreArmR
  const hand = side === 'Left' ? BONE.handL : BONE.handR
  const handEnd = side === 'Left' ? BONE.handEndL : BONE.handEndR
  return [
    { name: `upperArm${s}`, kind: 'arm', aBone: arm, bBone: fore, bones: upperArmBones(side) },
    { name: `foreArm${s}`, kind: 'arm', aBone: fore, bBone: hand, bones: foreArmBones(side) },
    { name: `hand${s}`, kind: 'hand', aBone: hand, bBone: handEnd, bones: handBones(side) },
  ]
}

function legSpecs(side: Side): MassSegmentSpec[] {
  const s = side === 'Left' ? 'L' : 'R'
  const up = side === 'Left' ? BONE.upLegL : BONE.upLegR
  const leg = side === 'Left' ? BONE.legL : BONE.legR
  const foot = side === 'Left' ? BONE.footL : BONE.footR
  const toe = side === 'Left' ? BONE.toeL : BONE.toeR
  return [
    { name: `thigh${s}`, kind: 'leg', aBone: up, bBone: leg, bones: thighBones(side) },
    { name: `shin${s}`, kind: 'leg', aBone: leg, bBone: foot, bones: shinBones(side) },
    { name: `foot${s}`, kind: 'foot', aBone: foot, bBone: toe, bones: footBones(side) },
  ]
}

/** 体段清单（绑定姿态下各段的轴与骨组）。 */
export const MASS_SEGMENTS: readonly MassSegmentSpec[] = [
  {
    name: 'head', kind: 'head', aBone: BONE.neck, bBone: BONE.headTop,
    bones: [BONE.neck, BONE.neck1, BONE.neck2, BONE.head, BONE.headTop],
  },
  {
    name: 'chest', kind: 'torso', aBone: BONE.spine2, bBone: BONE.neck,
    bones: [BONE.spine2, BONE.spine3, BONE.clavicleL, BONE.clavicleR, BONE.scapulaL, BONE.scapulaR],
  },
  { name: 'abdomen', kind: 'torso', aBone: BONE.spine, bBone: BONE.spine2, bones: [BONE.spine, BONE.spine1] },
  { name: 'pelvis', kind: 'torso', aBone: BONE.hips, bBone: BONE.spine, bones: [BONE.hips, BONE.pelvisL, BONE.pelvisR] },
  ...sides.flatMap(armSpecs),
  ...sides.flatMap(legSpecs),
]

/**
 * 基础组织密度（kg/m³）。
 *
 * 取值区间：脂肪 ≈ 900、骨骼肌 ≈ 1060、骨与内脏 1000~1800；体段是混合物，
 * 这里给的是「平均体脂 + 平均肌肉」下的整段密度。体脂 / 肌肉再按宏参数调制。
 */
const BASE_DENSITY: Record<MassKind, number> = {
  head: 1040,
  torso: 1010,
  arm: 1030,
  leg: 1040,
  hand: 1050,
  foot: 1050,
}

/** 单个体段的质量属性。 */
export interface SegmentMass {
  name: string
  kind: MassKind
  /** 质量（kg）。 */
  mass: number
  /** 体积（m³，形变后网格实测）。 */
  volume: number
  /** 密度（kg/m³）。 */
  density: number
  /** 质心（模型空间，米，绑定姿态）。 */
  com: THREE.Vector3
  /** 骨轴方向（单位向量）。 */
  axis: THREE.Vector3
  /** 绕骨轴的转动惯量（kg·m²）。 */
  inertiaAxial: number
  /** 垂直骨轴的转动惯量（kg·m²）。 */
  inertiaTransverse: number
  /** 骨轴长度（m）。 */
  length: number
  /** 本段三角形顶点在绑定姿态下的包围盒（模型空间，米）。引擎的足部碰撞球按它摆。 */
  bounds: { lo: THREE.Vector3; hi: THREE.Vector3 }
}

/** 全身质量属性。 */
export interface BodyMass {
  /** 总质量（kg）。 */
  total: number
  /** 总体积（m³）。 */
  volume: number
  /** 全身质心（模型空间，米）。 */
  com: THREE.Vector3
  /** BMI（kg/m²）。 */
  bmi: number
  segments: SegmentMass[]
}

/** 计算入参。 */
export interface MassInput {
  /** 形变后的绑定姿态顶点（模型空间，米，xyz 连续）。 */
  positions: Float32Array
  /** 三角形索引。 */
  index: ArrayLike<number>
  /** 参与渲染的顶点数（helper / joint 立方体不进体积）。 */
  bodyVertexCount: number
  /** 顶点的主导骨名。 */
  dominantBone: (i: number) => string
  /** 骨名 → 绑定姿态位置（模型空间）。 */
  bonePos: (name: string) => THREE.Vector3
  /** 肌肉 0..1（0.5 = 平均）。 */
  muscle: number
  /** 体重 0..1（0.5 = 平均；高 = 体脂多）。 */
  weight: number
  /** 身高（米）。 */
  heightM: number
  /** 切片数 / 射线数（精度与耗时的旋钮；默认 16 × 24）。 */
  slices?: number
  rays?: number
}

/** 射线与三角形求交（Möller–Trumbore），返回命中距离 t（>0）或 -1。 */
function rayTriangle(
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  p: Float32Array, a: number, b: number, c: number,
): number {
  const ax = p[a * 3], ay = p[a * 3 + 1], az = p[a * 3 + 2]
  const e1x = p[b * 3] - ax, e1y = p[b * 3 + 1] - ay, e1z = p[b * 3 + 2] - az
  const e2x = p[c * 3] - ax, e2y = p[c * 3 + 1] - ay, e2z = p[c * 3 + 2] - az
  const px = dy * e2z - dz * e2y
  const py = dz * e2x - dx * e2z
  const pz = dx * e2y - dy * e2x
  const det = e1x * px + e1y * py + e1z * pz
  if (Math.abs(det) < 1e-12) return -1
  const inv = 1 / det
  const tx = ox - ax, ty = oy - ay, tz = oz - az
  const u = (tx * px + ty * py + tz * pz) * inv
  if (u < -1e-6 || u > 1 + 1e-6) return -1
  const qx = ty * e1z - tz * e1y
  const qy = tz * e1x - tx * e1z
  const qz = tx * e1y - ty * e1x
  const v = (dx * qx + dy * qy + dz * qz) * inv
  if (v < -1e-6 || u + v > 1 + 1e-6) return -1
  const t = (e2x * qx + e2y * qy + e2z * qz) * inv
  return t > 1e-6 ? t : -1
}

/** 与轴垂直的一组正交基。 */
function planeBasis(axis: THREE.Vector3): { u: THREE.Vector3; v: THREE.Vector3 } {
  const ref = Math.abs(axis.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0)
  const u = new THREE.Vector3().crossVectors(axis, ref).normalize()
  const v = new THREE.Vector3().crossVectors(axis, u).normalize()
  return { u, v }
}

/**
 * 体型 → 每体段质量 / 质心 / 惯量。
 *
 * 三角形归属：三个顶点里至少两个的主导骨属于该体段（与碰撞审计同口径），
 * 且只取渲染顶点（helper / joint 立方体没有面，也不该算体积）。
 */
export function computeBodyMass(input: MassInput): BodyMass {
  const { positions: p, index, bodyVertexCount, dominantBone, bonePos } = input
  const slices = input.slices ?? 16
  const rays = input.rays ?? 24
  const muscle = Math.min(1, Math.max(0, input.muscle))
  const weight = Math.min(1, Math.max(0, input.weight))

  // 顶点 → 体段（按主导骨；一个骨只属于一个体段，先到先得）
  const segOfBone = new Map<string, number>()
  MASS_SEGMENTS.forEach((s, si) => { for (const b of s.bones) if (!segOfBone.has(b)) segOfBone.set(b, si) })
  const vertSeg = new Int16Array(bodyVertexCount).fill(-1)
  for (let i = 0; i < bodyVertexCount; i++) {
    const si = segOfBone.get(dominantBone(i))
    if (si !== undefined) vertSeg[i] = si
  }
  // 三角形 → 体段（多数表决；平票取下标小的）
  const tris: number[][] = MASS_SEGMENTS.map(() => [])
  for (let t = 0; t + 2 < index.length; t += 3) {
    const a = index[t], b = index[t + 1], c = index[t + 2]
    if (a >= bodyVertexCount || b >= bodyVertexCount || c >= bodyVertexCount) continue
    const sa = vertSeg[a], sb = vertSeg[b], sc = vertSeg[c]
    if (sa < 0 || sb < 0 || sc < 0) continue
    let si = -1
    if (sa === sb || sa === sc) si = sa
    else if (sb === sc) si = sb
    else continue // 三个顶点分属三段：跨段过渡面，不算进任何一段
    tris[si].push(a, b, c)
  }

  const segments: SegmentMass[] = []
  const total = new THREE.Vector3()
  let totalMass = 0
  let totalVolume = 0

  MASS_SEGMENTS.forEach((spec, si) => {
    const a = bonePos(spec.aBone)
    const b = bonePos(spec.bBone)
    const axis = new THREE.Vector3().subVectors(b, a)
    const len = axis.length()
    if (len < 1e-6) return
    axis.divideScalar(len)
    const { u, v } = planeBasis(axis)
    const tri = tris[si]
    if (tri.length === 0) return
    // 轴向范围取**本段自己的三角形**在轴上的投影范围，而不是骨到骨的名义区间：
    // 手（HandEnd 是靠近腕的合成叶骨）、脚（趾尖在 ToeBase 之外）、骨盆（臀部在
    // Hips 之下）靠名义区间会整段漏掉末端体积。三角形归属互斥，所以各段范围
    // 即使相邻也不重复计数。
    let sMin = Infinity
    let sMax = -Infinity
    for (let t = 0; t < tri.length; t++) {
      const vi = tri[t]
      const sProj = (p[vi * 3] - a.x) * axis.x + (p[vi * 3 + 1] - a.y) * axis.y + (p[vi * 3 + 2] - a.z) * axis.z
      if (sProj < sMin) sMin = sProj
      if (sProj > sMax) sMax = sProj
    }
    if (!(sMax > sMin)) return
    const tLo = (spec.tLo ?? 0) * len
    const tHi = (spec.tHi ?? 1) * len
    const lo = Math.max(sMin, tLo > 0 ? tLo : sMin)
    const hi = Math.min(sMax, tHi < len ? tHi : sMax)
    if (!(hi > lo)) return
    const ds = (hi - lo) / slices
    const dTheta = (Math.PI * 2) / rays
    // 预生成射线方向
    const dirs: Array<[number, number, number]> = []
    for (let k = 0; k < rays; k++) {
      const th = k * dTheta
      const cu = Math.cos(th), cv = Math.sin(th)
      dirs.push([u.x * cu + v.x * cv, u.y * cu + v.y * cv, u.z * cu + v.z * cv])
    }

    let volume = 0
    const com = new THREE.Vector3()
    const sliceArea: number[] = []
    const sliceS: number[] = []
    for (let i = 0; i < slices; i++) {
      const s = lo + (i + 0.5) * ds
      const cx = a.x + axis.x * s, cy = a.y + axis.y * s, cz = a.z + axis.z * s
      let area = 0
      for (const [dx, dy, dz] of dirs) {
        let far = -1
        for (let t = 0; t < tri.length; t += 3) {
          const hit = rayTriangle(cx, cy, cz, dx, dy, dz, p, tri[t], tri[t + 1], tri[t + 2])
          if (hit > far) far = hit
        }
        if (far > 0) area += 0.5 * far * far * dTheta
      }
      sliceArea.push(area)
      sliceS.push(s)
      const dv = area * ds
      volume += dv
      com.x += (a.x + axis.x * s) * dv
      com.y += (a.y + axis.y * s) * dv
      com.z += (a.z + axis.z * s) * dv
    }
    if (volume <= 0) return
    com.multiplyScalar(1 / volume)

    // 密度：体脂高 → 低，肌肉高 → 高（幅度 ±60 kg/m³，覆盖脂肪 900 ↔ 肌肉 1060 的差）
    const density = BASE_DENSITY[spec.kind] + (muscle - 0.5) * 60 - (weight - 0.5) * 60
    const mass = volume * density

    // 惯量：每片当薄圆盘（半径 r = √(A/π)），绕质心累加
    let axial = 0
    let transverse = 0
    const sCom = (com.x - a.x) * axis.x + (com.y - a.y) * axis.y + (com.z - a.z) * axis.z
    for (let i = 0; i < slices; i++) {
      const area = sliceArea[i]
      if (area <= 0) continue
      const m = area * ds * density
      const r2 = area / Math.PI
      const off = sliceS[i] - sCom
      axial += 0.5 * m * r2
      transverse += m * (0.25 * r2 + off * off)
    }

    const bLo = new THREE.Vector3(Infinity, Infinity, Infinity)
    const bHi = new THREE.Vector3(-Infinity, -Infinity, -Infinity)
    for (let t = 0; t < tri.length; t++) {
      const vi = tri[t]
      bLo.x = Math.min(bLo.x, p[vi * 3]); bLo.y = Math.min(bLo.y, p[vi * 3 + 1]); bLo.z = Math.min(bLo.z, p[vi * 3 + 2])
      bHi.x = Math.max(bHi.x, p[vi * 3]); bHi.y = Math.max(bHi.y, p[vi * 3 + 1]); bHi.z = Math.max(bHi.z, p[vi * 3 + 2])
    }

    segments.push({
      name: spec.name, kind: spec.kind, mass, volume, density,
      com, axis, inertiaAxial: axial, inertiaTransverse: transverse, length: len,
      bounds: { lo: bLo, hi: bHi },
    })
    totalMass += mass
    totalVolume += volume
    total.addScaledVector(com, mass)
  })

  const com = totalMass > 0 ? total.multiplyScalar(1 / totalMass) : new THREE.Vector3()
  const h = Math.max(0.5, input.heightM)
  return { total: totalMass, volume: totalVolume, com, bmi: totalMass / (h * h), segments }
}
