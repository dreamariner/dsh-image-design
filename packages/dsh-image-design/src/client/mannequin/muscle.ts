// 肌肉隆起（issue 010 Phase 4 余项）：按关节角与体型肌肉量驱动的渲染侧位移场。
//
// 分层与矫正层一致（corrective.ts）：
//   · 只在渲染侧生效，位移写在蒙皮前的 bind 顶点上；碰撞云 / 审计 / 求解器读的
//     host.applyPose 几何是未叠加的 bind 位置，不受影响。
//   · 顶点集合从**蒙皮权重 + 绑定姿态的几何区域掩码**推导，不写死顶点下标；
//     体型 morph 后由 viewer 重烘，顶点与权重随新几何走。
//   · 激活量用**摆好的骨骼位置**量几何角（三骨链夹角 / 骨向与躯干系夹角），
//     不用求解过渡态的欧拉分量（corrective.ts 头注的 2026-11-22 尖刺事故：
//     欧拉分量在级联与过渡态下互相污染，几何夹角才与姿势怎么解出来无关）。
//
// 激活口径：沿肌肉收缩方向的关节位移（相对绑定姿态基线，clamp 到 0..1）。
//   · 肱二头肌：肘屈增量（三骨链 arm → foreArm → hand 的夹角变大）；
//   · 肱三头肌：肘伸增量（同一夹角变小）；
//   · 股四头肌：膝伸增量 + 髋屈增量（股直肌跨髋，髋屈项权重 0.4）；
//   · 腘绳肌：膝屈增量 + 髋伸增量（半腱 / 半膜跨髋，髋伸项权重 0.3）；
//   · 腓肠肌：踝跖屈增量；
//   · 臀大肌：髋伸增量；
//   · 胸大肌：肩水平屈（手臂向前）增量与肩内收（手臂靠近体侧）增量取大者；
//   · 三角肌：肩外展增量。
//
// 绑定姿态（全零关节表）下所有增量 = 0，累计结果为空 Map（位移逐位为 0）。
//
// 幅度 = 激活量 × 体型肌肉量（macrodetails 的 muscle，0..1）× 肌群上限 × 总强度。
// 每顶点所有肌群求和后再做一次硬上限（MUSCLE_TOTAL_CAP_M），保证有界。

import * as THREE from 'three'
import {
  BONE, foreArmBones, shinBones, thighBones, upperArmBones,
} from './body.ts'

const DEG = Math.PI / 180
const RAD = 180 / Math.PI

/** 总强度（内部可调开关）：0 = 关闭肌肉隆起，1 = 正常。 */
export const MUSCLE_BULGE_STRENGTH = 1

/** 每顶点位移硬上限（米）：所有肌群叠加后的最终上限。 */
export const MUSCLE_TOTAL_CAP_M = 0.02

/** 激活量低于这个值视为 0（绑定姿态的浮点噪声在这里被吃掉）。 */
const ACTIVATION_EPS = 1e-4

/** 权重低于这个值的顶点不进场（稀疏化，1mm 级以下的位移不值得存）。 */
const MIN_WEIGHT = 0.01

/** 最终位移低于这个值（米）的顶点不进场。 */
const MIN_DISPLACEMENT = 1e-6

/** 肌群 id（左右分开：两侧的权重骨集与激活几何不同）。 */
export type MuscleGroupId =
  | 'bicepsL' | 'bicepsR'
  | 'tricepsL' | 'tricepsR'
  | 'quadricepsL' | 'quadricepsR'
  | 'hamstringsL' | 'hamstringsR'
  | 'gastrocnemiusL' | 'gastrocnemiusR'
  | 'gluteusL' | 'gluteusR'
  | 'pectoralisL' | 'pectoralisR'
  | 'deltoidL' | 'deltoidR'

type MuscleSide = 'L' | 'R'

/** 一侧的肢体骨名。 */
const LIMB: Record<MuscleSide, {
  arm: string; foreArm: string; hand: string
  upLeg: string; leg: string; foot: string; toe: string
}> = {
  L: {
    arm: BONE.armL, foreArm: BONE.foreArmL, hand: BONE.handL,
    upLeg: BONE.upLegL, leg: BONE.legL, foot: BONE.footL, toe: BONE.toeL,
  },
  R: {
    arm: BONE.armR, foreArm: BONE.foreArmR, hand: BONE.handR,
    upLeg: BONE.upLegR, leg: BONE.legR, foot: BONE.footR, toe: BONE.toeR,
  },
}

/** 烘焙与运行时读角都要用的骨名（缺一根就整组跳过）。 */
const NEEDED_BONES: readonly string[] = [
  BONE.spine1, BONE.spine3,
  BONE.clavicleL, BONE.clavicleR, BONE.upLegL, BONE.upLegR,
  BONE.armL, BONE.foreArmL, BONE.handL,
  BONE.legL, BONE.footL, BONE.toeL,
  BONE.armR, BONE.foreArmR, BONE.handR,
  BONE.legR, BONE.footR, BONE.toeR,
]

/** 躯干前向 / 左向 / 上向的绑定系（由骨位现算，不写死轴）。
 *
 *  ⚠ 侧向参考取**锁骨**（clavicle.L/R）而不是左右大腿：大腿在 walk / run / sit 里
 *  前后摆动，用它定侧向会把「前向」带着一起转，hipFlex 读数的符号就反了
 *  （实测 walk 的右腿后伸 22° 被读成前屈 23°）。锁骨只随胸廓走，不受腿影响。 */
interface BodyFrame {
  up: THREE.Vector3
  down: THREE.Vector3
  left: THREE.Vector3
  forward: THREE.Vector3
}

/** 各关节的几何读数（度 / 分量）。 */
export interface MuscleMeasures {
  elbowDeg: Record<MuscleSide, number>
  kneeDeg: Record<MuscleSide, number>
  ankleDeg: Record<MuscleSide, number>
  hipFlexDeg: Record<MuscleSide, number>
  shoulderElevDeg: Record<MuscleSide, number>
  shoulderForward: Record<MuscleSide, number>
}

/** 肌群区域：沿骨段的轴向带 + 角向瓣，或骨端附近的球 + 法向掩码。 */
type LobeRef = 'forward' | 'back'

interface LimbRegionDef {
  kind: 'limb'
  from: string
  to: string
  t0: number
  t1: number
  feather: number
  lobe: LobeRef
  innerDeg: number
  outerDeg: number
  /** 只取一侧（胸大肌用，避开胸骨中线）：按顶点在躯干左向上的分量过滤。 */
  sideSign?: 1 | -1
}

interface SphereRegionDef {
  kind: 'sphere'
  center: string
  offsetForward: number
  offsetUp: number
  radius: number
  normalRef: 'forward' | 'back' | 'outward'
  normalLo: number
  normalHi: number
  /** outward 参考方向的侧别。 */
  sideSign?: 1 | -1
}

type RegionDef = LimbRegionDef | SphereRegionDef

export interface MuscleGroupDef {
  id: MuscleGroupId
  weightBones: string[]
  region: RegionDef
  /** 满激活、肌肉量 1、强度 1 时的位移上限（米）。 */
  maxBulgeM: number
}

/** 胸腔骨集（同侧锁骨 / 肩胛 + 胸椎）：胸大肌的蒙皮权重来源。 */
const chestBones = (side: MuscleSide): string[] => [
  BONE.spine1, BONE.spine2, BONE.spine3,
  side === 'L' ? BONE.clavicleL : BONE.clavicleR,
  side === 'L' ? BONE.scapulaL : BONE.scapulaR,
]

/** 骨盆 + 同侧大腿：臀大肌的蒙皮权重来源。 */
const gluteBones = (side: MuscleSide): string[] => [
  BONE.hips,
  side === 'L' ? BONE.pelvisL : BONE.pelvisR,
  ...thighBones(side === 'L' ? 'Left' : 'Right'),
]

const sideOf = (id: MuscleGroupId): MuscleSide => (id.endsWith('L') ? 'L' : 'R')

/** 一侧的上臂 / 大腿 / 小腿 / 躯干 / 肩部骨集。 */
const groupBones = (kind: string, side: MuscleSide): string[] => {
  switch (kind) {
    case 'biceps':
    case 'triceps':
      return upperArmBones(side === 'L' ? 'Left' : 'Right')
    case 'quadriceps':
    case 'hamstrings':
      return thighBones(side === 'L' ? 'Left' : 'Right')
    case 'gastrocnemius':
      return shinBones(side === 'L' ? 'Left' : 'Right')
    case 'gluteus':
      return gluteBones(side)
    case 'pectoralis':
      return chestBones(side)
    case 'deltoid':
      return [
        ...upperArmBones(side === 'L' ? 'Left' : 'Right'),
        side === 'L' ? BONE.scapulaL : BONE.scapulaR,
        side === 'L' ? BONE.clavicleL : BONE.clavicleR,
      ]
    default:
      return []
  }
}

const limbGroup = (
  id: MuscleGroupId,
  kind: 'biceps' | 'triceps' | 'quadriceps' | 'hamstrings' | 'gastrocnemius',
  from: string,
  to: string,
  t0: number,
  t1: number,
  feather: number,
  lobe: LobeRef,
  innerDeg: number,
  outerDeg: number,
  maxBulgeM: number,
  sideSign?: 1 | -1,
): MuscleGroupDef => ({
  id,
  weightBones: groupBones(kind, sideOf(id)),
  region: { kind: 'limb', from, to, t0, t1, feather, lobe, innerDeg, outerDeg, sideSign },
  maxBulgeM,
})

/**
 * 肌群表（每侧一份）。
 *
 * 区域参数按 A-pose 的实测骨位选定：t 是沿骨段的归一化轴向位置（0 = 近端骨，
 * 1 = 远端骨），innerDeg / outerDeg 是相对「前 / 后」参考方向的角向瓣；
 * 球区域用于肌肉起点在骨盆 / 肩峰的臀大肌与三角肌。
 */
export const MUSCLE_GROUPS: readonly MuscleGroupDef[] = (() => {
  const out: MuscleGroupDef[] = []
  for (const side of ['L', 'R'] as const) {
    const limb = LIMB[side]
    out.push(
      limbGroup(`biceps${side}`, 'biceps', limb.arm, limb.foreArm,
        0.12, 0.72, 0.12, 'forward', 30, 85, 0.010),
      limbGroup(`triceps${side}`, 'triceps', limb.arm, limb.foreArm,
        0.18, 0.88, 0.12, 'back', 28, 80, 0.008),
      limbGroup(`quadriceps${side}`, 'quadriceps', limb.upLeg, limb.leg,
        0.08, 0.82, 0.14, 'forward', 32, 85, 0.013),
      limbGroup(`hamstrings${side}`, 'hamstrings', limb.upLeg, limb.leg,
        0.12, 0.90, 0.12, 'back', 28, 80, 0.011),
      limbGroup(`gastrocnemius${side}`, 'gastrocnemius', limb.leg, limb.foot,
        0.05, 0.80, 0.12, 'back', 28, 80, 0.009),
      {
        id: `gluteus${side}`,
        weightBones: groupBones('gluteus', side),
        region: {
          kind: 'sphere',
          center: limb.upLeg,
          offsetForward: -0.05,
          offsetUp: 0.025,
          radius: 0.09,
          normalRef: 'back',
          normalLo: -0.05,
          normalHi: 0.55,
        },
        maxBulgeM: 0.014,
      },
      {
        id: `pectoralis${side}`,
        weightBones: groupBones('pectoralis', side),
        region: {
          kind: 'limb',
          from: BONE.spine1,
          to: BONE.spine3,
          t0: 0.15,
          t1: 0.95,
          feather: 0.12,
          lobe: 'forward',
          innerDeg: 32,
          outerDeg: 80,
          sideSign: side === 'L' ? 1 : -1,
        },
        maxBulgeM: 0.007,
      },
      {
        id: `deltoid${side}`,
        weightBones: groupBones('deltoid', side),
        region: {
          kind: 'sphere',
          center: limb.arm,
          offsetForward: 0,
          offsetUp: 0.005,
          radius: 0.075,
          normalRef: 'outward',
          normalLo: 0,
          normalHi: 0.5,
          sideSign: side === 'L' ? 1 : -1,
        },
        maxBulgeM: 0.010,
      },
    )
  }
  return out
})()

/** 烘焙输入：与 CorrectiveInput 同口径（bind 位置 / 权重 / 绑定骨位），另加 bind 法线。 */
export interface MuscleBakeInput {
  /** bind 顶点位置（模型空间，米）。 */
  position: Float32Array
  /** bind 顶点法线（与 position 同序，隆起方向）。 */
  normal: Float32Array
  /** 参与烘焙的顶点数（运行时传 bodyVertexCount，helper 立方体不进来）。 */
  vertexCount: number
  skinIndex: { getComponent(i: number, k: number): number }
  skinWeight: { getComponent(i: number, k: number): number }
  boneIndex(name: string): number
  bindBonePos(boneIdx: number): THREE.Vector3
}

/** 一个肌群的烘焙结果：顶点下标、权重、bind 法线（每顶点 3 分量）、单群幅度上限。 */
export interface MuscleField {
  indices: Int32Array
  weights: Float32Array
  normals: Float32Array
  maxBulgeM: number
}

/** 烘焙结果：肌群场 + 绑定姿态的关节读数基线（键口径 = 当前读数 − 基线）。 */
export interface MuscleData {
  perGroup: Map<MuscleGroupId, MuscleField>
  bind: MuscleMeasures
}

/** 运行时输入：摆好的骨位 + 体型肌肉量 + 总强度。 */
export interface MusclePoseCtx {
  bonePos(name: string): THREE.Vector3
  /** 体型肌肉量 0..1（normalizeMacro 的 muscle）。 */
  muscleAmount: number
  /** 总强度（缺省 MUSCLE_BULGE_STRENGTH）。 */
  strength?: number
}

// ── 几何读数 ─────────────────────────────────────────────────────────────

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function smooth01(t: number): number {
  const c = t < 0 ? 0 : t > 1 ? 1 : t
  return c * c * (3 - 2 * c)
}

function safeNorm(v: THREE.Vector3, fallback: THREE.Vector3): THREE.Vector3 {
  const len = v.length()
  if (!(len > 1e-9)) return fallback.clone()
  return v.clone().divideScalar(len)
}

function frameOf(bonePos: (name: string) => THREE.Vector3): BodyFrame {
  const spine1 = bonePos(BONE.spine1)
  const spine3 = bonePos(BONE.spine3)
  const clavL = bonePos(BONE.clavicleL)
  const clavR = bonePos(BONE.clavicleR)
  const up = safeNorm(spine3.clone().sub(spine1), new THREE.Vector3(0, 1, 0))
  const fwd = safeNorm(new THREE.Vector3().crossVectors(clavL.clone().sub(clavR), up), new THREE.Vector3(0, 0, 1))
  const left = safeNorm(new THREE.Vector3().crossVectors(up, fwd), new THREE.Vector3(1, 0, 0))
  return { up, down: up.clone().negate(), left, forward: fwd }
}

/** 三骨链在中间骨处的几何夹角（度，伸直 = 0）。 */
function chainDeg(a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3): number {
  const d1 = b.clone().sub(a).normalize()
  const d2 = c.clone().sub(b).normalize()
  const dot = THREE.MathUtils.clamp(d1.dot(d2), -1, 1)
  return Math.acos(dot) * RAD
}

/** 髋屈曲（有符号，度）：大腿相对躯干向下方向的前后摆角，前屈为正、后伸为负。
 *  参考系取躯干（胸椎上向 + 锁骨定前向），不受另一条腿的摆动影响。 */
function hipFlexDegOf(
  bonePos: (name: string) => THREE.Vector3,
  side: MuscleSide,
  frame: BodyFrame,
): number {
  const limb = LIMB[side]
  const hip = bonePos(limb.upLeg)
  const knee = bonePos(limb.leg)
  const thigh = knee.clone().sub(hip).normalize()
  return Math.atan2(thigh.dot(frame.forward), -thigh.dot(frame.up)) * RAD
}

/** 肩外展（手臂相对躯干向下方向的抬升，度）：自然下垂 ≈ 0，A-pose ≈ 40。 */
function shoulderElevDegOf(
  bonePos: (name: string) => THREE.Vector3,
  side: MuscleSide,
  frame: BodyFrame,
): number {
  const limb = LIMB[side]
  const arm = bonePos(limb.arm)
  const fore = bonePos(limb.foreArm)
  const dir = fore.clone().sub(arm).normalize()
  return Math.acos(THREE.MathUtils.clamp(dir.dot(frame.down), -1, 1)) * RAD
}

/** 肩矢状前向分量（−1..1）：手臂向前为正，向后为负。 */
function shoulderForwardOf(
  bonePos: (name: string) => THREE.Vector3,
  side: MuscleSide,
  frame: BodyFrame,
): number {
  const limb = LIMB[side]
  const arm = bonePos(limb.arm)
  const fore = bonePos(limb.foreArm)
  return fore.clone().sub(arm).normalize().dot(frame.forward)
}

/** 当前骨架位姿的几何读数（躯干参考系只算一次）。 */
export function measureMusclePose(bonePos: (name: string) => THREE.Vector3): MuscleMeasures {
  const frame = frameOf(bonePos)
  const out: MuscleMeasures = {
    elbowDeg: { L: 0, R: 0 },
    kneeDeg: { L: 0, R: 0 },
    ankleDeg: { L: 0, R: 0 },
    hipFlexDeg: { L: 0, R: 0 },
    shoulderElevDeg: { L: 0, R: 0 },
    shoulderForward: { L: 0, R: 0 },
  }
  for (const side of ['L', 'R'] as const) {
    const limb = LIMB[side]
    const arm = bonePos(limb.arm)
    const fore = bonePos(limb.foreArm)
    const hand = bonePos(limb.hand)
    const upLeg = bonePos(limb.upLeg)
    const leg = bonePos(limb.leg)
    const foot = bonePos(limb.foot)
    const toe = bonePos(limb.toe)
    out.elbowDeg[side] = chainDeg(arm, fore, hand)
    out.kneeDeg[side] = chainDeg(upLeg, leg, foot)
    out.ankleDeg[side] = chainDeg(leg, foot, toe)
    out.hipFlexDeg[side] = hipFlexDegOf(bonePos, side, frame)
    out.shoulderElevDeg[side] = shoulderElevDegOf(bonePos, side, frame)
    out.shoulderForward[side] = shoulderForwardOf(bonePos, side, frame)
  }
  return out
}

/** 肌肉激活量（0..1）：当前几何读数相对绑定基线的增量，按收缩方向归一。 */
export function muscleActivationOf(id: MuscleGroupId, m: MuscleMeasures, bind: MuscleMeasures): number {
  const side = sideOf(id)
  const kind = id.slice(0, -1)
  switch (kind) {
    case 'biceps':
      // 归一化 60°：绑定姿态已屈 46.9°，再屈 60° ≈ 107° 总屈曲（接近生理上限）
      return clamp01((m.elbowDeg[side] - bind.elbowDeg[side]) / 60)
    case 'triceps':
      return clamp01((bind.elbowDeg[side] - m.elbowDeg[side]) / 55)
    case 'quadriceps': {
      const kneeExt = clamp01((bind.kneeDeg[side] - m.kneeDeg[side]) / 30)
      const hipFlex = clamp01((m.hipFlexDeg[side] - bind.hipFlexDeg[side]) / 95)
      return clamp01(0.6 * kneeExt + 0.4 * hipFlex)
    }
    case 'hamstrings': {
      const kneeFlex = clamp01((m.kneeDeg[side] - bind.kneeDeg[side]) / 100)
      const hipExt = clamp01((bind.hipFlexDeg[side] - m.hipFlexDeg[side]) / 35)
      return clamp01(0.7 * kneeFlex + 0.3 * hipExt)
    }
    case 'gastrocnemius':
      return clamp01((bind.ankleDeg[side] - m.ankleDeg[side]) / 55)
    case 'gluteus':
      return clamp01((bind.hipFlexDeg[side] - m.hipFlexDeg[side]) / 35)
    case 'pectoralis': {
      const forward = clamp01((m.shoulderForward[side] - bind.shoulderForward[side]) / 0.85)
      const adduct = clamp01((bind.shoulderElevDeg[side] - m.shoulderElevDeg[side]) / 50)
      return Math.max(forward, adduct)
    }
    case 'deltoid':
      return clamp01((m.shoulderElevDeg[side] - bind.shoulderElevDeg[side]) / 60)
    default:
      return 0
  }
}

// ── 区域掩码 ─────────────────────────────────────────────────────────────

interface PreparedLimb {
  kind: 'limb'
  ax: number; ay: number; az: number
  ux: number; uy: number; uz: number
  len: number
  t0: number; t1: number; feather: number
  tx: number; ty: number; tz: number
  inner: number; outer: number
  /** 侧向过滤：沿躯干左向的分量（模型空间侧别不写死坐标轴）。 */
  lx: number; ly: number; lz: number
  sideSign?: 1 | -1
}

interface PreparedSphere {
  kind: 'sphere'
  cx: number; cy: number; cz: number
  rInner: number
  rOuter: number
  nx: number; ny: number; nz: number
  normalLo: number; normalHi: number
}

type PreparedRegion = PreparedLimb | PreparedSphere

function prepareRegion(
  region: RegionDef,
  bindPos: Map<string, THREE.Vector3>,
  frame: BodyFrame,
): PreparedRegion | null {
  if (region.kind === 'limb') {
    const a = bindPos.get(region.from)
    const b = bindPos.get(region.to)
    if (a === undefined || b === undefined) return null
    const axis = b.clone().sub(a)
    const len = axis.length()
    if (!(len > 1e-6)) return null
    const unit = axis.divideScalar(len)
    const refBase = region.lobe === 'forward' ? frame.forward : frame.forward.clone().negate()
    const target = refBase.clone().addScaledVector(unit, -refBase.dot(unit))
    if (target.lengthSq() < 1e-12) return null
    target.normalize()
    return {
      kind: 'limb',
      ax: a.x, ay: a.y, az: a.z,
      ux: unit.x, uy: unit.y, uz: unit.z,
      len,
      t0: region.t0, t1: region.t1, feather: region.feather,
      tx: target.x, ty: target.y, tz: target.z,
      inner: Math.cos(region.innerDeg * DEG),
      outer: Math.cos(region.outerDeg * DEG),
      lx: frame.left.x, ly: frame.left.y, lz: frame.left.z,
      sideSign: region.sideSign,
    }
  }
  const center = bindPos.get(region.center)
  if (center === undefined) return null
  const c = center.clone()
    .addScaledVector(frame.forward, region.offsetForward)
    .addScaledVector(frame.up, region.offsetUp)
  let ref: THREE.Vector3
  if (region.normalRef === 'forward') ref = frame.forward.clone()
  else if (region.normalRef === 'back') ref = frame.forward.clone().negate()
  else {
    ref = frame.left.clone().multiplyScalar(region.sideSign ?? 1)
      .addScaledVector(frame.up, 0.35)
      .normalize()
  }
  return {
    kind: 'sphere',
    cx: c.x, cy: c.y, cz: c.z,
    rInner: region.radius * 0.55,
    rOuter: region.radius,
    nx: ref.x, ny: ref.y, nz: ref.z,
    normalLo: region.normalLo, normalHi: region.normalHi,
  }
}

/** 区域掩码（0..1，无分配：全部标量运算）。 */
function regionMask(
  region: PreparedRegion,
  px: number, py: number, pz: number,
  nx: number, ny: number, nz: number,
): number {
  if (region.kind === 'limb') {
    const rx = px - region.ax
    const ry = py - region.ay
    const rz = pz - region.az
    const proj = rx * region.ux + ry * region.uy + rz * region.uz
    const t = proj / region.len
    // 轴向带：两端各 feather 平滑收边
    const inStart = smooth01((t - region.t0) / region.feather)
    if (inStart <= 0) return 0
    const inEnd = 1 - smooth01((t - (region.t1 - region.feather)) / region.feather)
    if (inEnd <= 0) return 0
    const qx = rx - region.ux * proj
    const qy = ry - region.uy * proj
    const qz = rz - region.uz * proj
    const rlen = Math.hypot(qx, qy, qz)
    if (!(rlen > 1e-6)) return 0
    const cosA = (qx * region.tx + qy * region.ty + qz * region.tz) / rlen
    const lobe = smooth01((cosA - region.outer) / (region.inner - region.outer))
    if (lobe <= 0) return 0
    let side = 1
    if (region.sideSign !== undefined) {
      // 侧别量 = 顶点在躯干左向上的分量（不写死模型 +x：左右由骨架自己定义）
      const lat = px * region.lx + py * region.ly + pz * region.lz
      side = smooth01((region.sideSign * lat - 0.005) / 0.045)
    }
    return inStart * inEnd * lobe * side
  }
  const dx = px - region.cx
  const dy = py - region.cy
  const dz = pz - region.cz
  const dist = Math.hypot(dx, dy, dz)
  const radial = 1 - smooth01((dist - region.rInner) / (region.rOuter - region.rInner))
  if (radial <= 0) return 0
  const dotn = nx * region.nx + ny * region.ny + nz * region.nz
  const normalMask = smooth01((dotn - region.normalLo) / (region.normalHi - region.normalLo))
  return radial * normalMask
}

// ── 烘焙 ─────────────────────────────────────────────────────────────────

function weightSum(
  input: MuscleBakeInput,
  i: number,
  boneIdx: readonly number[],
): number {
  let w = 0
  for (let k = 0; k < 4; k++) {
    const sw = input.skinWeight.getComponent(i, k)
    if (sw === 0) continue
    if (boneIdx.includes(input.skinIndex.getComponent(i, k))) w += sw
  }
  return w
}

/**
 * 烘焙肌肉场（确定性：同网格同权重 → 逐位一致）。
 *
 * 顶点权重 = 肌群骨集的蒙皮权重之和 × 几何区域掩码；区域只依赖绑定骨位与
 * 绑定法线，所以体型 morph 后重烘即可跟着新几何走。
 */
export function bakeMuscleFields(input: MuscleBakeInput): MuscleData {
  const bodyCount = Math.max(0, Math.min(
    input.vertexCount,
    Math.floor(input.position.length / 3),
    Math.floor(input.normal.length / 3),
  ))
  const bindPos = new Map<string, THREE.Vector3>()
  for (const name of NEEDED_BONES) {
    const idx = input.boneIndex(name)
    if (idx >= 0) bindPos.set(name, input.bindBonePos(idx))
  }
  const bonePos = (name: string): THREE.Vector3 =>
    bindPos.get(name)?.clone() ?? new THREE.Vector3()
  const frame = frameOf(bonePos)
  const bind = measureMusclePose(bonePos)

  const perGroup = new Map<MuscleGroupId, MuscleField>()
  for (const def of MUSCLE_GROUPS) {
    const boneIdx = def.weightBones.map((n) => input.boneIndex(n))
    if (boneIdx.some((i) => i < 0)) continue
    const region = prepareRegion(def.region, bindPos, frame)
    if (region === null) continue
    const indices: number[] = []
    const weights: number[] = []
    const normals: number[] = []
    for (let i = 0; i < bodyCount; i++) {
      const wb = weightSum(input, i, boneIdx)
      if (!(wb > 1e-6)) continue
      const px = input.position[i * 3]
      const py = input.position[i * 3 + 1]
      const pz = input.position[i * 3 + 2]
      let nx = input.normal[i * 3]
      let ny = input.normal[i * 3 + 1]
      let nz = input.normal[i * 3 + 2]
      const nl = Math.hypot(nx, ny, nz)
      if (!(nl > 1e-9)) continue
      nx /= nl; ny /= nl; nz /= nl
      const mask = regionMask(region, px, py, pz, nx, ny, nz)
      if (!(mask > 0)) continue
      const w = wb * mask
      if (w < MIN_WEIGHT) continue
      indices.push(i)
      weights.push(w)
      normals.push(nx, ny, nz)
    }
    if (indices.length === 0) continue
    perGroup.set(def.id, {
      indices: new Int32Array(indices),
      weights: new Float32Array(weights),
      normals: new Float32Array(normals),
      maxBulgeM: def.maxBulgeM,
    })
  }
  return { perGroup, bind }
}

// ── 运行时累计 ───────────────────────────────────────────────────────────

/**
 * 把当前姿势的肌肉隆起叠加进 out（index → bind 空间位移，米）。
 *
 * out 会被清空；绑定姿态下所有激活量低于 ACTIVATION_EPS，out 为空。
 * 位移方向 = bind 法线，幅度 = 激活量 × 肌肉量 × 单群上限 × 强度 × 顶点权重；
 * 每顶点叠加后做 MUSCLE_TOTAL_CAP_M 硬上限。
 */
export function accumulateMuscle(
  data: MuscleData,
  out: Map<number, THREE.Vector3>,
  ctx: MusclePoseCtx,
): void {
  out.clear()
  const muscle = clamp01(ctx.muscleAmount)
  const strength = ctx.strength ?? MUSCLE_BULGE_STRENGTH
  if (muscle <= 0 || !(strength > 0)) return
  const measures = measureMusclePose(ctx.bonePos)
  for (const [id, field] of data.perGroup) {
    const act = muscleActivationOf(id, measures, data.bind)
    if (!(act > ACTIVATION_EPS)) continue
    const amp = act * muscle * strength * field.maxBulgeM
    for (let k = 0; k < field.indices.length; k++) {
      const scale = field.weights[k] * amp
      if (!(scale > 0)) continue
      const i = field.indices[k]
      const d = new THREE.Vector3(
        field.normals[k * 3] * scale,
        field.normals[k * 3 + 1] * scale,
        field.normals[k * 3 + 2] * scale,
      )
      const ex = out.get(i)
      if (ex === undefined) out.set(i, d)
      else ex.add(d)
    }
  }
  const capSq = MUSCLE_TOTAL_CAP_M * MUSCLE_TOTAL_CAP_M
  for (const [i, d] of out) {
    const lenSq = d.lengthSq()
    if (lenSq > capSq) d.multiplyScalar(MUSCLE_TOTAL_CAP_M / Math.sqrt(lenSq))
    if (lenSq < MIN_DISPLACEMENT * MIN_DISPLACEMENT) out.delete(i)
  }
}
