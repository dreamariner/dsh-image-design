// issue 011 M1 / M2：引擎的体段树、关节表与碰撞采样球。
//
// 体段沿用 mass.ts 的 MASS_SEGMENTS（16 段：头 / 胸 / 腹 / 骨盆 + 上臂 / 前臂 / 手 ×2 +
// 大腿 / 小腿 / 足 ×2），每段一个刚体。刚体原点 = 体段根骨在绑定姿态的位置，朝向用
// 「相对绑定姿态的旋转」表示（绑定姿态下是单位四元数），于是解剖表里那些写在 bind 局部系
// 的方向（骨轴、铰链方向）直接就是刚体局部系里的常量。
//
// 关节 = 相邻体段的球铰（锚点重合）+ 角限位：
//   · 球窝关节：anatomy.ts 的 swing 锥 + twist 区间（硬限位，直接复用 clampJointAnatomy）；
//   · 铰链关节（膝）：铰链轴对齐 + 屈曲量程，twist 锁死。
// 肘在本骨架上仍按解剖表当球窝（150° 方向无关帽），原因见 ANATOMY_LIMITS.elbowL 的注释。

import * as THREE from 'three'
import { ANATOMY_LIMITS, type JointAnatomy } from '../anatomy.ts'
import { signedAngleAbout } from '../anatomy/frames.ts'
import { BONE } from '../body.ts'
import type { SegmentMass } from '../mass.ts'

interface NodeDef {
  /** 体段名（与 mass.ts 的 SegmentMass.name 一致）。 */
  name: string
  parent: string | null
  /** 体段根骨（刚体原点）。 */
  bone: string
  /** 体段末端骨（骨轴 = bone → child）。 */
  child: string
  /** 解剖表的键（ANATOMY_LIMITS）；根体段没有关节。 */
  joint: string | null
}

const NODES: readonly NodeDef[] = [
  { name: 'pelvis', parent: null, bone: BONE.hips, child: BONE.spine, joint: null },
  { name: 'abdomen', parent: 'pelvis', bone: BONE.spine, child: BONE.spine2, joint: 'spine' },
  { name: 'chest', parent: 'abdomen', bone: BONE.spine2, child: BONE.neck, joint: 'chest' },
  { name: 'head', parent: 'chest', bone: BONE.neck, child: BONE.headTop, joint: 'neck' },
  ...(['L', 'R'] as const).flatMap((s): NodeDef[] => [
    { name: `upperArm${s}`, parent: 'chest', bone: BONE[`arm${s}`], child: BONE[`foreArm${s}`], joint: `shoulder${s}` },
    { name: `foreArm${s}`, parent: `upperArm${s}`, bone: BONE[`foreArm${s}`], child: BONE[`hand${s}`], joint: `elbow${s}` },
    { name: `hand${s}`, parent: `foreArm${s}`, bone: BONE[`hand${s}`], child: BONE[`handEnd${s}`], joint: `wrist${s}` },
    { name: `thigh${s}`, parent: 'pelvis', bone: BONE[`upLeg${s}`], child: BONE[`leg${s}`], joint: `hip${s}` },
    { name: `shin${s}`, parent: `thigh${s}`, bone: BONE[`leg${s}`], child: BONE[`foot${s}`], joint: `knee${s}` },
    { name: `foot${s}`, parent: `shin${s}`, bone: BONE[`foot${s}`], child: BONE[`toe${s}`], joint: `ankle${s}` },
  ]),
]

const DEG = Math.PI / 180
const Y = new THREE.Vector3(0, 1, 0)

/** 体段上的碰撞采样球（刚体局部系）。M2 的接触检测用它。 */
export interface EngineSphere {
  /** 球心（刚体局部系）。 */
  center: THREE.Vector3
  radius: number
}

export interface EngineBodySpec {
  name: string
  index: number
  /** 父体段下标；根体段为 -1。 */
  parent: number
  bone: string
  mass: number
  invMass: number
  /** 质心（刚体局部系）。 */
  com: THREE.Vector3
  /** 主惯量（局部系的主轴系里，x / y / z 分量；y = 骨轴）。 */
  principal: THREE.Vector3
  /** 局部系 → 主轴系的旋转。 */
  frame: THREE.Quaternion
  /** 绑定姿态下原点的位置（模型空间）。 */
  origin: THREE.Vector3
  /** 碰撞采样球（刚体局部系）。 */
  spheres: readonly EngineSphere[]
  /** 包围球半径（以原点为心）：粗筛自碰撞用。 */
  boundRadius: number
}

export interface EngineJointSpec {
  name: string
  parent: number
  child: number
  /** 关节中心（父体段局部系）。 */
  anchorParent: THREE.Vector3
  /** 关节中心（子体段局部系）。 */
  anchorChild: THREE.Vector3
  /** 子骨方向（父体段的 bind 局部系，单位向量；twist 轴）。 */
  childAxis: THREE.Vector3
  /** 父骨方向（父体段的 bind 局部系，单位向量）。 */
  parentDir: THREE.Vector3
  anatomy: JointAnatomy | null
  /** 铰链轴（父体段的 bind 局部系，绕它正转 = 屈曲）；只有铰链关节有。 */
  hingeAxis: THREE.Vector3 | null
  /** 铰链量程（弧度，铰链角以绑定姿态为零）。 */
  hingeRange: [number, number] | null
}

export interface EngineModel {
  bodies: EngineBodySpec[]
  joints: EngineJointSpec[]
  totalMass: number
}

export interface EngineModelInput {
  /** mass.ts 的体段读数。 */
  segments: readonly SegmentMass[]
  /** 绑定姿态下骨的位置（模型空间，米）。 */
  bonePos: (name: string) => THREE.Vector3
  /** 按体段名给碰撞采样球；不给就按体积与骨长推一串等效球。 */
  spheres?: (name: string) => readonly EngineSphere[] | undefined
}

/**
 * 足部的碰撞球：脚底两侧各一排（每侧四颗，共八颗），由足部网格的包围盒摆出来（脚尖朝 +z，
 * 脚底在 lo.y）。
 *
 * 为什么不用等效球串：足部的骨（踝 → 趾骨）在绑定姿态下几乎重合，等效球串退化成一个球，
 * 人偶等于踩在一个球上，落地时脚被撞得高速自转，站立时也没有支撑面可言。
 * 为什么不用三个共线的球：脚绕长轴的侧倾（内翻 / 外翻）没有支撑。脚只要侧倾一点，三个接触
 * 点就挤成一条极窄的三角形，法向行近乎线性相关，解出来的法向冲量成百上千（实测站立时右脚
 * 出现过 +479、−336、−154 N·s，整条腿的锚点冲量跟着炸到 10 N·s 量级）。脚底是有宽度的面，
 * 侧倾要由两侧的接触点撑住。
 */
function footSpheres(lo: THREE.Vector3, hi: THREE.Vector3, origin: THREE.Vector3): EngineSphere[] {
  const width = hi.x - lo.x
  const height = hi.y - lo.y
  const length = hi.z - lo.z
  const r = Math.min(width, height) * 0.3
  const x = (lo.x + hi.x) / 2
  const dx = Math.max(0, width / 2 - r)
  const out: EngineSphere[] = []
  for (const z of [lo.z + r, lo.z + length * 0.36, lo.z + length * 0.68, hi.z - r]) {
    for (const side of [-1, 1]) {
      out.push({ center: new THREE.Vector3(x + side * dx, lo.y + r, z).sub(origin), radius: r })
    }
  }
  return out
}

/**
 * 没有实测形状时，按体段体积与骨长推一串等效球：把体段当成一根等截面圆柱，半径
 * r = √(V / (π·L))，沿骨轴排开，间距约 1.5r（相邻球重叠一半），最多 6 个。
 * 球串整体平移到质心所在的轴向位置（质心横向偏移保留）。
 */
function deriveSpheres(origin: THREE.Vector3, end: THREE.Vector3, com: THREE.Vector3, volume: number): EngineSphere[] {
  const axis = end.clone().sub(origin)
  const len = axis.length()
  const off = com.clone().sub(origin)
  if (len < 1e-6) return [{ center: off, radius: Math.cbrt((3 * volume) / (4 * Math.PI)) }]
  const dir = axis.divideScalar(len)
  const r = Math.sqrt(volume / (Math.PI * len))
  const lateral = off.clone().addScaledVector(dir, -off.dot(dir))
  const n = Math.min(6, Math.max(1, Math.round(len / (1.5 * r))))
  const t0 = Math.min(r, len / 2)
  const t1 = Math.max(len - r, len / 2)
  const out: EngineSphere[] = []
  for (let k = 0; k < n; k++) {
    const t = n === 1 ? len / 2 : t0 + ((t1 - t0) * k) / (n - 1)
    out.push({ center: lateral.clone().addScaledVector(dir, t), radius: r })
  }
  return out
}

export function buildEngineModel(input: EngineModelInput): EngineModel {
  const at = (name: string): THREE.Vector3 => {
    const v = input.bonePos(name)
    if (v === undefined) throw new Error(`引擎模型缺骨 ${name}`)
    return v.clone()
  }
  const index = new Map(NODES.map((n, i) => [n.name, i]))
  const bodies: EngineBodySpec[] = NODES.map((node, i) => {
    const seg = input.segments.find((s) => s.name === node.name)
    if (seg === undefined) throw new Error(`引擎模型缺体段 ${node.name}`)
    const origin = at(node.bone)
    const spheres = input.spheres?.(node.name)
      ?? (node.name.startsWith('foot')
        ? footSpheres(seg.bounds.lo, seg.bounds.hi, origin)
        : deriveSpheres(origin, at(node.child), seg.com, seg.volume))
    return {
      name: node.name,
      index: i,
      parent: node.parent === null ? -1 : index.get(node.parent)!,
      bone: node.bone,
      mass: seg.mass,
      invMass: 1 / seg.mass,
      com: seg.com.clone().sub(origin),
      principal: new THREE.Vector3(seg.inertiaTransverse, seg.inertiaAxial, seg.inertiaTransverse),
      frame: new THREE.Quaternion().setFromUnitVectors(Y, seg.axis),
      origin,
      spheres,
      boundRadius: spheres.reduce((m, s) => Math.max(m, s.center.length() + s.radius), 0),
    }
  })
  const joints: EngineJointSpec[] = []
  for (const node of NODES) {
    if (node.parent === null || node.joint === null) continue
    const p = NODES[index.get(node.parent)!]!
    const anatomy = ANATOMY_LIMITS[node.joint] ?? null
    const childAxis = at(node.child).sub(at(node.bone)).normalize()
    const parentDir = at(p.child).sub(at(p.bone)).normalize()
    let hingeAxis: THREE.Vector3 | null = null
    let hingeRange: [number, number] | null = null
    if (anatomy?.hinge !== undefined) {
      hingeAxis = new THREE.Vector3().crossVectors(childAxis, anatomy.hinge.dir.clone().normalize()).normalize()
      const thetaS = signedAngleAbout(parentDir, childAxis, hingeAxis)
      hingeRange = [-thetaS - anatomy.hinge.antiMaxDeg * DEG, anatomy.hinge.maxDeg * DEG - thetaS]
    }
    joints.push({
      name: node.joint,
      parent: index.get(node.parent)!,
      child: index.get(node.name)!,
      anchorParent: at(node.bone).sub(at(p.bone)),
      anchorChild: new THREE.Vector3(),
      childAxis,
      parentDir,
      anatomy,
      hingeAxis,
      hingeRange,
    })
  }
  let totalMass = 0
  for (const b of bodies) totalMass += b.mass
  return { bodies, joints, totalMass }
}
