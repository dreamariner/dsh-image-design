// 生物力学审计器（issue 010 Phase 0）：把「动作符不符合解剖与物理」量化成可归档的数字。
//
// 为什么需要它：现有门禁量的是「几何夹角 ≤182°」「穿深 ≤8mm」这类**标量**，量不出
// 方向性与结构性违规。issue 009 的收尾记录写明「pose-geometry 的肘/膝几何夹角量不出
// 方向性扭曲，肘折叠平面与前臂方向的门禁是空缺」，于是「奔跑手臂扭曲」「腕被拧 180°」
// 「肘像鸡翅膀外展」只能靠实机截图目检，回归无门禁可守。本审计器把这些违规变成可
// 断言、可归档、可回归的数字。
//
// 四类判据：
//   ① 关节限位：每关节 swing/twist 分解 + 超限量（用 anatomy.ts 的夹取器量「夹掉了多少」）
//   ② 铰链：肘/膝的带符号折叠角（屈曲为正、过伸为负）、折叠平面偏离解剖轴、远端骨绕
//      自身轴的扭转、近端骨为让铰链成立所需的轴向旋转；腕的「无轴向滚转」
//   ③ 代偿缺口：上举而锁骨未动（缺肩肱节律）、两髋不对称而骨盆未转、脊柱中段未动
//   ④ 物理：质心与支撑多边形裕度、穿深（复用 pose-contact.ts / pose-fuzz.ts 口径）
//
// 与骨架解耦：解剖量全部从「绑定姿态的骨链几何 + 解剖限位表」推导，骨名走 body.ts
// 的 BONE；Phase 1 换官方骨架后只需更新 HINGES / NO_TWIST / WINTER 里的骨名。
//
// 两个口径上的教训（都是第一版审计器踩的）：
//   · **超限量不能用 jointComfort 的利用率**：它被 `Math.min(1, …)` 封顶（舒适度指标），
//     永远报不出超限。改用 `clampJointAnatomy` 前后分解值之差。
//   · **屈曲角不能用 twist 分解量**：折叠平面偏离解剖轴时（当前求解器的常态），
//     twist 分量与几何折叠角脱钩，大角度下还会翻号（跪姿膝被报「过伸 159.8°」）。
//     改用绕解剖轴的**带符号折叠角** atan2((u×f)·a, u·f)：伸直 = 0，屈曲为正，过伸为负。
//   · **膝的铰链轴不能从绑定微弯推导**：绑定只折 8.1°，u×f 的方向被骨位微偏带出
//     20° 的噪声。膝改用解剖表的铰链方向（-z 主导，经预设表标定），轴 = 骨轴 × 摆向。
//   · **平面偏离不能拿「当前平面法向 vs 解剖轴」直接量角**：绑定姿态自带的小腿额状面
//     弓形（约 2.9°）叠在矢状面微屈（7.6°）上，平面法向本来就偏离声明轴 20.1°，连
//     静止姿态都被判违规。改为以「绕解剖轴转当前屈曲增量后的期望平面」为参考
//     （绑定 = 0、纯铰链 = 0、远端自转 = 0），声明轴与绑定平面的 20.1° 夹角单列为
//     标定量 axisDeviationDeg（2026-12-06 实测修正）。

import * as THREE from 'three'
import {
  ANATOMY_LIMITS, clampJointAnatomy, decomposeSwingTwist, jointComfort,
} from '../../src/client/mannequin/anatomy.ts'
import { JOINT_BONES, JOINT_CHILD } from '../../src/client/mannequin/rig.ts'
import {
  BONE, JOINT_NAMES, TORSO_BONE_SET, footBones, shinBones, thighBones,
  type JointName, type Side,
} from '../../src/client/mannequin/body.ts'
import type { JointRotations } from '../../src/client/mannequin/poses.ts'
import { convexHullXZ, pointInHullXZ } from '../../src/client/mannequin/external.ts'
import { scaledAnatomy } from '../../src/client/mannequin/solver.ts'
import { dominantBone, poseContactJoints, skinPositions, type PoseContact } from './pose-contact.ts'
import { groupPenetration } from './pose-fuzz.ts'
import type { RigFixture } from './rig-fixture.ts'

const DEG = 180 / Math.PI
const IDENTITY = new THREE.Quaternion()

/** 审计容差（度 / 毫米 / 厘米）。每一项都写明解剖依据，Phase 2 起升级为门禁。 */
export const AUDIT_TOL = {
  /** 铰链折叠平面偏离解剖轴的容差（度）：肘/膝几乎没有侧向自由度，留 10° 给软组织与测量。 */
  hingeOutOfPlaneDeg: 10,
  /**
   * 肘关节处远端骨绕自身轴的扭转上限（度）。
   *
   * ⚠ 2026-12-12 改（原来 10°）：本骨架**没有尺桡关节**，前臂的旋前 / 旋后就落在肘
   * 关节上（`anatomy.ts` 的 ANATOMY_LIMITS：elbowL/R `twist: [-90, 90]`，注释写着
   * 「本骨架无尺桡关节，前臂旋前旋后由肘 twist 承担」）。审计早先按「肘是铰链、
   * 旋前旋后属于尺桡关节」给了 10° 容差，于是**每一个摆出旋前 / 旋后的姿势都被判违规**
   *（实测 100 组 fuzz：189 条 distal-twist@elbow，全部是这一类）。
   * 口径改成与求解器一致：旋前旋后 ±90°（真人旋前 ~80°、旋后 ~85°）。
   * 膝仍按 10°（胫骨旋转本来就小）。
   */
  elbowDistalTwistDeg: 90,
  /** 腕的轴向滚转容差（度）：人腕没有绕前臂轴的滚转自由度。 */
  wristTwistDeg: 10,
  /** 肘过伸容差（度）。 */
  elbowHyperextensionDeg: 5,
  /** 膝过伸容差（度）。 */
  kneeHyperextensionDeg: 3,
  /** 限位超限量超过这个角度才算违规（度；数值噪声）。 */
  excessDeg: 0.5,
  /** 手臂穿深门禁（mm）：预设门禁水平。 */
  armPenMm: 8,
  /** 下肢穿深门禁（mm）。 */
  legPenMm: 8,
  /** 质心支撑裕度下限（cm）。 */
  balanceMarginCm: 0,
  /** 上举超过这个角度而锁骨未动 = 缺肩肱节律（度）。 */
  scapularElevationDeg: 90,
  /** 骨/脊柱段转动小于这个角度算「未动」（度）。 */
  segmentStaticDeg: 3,
  /** 两髋屈曲差超过这个角度而骨盆未转 = 步态缺骨盆旋转（度）。 */
  pelvisAsymmetryDeg: 20,
}

/** 违规码。severity = violation 是「这个姿势本身不合法」；gap 是「骨架缺这个自由度」的结构缺口。 */
export type ViolationCode =
  | 'swing-over'
  | 'twist-over'
  | 'wrist-twist'
  | 'hyperextension'
  | 'hinge-out-of-plane'
  | 'distal-twist'
  | 'proximal-twist-over'
  | 'balance'
  | 'penetration-arm'
  | 'penetration-leg'
  | 'scapular-static'
  | 'pelvis-static'
  | 'spine-static'

export interface Violation {
  code: ViolationCode
  severity: 'violation' | 'gap'
  /** 相关关节（没有则缺省）。 */
  joint?: string
  /** 实测值与限值（单位见 unit）。 */
  value: number
  limit: number
  unit: 'deg' | 'mm' | 'cm'
  message: string
}

export interface JointAudit {
  joint: JointName
  bone: string
  /** 摆角（度）：子骨偏离绑定方向的角度。 */
  swingDeg: number
  /** 绕骨轴的扭转（度，带符号）。 */
  twistDeg: number
  /** 限位利用率（0 = 居中，1 = 顶死；jointComfort 封顶 1，只作舒适度参考）。 */
  swingUtil: number
  twistUtil: number
  /** 超限量（度）：解剖夹取器从摆角/扭转上夹掉了多少（0 = 在限内）。 */
  swingExcessDeg: number
  twistExcessDeg: number
  /** 求解器是否对这个关节做解剖夹取（childAxis 缺失的关节被 `clampAnatomyAll` 跳过）。 */
  clampedBySolver: boolean
}

export interface HingeAudit {
  joint: 'elbowL' | 'elbowR' | 'kneeL' | 'kneeR'
  /** 几何折叠角（度，无符号）：近端骨向与远端骨向的夹角。 */
  foldDeg: number
  /** 带符号折叠角（度）：绕解剖轴，伸直 = 0，屈曲为正，过伸为负。 */
  flexionDeg: number
  /** 绑定姿态的带符号折叠角（度）：肘 46.9°、膝 7.6° 的放松弯。 */
  bindFoldDeg: number
  /**
   * 折叠平面偏离「铰链一致期望平面」的角度（度，0..90）：0 = 纯铰链。
   *
   * 期望平面 = 把绑定远端方向绕解剖轴转「当前屈曲增量」后的平面。它在绑定姿态下
   * 恒为 0，且对「绑定姿态自带的小角度偏折」免疫（见 auditHinge 的注释）。
   */
  outOfPlaneDeg: number
  /** 远端骨绕自身轴相对近端骨的扭转（度）：肘应 ≈ 0，膝是胫骨旋转。 */
  distalTwistDeg: number
  /** 近端骨为让铰链成立所需的轴向旋转（度，带符号）：肱骨 ±90 / 股骨 ±45。 */
  requiredProximalTwistDeg: number
  /**
   * 标定量（度）：解剖表声明的铰链轴 vs 绑定折叠平面的几何法向的夹角。
   * 膝约 20.1°（绑定小腿有约 2.9° 的额状面弓形，叠加 7.6° 矢状面微屈）；肘无声明轴
   * 时为 null。这不是违规，是 Phase 1/2 校准铰链轴与网格静止形态的依据。
   */
  axisDeviationDeg: number | null
}

export interface NoTwistAudit {
  joint: string
  /** 绕参考轴的扭转（度，带符号）。 */
  twistDeg: number
  tolDeg: number
}

export interface CompensationAudit {
  /** 上臂相对胸廓「向下」的抬升角（度）：0 = 垂落，90 = 水平，180 = 上举。 */
  armElevationDeg: { L: number; R: number }
  /** 锁骨的**局部**转动（度）：0 = 锁骨没被驱动。 */
  clavicleRotDeg: { L: number; R: number }
  /** 骨盆的世界转动（度）。 */
  pelvisRotDeg: number
  /** 脊柱各段的**局部**转动（度）：spine / spine1 / spine2 / spine3。 */
  spineLocalRotDeg: { spine: number; spine1: number; spine2: number; spine3: number }
  /** 两髋带符号屈曲角（度，前屈为正、后伸为负）与不对称量。 */
  hipFlexDeg: { L: number; R: number; asymmetry: number }
}

export interface BalanceAudit {
  com: THREE.Vector3
  /** 支撑凸包（XZ 平面）。 */
  support: THREE.Vector3[]
  /** 质心到凸包边的最小有符号距离（米）：负 = 落在支撑外。 */
  margin: number
}

export interface BiomechReport {
  joints: JointAudit[]
  hinges: HingeAudit[]
  noTwist: NoTwistAudit[]
  compensation: CompensationAudit
  balance: BalanceAudit
  /** 穿深审计（applyPose=false 时为 null：正向对照直接写骨四元数，不能再套关节表）。 */
  penetration: { arm: PoseContact; legPen: number; legLabel: string } | null
  violations: Violation[]
}

export interface AuditOptions {
  /** 额外支撑点（椅子座面四角等）：平衡判定的支撑多边形要含它们。 */
  extraSupport?: THREE.Vector3[]
  /** 跳过「应用关节表」（调用方已把骨架摆好，例如正向对照里直接写骨四元数）。 */
  applyPose?: boolean
  /**
   * 这个姿势**声明了静态平衡**（`targets.balance === 'static'`）才查质心是否落在
   * 支撑多边形内。缺省 false：随机意图不带平衡声明，求解器也不做平衡投影。
   */
  requireBalance?: boolean
  /**
   * 体型的活动度缩放（`host.capability()?.rom`）。给了就按它缩放解剖表再判超限 ——
   * 求解器夹的也是缩放后的表（腰粗 / 年纪大 ⇒ 髋屈、弯腰、肩屈、膝屈上限都降），
   * 审计拿**标准表**去量会把「体型能力在起作用」误报成违规（实测 100 组里 3 例
   * 肩摆角超 0.8~2.3°，全是随机体型的活动度缩放）。
   */
  rom?: { hipFlexion: number; spineFlexion: number; shoulderFlexion: number; kneeFlexion: number }
}

// ── 骨访问 ────────────────────────────────────────────────────────────────

function boneOf(fx: RigFixture, name: string): THREE.Object3D {
  const o = fx.byName.get(name)
  if (o === undefined) throw new Error(`审计器缺骨：${name}`)
  return o
}

function pos(fx: RigFixture, name: string): THREE.Vector3 {
  return boneOf(fx, name).getWorldPosition(new THREE.Vector3())
}

function quat(fx: RigFixture, name: string): THREE.Quaternion {
  return boneOf(fx, name).getWorldQuaternion(new THREE.Quaternion())
}

function bindPos(fx: RigFixture, name: string): THREE.Vector3 {
  const p = fx.bindWorld.get(name)
  if (p === undefined) throw new Error(`审计器缺绑定骨位：${name}`)
  return p.clone()
}

/**
 * 关节骨**自己**的 twist 被 `applyRigPose` 挪了一半到它下面的扭转骨（Arm → ArmTwist），
 * 那是**皮肤分布**，不是关节自由度：解剖审计要量的是关节本身的旋转 ⇒ 取复合
 * （关节骨局部旋转 × 扭转骨局部旋转 = 挪走前的关节旋转）。
 *
 * 只对**近端侧**成立：前臂 / 小腿下面的扭转骨带的是**腕 / 踝**的滚转（下一关节的量），
 * 复合进去会把腕的旋前算进肘 —— 所以只列肩与髋。
 */
const PROXIMAL_TWIST: Partial<Record<JointName, string>> = {
  shoulderL: BONE.armTwistL,
  shoulderR: BONE.armTwistR,
  hipL: BONE.upLegTwistL,
  hipR: BONE.upLegTwistR,
}

/**
 * 远端扭转骨：腕 / 踝的轴向旋转被 `applyRigPose` 挪到了**下**扭转骨（前臂 / 小腿的
 * twist 骨），末端骨自己只留 `T⁻¹·q`。审计要量关节本身的旋转 ⇒ 复合回去：
 * `q = T·(T⁻¹·q)`（注意顺序与近端相反：近端是 `Q·T⁻¹` 再乘回 `T`）。
 */
const DISTAL_TWIST: Partial<Record<JointName, string>> = {
  wristL: BONE.foreArmTwistL,
  wristR: BONE.foreArmTwistR,
  ankleL: BONE.legTwistL,
  ankleR: BONE.legTwistR,
}

/** 关节骨 → 复合局部旋转（把皮肤分布挪走的轴向旋转乘回来）。 */
function compositeLocal(fx: RigFixture, joint: JointName, bone: THREE.Object3D): THREE.Quaternion {
  const q = bone.quaternion.clone()
  const twistName = PROXIMAL_TWIST[joint]
  if (twistName !== undefined) {
    const twist = fx.byName.get(twistName)
    return twist === undefined ? q : q.multiply(twist.quaternion)
  }
  const distalName = DISTAL_TWIST[joint]
  if (distalName !== undefined) {
    const twist = fx.byName.get(distalName)
    return twist === undefined ? q : twist.quaternion.clone().multiply(q)
  }
  return q
}

/**
 * 躯干关节的**整段**骨链（父 → 子）。
 *
 * 姿势表给 `spine` / `chest` / `neck` 的是**整段**旋转（腰椎 / 胸椎 / 颈椎），
 * `applyRigPose` 按份额摊到各节骨上（躯干分摊）。限位审计要量的是整段扭了多少
 * （解剖上「腰椎扭了 60°」与它摊在两节骨上各 30° 是同一件事）⇒ 取复合局部旋转。
 */
const TRUNK_CHAIN: Partial<Record<JointName, readonly string[]>> = {
  spine: [BONE.spine, BONE.spine1],
  chest: [BONE.spine2, BONE.spine3],
  neck: [BONE.neck, BONE.neck1, BONE.neck2],
}

/** 关节的 twist 轴（子骨方向，骨的局部系）：与 solver.childAxisOf 同口径，但补齐了脊柱/颈/头。 */
const CHILD_BONE: Record<JointName, string> = {
  pelvis: BONE.spine,
  clavicleL: BONE.armL,
  clavicleR: BONE.armR,
  spine: BONE.spine2,
  chest: BONE.neck,
  neck: BONE.head,
  head: BONE.headTop,
  shoulderL: JOINT_BONES[JOINT_CHILD.shoulderL!],
  elbowL: JOINT_BONES[JOINT_CHILD.elbowL!],
  wristL: BONE.handEndL,
  shoulderR: JOINT_BONES[JOINT_CHILD.shoulderR!],
  elbowR: JOINT_BONES[JOINT_CHILD.elbowR!],
  wristR: BONE.handEndR,
  hipL: JOINT_BONES[JOINT_CHILD.hipL!],
  kneeL: JOINT_BONES[JOINT_CHILD.kneeL!],
  ankleL: BONE.toeL,
  toesL: 'mixamorigLeftToeBig2',
  hipR: JOINT_BONES[JOINT_CHILD.hipR!],
  kneeR: JOINT_BONES[JOINT_CHILD.kneeR!],
  ankleR: BONE.toeR,
  toesR: 'mixamorigRightToeBig2',
}

/** solver 的 childAxisOf 只认 JOINT_CHILD + 腕/踝特例，脊柱/颈/头没有子关节 → 不夹取。 */
function clampedBySolver(joint: JointName): boolean {
  return joint in JOINT_CHILD
    || joint.startsWith('wrist')
    || joint.startsWith('ankle')
    || joint === 'pelvis'
    || joint.startsWith('clavicle')
}

/** 只蒙皮、不重新应用关节表（骨架已由调用方摆好）。 */
function skinCurrent(fx: RigFixture): Float32Array {
  fx.root.updateMatrixWorld(true)
  const m = new THREE.Matrix4()
  const v = new THREE.Vector3()
  const out = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    const px = fx.position.getX(i), py = fx.position.getY(i), pz = fx.position.getZ(i)
    let x = 0, y = 0, z = 0
    for (let k = 0; k < 4; k++) {
      const w = fx.skinWeight.getComponent(i, k)
      if (w === 0) continue
      const b = fx.skinIndex.getComponent(i, k)
      const bone = fx.boneList[b]
      if (bone === undefined) continue
      m.multiplyMatrices(bone.matrixWorld, fx.boneInverses[b])
      v.set(px, py, pz).applyMatrix4(m)
      x += w * v.x; y += w * v.y; z += w * v.z
    }
    out[i * 3] = x; out[i * 3 + 1] = y; out[i * 3 + 2] = z
  }
  return out
}

// ── ① 关节限位 ────────────────────────────────────────────────────────────

function auditJoint(fx: RigFixture, joint: JointName, rom?: AuditOptions['rom']): JointAudit {
  const boneName = JOINT_BONES[joint]
  const bone = boneOf(fx, boneName)
  // twist 轴 = **关节骨 → 子骨**的绑定方向（绑定姿态局部旋转全是单位阵 ⇒ 模型空间的
  // 差就是关节局部系里的轴）。这与求解器 `childAxisOf`（`chainOffset(关节, 子关节)`）
  // 同口径。
  //
  // ⚠ 不能用 `child.position`（子骨在**它自己父骨**里的局部位置）：肩 / 髋的子骨
  //   （前臂 / 小腿）挂在**扭转骨**下面，扭转骨带着皮肤分布的轴向旋转 ⇒ 同一个向量
  //   在扭转骨系里与在关节骨系里差一个扭转角。实测 fuzz case-21：按 `child.position`
  //   量出来摆角 67.1°，按求解器口径是 95.3°，两者对不上 ⇒ 夹取明明夹住了，审计却
  //   报「超限 1.2°」（100 组里 3 例）。
  const axis = bindPos(fx, CHILD_BONE[joint]).sub(bindPos(fx, boneName))
  if (axis.lengthSq() < 1e-12) throw new Error(`关节 ${joint} 的子骨 ${CHILD_BONE[joint]} 退化成长度 0`)
  axis.normalize()
  const chain = TRUNK_CHAIN[joint]
  const q = chain === undefined
    ? compositeLocal(fx, joint, bone)
    : chain.reduce((acc, name) => acc.multiply(boneOf(fx, name).quaternion), new THREE.Quaternion())
  const { swing, twistAngle } = decomposeSwingTwist(q, axis)
  const baseAnatomy = ANATOMY_LIMITS[joint]
  const anatomy = baseAnatomy !== undefined && rom !== undefined
    ? scaledAnatomy(baseAnatomy, joint, rom)
    : baseAnatomy
  let swingExcessDeg = 0
  let twistExcessDeg = 0
  let comfort = { swingUtil: 0, twistUtil: 0 }
  if (anatomy !== undefined) {
    comfort = jointComfort(q, axis, anatomy)
    // 超限量 = 夹取器夹掉了多少（夹取只缩量不改方向 ⇒ 差值就是超限量）
    const clamped = clampJointAnatomy(q, axis, anatomy)
    const after = decomposeSwingTwist(clamped, axis)
    swingExcessDeg = Math.max(0, swing.angleTo(IDENTITY) * DEG - after.swing.angleTo(IDENTITY) * DEG)
    twistExcessDeg = Math.max(0, Math.abs(twistAngle) * DEG - Math.abs(after.twistAngle) * DEG)
  }
  return {
    joint,
    bone: boneName,
    swingDeg: swing.angleTo(IDENTITY) * DEG,
    twistDeg: twistAngle * DEG,
    swingUtil: comfort.swingUtil,
    twistUtil: comfort.twistUtil,
    swingExcessDeg,
    twistExcessDeg,
    clampedBySolver: clampedBySolver(joint),
  }
}

// ── ② 铰链 ────────────────────────────────────────────────────────────────

interface HingeSpec {
  joint: HingeAudit['joint']
  proximal: string
  /**
   * 近端骨的**复合朝向**来源（扭转骨）：肱骨 / 股骨的一半 twist 被挪到扭转骨上，
   * 肘 / 膝的相对旋转必须相对复合后的肱骨 / 股骨量（= 挪走前的近端骨朝向）。
   */
  proxTwist: string
  center: string
  distal: string
  antiMaxDeg: number
  /** 远端骨绕自身轴的扭转容差（度）：肘 = 结构上应为 0；膝 = 胫骨旋转区间。 */
  distalTwistTolDeg: number
  /** 近端骨轴向旋转的解剖上限（度）：肱骨 ±90 / 股骨 ±45。 */
  proximalTwistMaxDeg: number
  /**
   * 轴的来源：'geometry' = 绑定折叠平面的法向（肘，绑定折 46.9° 条件好）；
   * 'table' = 解剖表的铰链摆向 × 骨轴（膝，绑定只折 8.1°，几何法向噪声大）。
   */
  axisFrom: 'geometry' | 'table'
}

const HINGES: readonly HingeSpec[] = [
  {
    joint: 'elbowL', proximal: BONE.armL, proxTwist: BONE.armTwistL,
    center: BONE.foreArmL, distal: BONE.handL,
    antiMaxDeg: AUDIT_TOL.elbowHyperextensionDeg,
    distalTwistTolDeg: AUDIT_TOL.elbowDistalTwistDeg, proximalTwistMaxDeg: 90,
    axisFrom: 'geometry',
  },
  {
    joint: 'elbowR', proximal: BONE.armR, proxTwist: BONE.armTwistR,
    center: BONE.foreArmR, distal: BONE.handR,
    antiMaxDeg: AUDIT_TOL.elbowHyperextensionDeg,
    distalTwistTolDeg: AUDIT_TOL.elbowDistalTwistDeg, proximalTwistMaxDeg: 90,
    axisFrom: 'geometry',
  },
  {
    joint: 'kneeL', proximal: BONE.upLegL, proxTwist: BONE.upLegTwistL,
    center: BONE.legL, distal: BONE.footL,
    antiMaxDeg: AUDIT_TOL.kneeHyperextensionDeg,
    distalTwistTolDeg: Math.max(...ANATOMY_LIMITS.kneeL.twist.map(Math.abs)), proximalTwistMaxDeg: 45,
    axisFrom: 'table',
  },
  {
    joint: 'kneeR', proximal: BONE.upLegR, proxTwist: BONE.upLegTwistR,
    center: BONE.legR, distal: BONE.footR,
    antiMaxDeg: AUDIT_TOL.kneeHyperextensionDeg,
    distalTwistTolDeg: Math.max(...ANATOMY_LIMITS.kneeR.twist.map(Math.abs)), proximalTwistMaxDeg: 45,
    axisFrom: 'table',
  },
]

function hingeSpec(joint: HingeAudit['joint']): HingeSpec {
  const spec = HINGES.find((s) => s.joint === joint)
  if (spec === undefined) throw new Error(`未知铰链关节：${joint}`)
  return spec
}

/** 绑定姿态的解剖屈曲轴（近端骨的局部系；本骨架绑定局部旋转全单位阵 ⇒ 等于世界系）。 */
function bindHingeAxis(
  fx: RigFixture,
  spec: HingeSpec,
): { axis: THREE.Vector3; bindFoldDeg: number; axisDeviationDeg: number | null } {
  const uB = bindPos(fx, spec.center).sub(bindPos(fx, spec.proximal)).normalize()
  const fB = bindPos(fx, spec.distal).sub(bindPos(fx, spec.center)).normalize()
  // 几何法向：绑定折叠平面的法向（肘绑定折 46.9°，条件好）。
  const geo = new THREE.Vector3().crossVectors(uB, fB)
  if (geo.lengthSq() < 1e-10) throw new Error(`${spec.joint} 无法推导铰链轴`)
  geo.normalize()
  // 声明轴：解剖表的铰链摆向 × 骨轴（绕 a 正转 ⇒ 远端骨朝摆向转 = 屈曲）。
  const dir = ANATOMY_LIMITS[spec.joint]?.hinge?.dir
  const declared = dir === undefined
    ? null
    : new THREE.Vector3().crossVectors(uB, dir.clone().normalize()).normalize()
  const axis = spec.axisFrom === 'table' ? declared : geo
  if (axis === null) throw new Error(`${spec.joint} 解剖表没有铰链方向`)
  const sinF = new THREE.Vector3().crossVectors(uB, fB).dot(axis)
  const bindFoldDeg = Math.atan2(sinF, uB.dot(fB)) * DEG
  // 标定量：声明轴与几何法向的夹角（两轴只定义到符号，取 0..90）。
  const axisDeviationDeg = declared === null
    ? null
    : Math.acos(Math.min(1, Math.abs(declared.dot(geo)))) * DEG
  return { axis, bindFoldDeg, axisDeviationDeg }
}

/** 绕解剖轴的带符号折叠角（度）：伸直 = 0，屈曲为正，过伸为负。 */
function signedFoldDeg(u: THREE.Vector3, f: THREE.Vector3, axis: THREE.Vector3): number {
  return Math.atan2(new THREE.Vector3().crossVectors(u, f).dot(axis), u.dot(f)) * DEG
}

function auditHinge(fx: RigFixture, spec: HingeSpec): HingeAudit {
  const { axis, bindFoldDeg, axisDeviationDeg } = bindHingeAxis(fx, spec)
  const uB = bindPos(fx, spec.center).sub(bindPos(fx, spec.proximal)).normalize()
  const fB = bindPos(fx, spec.distal).sub(bindPos(fx, spec.center)).normalize()
  const u = pos(fx, spec.center).sub(pos(fx, spec.proximal)).normalize()
  const f = pos(fx, spec.distal).sub(pos(fx, spec.center)).normalize()
  const qProx = quat(fx, spec.proxTwist)
  // 关节的远端骨是 `center`（肘 = 前臂、膝 = 小腿），不是 `distal`（手/足只是用来定
  // 远端方向的子骨）。拿 `distal` 算相对旋转会把腕/踝的旋转算进肘/膝（2026-12-06 实测：
  // 求解过的 a-pose 预设肘「远端扭转 −45.9°」，实为手的旋转）。
  const qCenter = quat(fx, spec.center)
  // 相对旋转（近端 → 远端）：绑定姿态下恒等。
  const qRel = qProx.clone().invert().multiply(qCenter)
  // 远端骨绕自身轴的扭转（旋前塞进肘）：关节空间量，绑定恒等 ⇒ 0。
  const distalTwistDeg = decomposeSwingTwist(qRel, fB).twistAngle * DEG
  // 屈曲角：绕解剖轴的带符号折叠角。近端骨局部系里量（qProx 是旋转，叉积与点积不变）。
  const fL = fB.clone().applyQuaternion(qRel)
  const flexionDeg = signedFoldDeg(uB, fL, axis)
  // 铰链一致性：把绑定远端方向绕解剖轴转「当前屈曲增量」得到期望平面，再量实际平面
  // 偏离它多少。
  //
  // ⚠ 不能拿「当前平面法向 vs 近端骨携带的解剖轴」直接量角（第一版的做法）：绑定姿态
  //   自带的小腿额状面弓形（约 2.9°）与矢状面微屈（7.6°）合成后，平面法向本来就偏离
  //   声明轴 20.1°，于是连静止姿态都被判「平面偏离」（2026-12-06 实测）。以期望平面为
  //   参考则：绑定 = 0、纯铰链转动 = 0、绕自身轴的远端扭转 = 0（平面不变，由 distalTwist
  //   单独报）、越平面折叠 = 偏离角。
  const theta = flexionDeg - bindFoldDeg
  const fExpected = fB.clone().applyAxisAngle(axis, theta / DEG)
  const nExpected = new THREE.Vector3().crossVectors(uB, fExpected).normalize()
  const nActual = new THREE.Vector3().crossVectors(uB, fL)
  let outOfPlaneDeg = 0
  let requiredProximalTwistDeg = 0
  if (nActual.lengthSq() > 1e-8) {
    nActual.normalize()
    // 平面法向只定义到符号：取两平面夹角（0..90°），过伸穿过伸直位时不会翻成 180°。
    outOfPlaneDeg = Math.acos(Math.min(1, Math.abs(nExpected.dot(nActual)))) * DEG
    const sinA = new THREE.Vector3().crossVectors(nExpected, nActual).dot(uB)
    requiredProximalTwistDeg = Math.atan2(sinA, nExpected.dot(nActual)) * DEG
  }
  return {
    joint: spec.joint,
    foldDeg: u.angleTo(f) * DEG,
    flexionDeg,
    bindFoldDeg,
    outOfPlaneDeg,
    distalTwistDeg,
    requiredProximalTwistDeg,
    axisDeviationDeg,
  }
}

/** 「无轴向滚转」的关节：相对旋转绕参考轴的扭转必须 ≈ 0。 */
const NO_TWIST: ReadonlyArray<{ joint: string; proximal: string; parent: string; distal: string; tolDeg: number }> = [
  // 腕：人腕没有绕**前臂轴**的滚转（旋前旋后属于尺桡关节）。
  // `parent` 是手的**实际父骨**（下扭转骨）：applyRigPose 把腕的滚转挪到它上面，
  // 关节自己只剩屈伸与偏折 —— 量「手 vs 实际父骨」才是关节本身的旋转。
  { joint: 'wristL', proximal: BONE.foreArmL, parent: BONE.foreArmTwistL, distal: BONE.handL, tolDeg: AUDIT_TOL.wristTwistDeg },
  { joint: 'wristR', proximal: BONE.foreArmR, parent: BONE.foreArmTwistR, distal: BONE.handR, tolDeg: AUDIT_TOL.wristTwistDeg },
]

function auditNoTwist(fx: RigFixture, spec: (typeof NO_TWIST)[number]): NoTwistAudit {
  // 参考轴 = 前臂轴在绑定姿态的方向（近端骨局部系）
  const axis = bindPos(fx, spec.distal).sub(bindPos(fx, spec.proximal)).normalize()
  const qRel = quat(fx, spec.parent).clone().invert().multiply(quat(fx, spec.distal))
  return { joint: spec.joint, twistDeg: decomposeSwingTwist(qRel, axis).twistAngle * DEG, tolDeg: spec.tolDeg }
}

// ── ③ 代偿缺口 ────────────────────────────────────────────────────────────

function localRotDeg(fx: RigFixture, name: string): number {
  return boneOf(fx, name).quaternion.angleTo(IDENTITY) * DEG
}

function worldRotDeg(fx: RigFixture, name: string): number {
  return quat(fx, name).angleTo(IDENTITY) * DEG
}

function auditCompensation(fx: RigFixture): CompensationAudit {
  const chestDown = new THREE.Vector3(0, -1, 0).applyQuaternion(quat(fx, BONE.spine3))
  const elevation = (arm: string, fore: string): number =>
    pos(fx, fore).sub(pos(fx, arm)).normalize().angleTo(chestDown) * DEG
  // 带符号髋屈曲：绕骨盆的左右轴（x）量「大腿相对骨盆向下」的偏角，前屈为正
  const qPelvis = quat(fx, BONE.hips)
  const pelvisDown = new THREE.Vector3(0, -1, 0).applyQuaternion(qPelvis)
  const pelvisFwd = new THREE.Vector3(0, 0, 1).applyQuaternion(qPelvis)
  const hipFlex = (up: string, leg: string): number => {
    const thigh = pos(fx, leg).sub(pos(fx, up)).normalize()
    return Math.atan2(thigh.dot(pelvisFwd), thigh.dot(pelvisDown)) * DEG
  }
  const L = hipFlex(BONE.upLegL, BONE.legL)
  const R = hipFlex(BONE.upLegR, BONE.legR)
  return {
    armElevationDeg: { L: elevation(BONE.armL, BONE.foreArmL), R: elevation(BONE.armR, BONE.foreArmR) },
    clavicleRotDeg: { L: localRotDeg(fx, BONE.clavicleL), R: localRotDeg(fx, BONE.clavicleR) },
    pelvisRotDeg: worldRotDeg(fx, BONE.hips),
    spineLocalRotDeg: {
      spine: localRotDeg(fx, BONE.spine),
      spine1: localRotDeg(fx, BONE.spine1),
      spine2: localRotDeg(fx, BONE.spine2),
      spine3: localRotDeg(fx, BONE.spine3),
    },
    hipFlexDeg: { L, R, asymmetry: Math.abs(L - R) },
  }
}

// ── ④ 物理 ────────────────────────────────────────────────────────────────

/** 体段质量占比（Winter 人体测量学数据；与 solver.debugCenterOfMass 同一张表）。 */
const WINTER: ReadonlyArray<{ a: string; b: string | null; mass: number }> = [
  { a: BONE.hips, b: BONE.spine3, mass: 0.467 },
  { a: BONE.spine3, b: BONE.head, mass: 0.081 },
  { a: BONE.armL, b: BONE.foreArmL, mass: 0.028 },
  { a: BONE.foreArmL, b: BONE.handL, mass: 0.022 },
  { a: BONE.handL, b: null, mass: 0.006 },
  { a: BONE.armR, b: BONE.foreArmR, mass: 0.028 },
  { a: BONE.foreArmR, b: BONE.handR, mass: 0.022 },
  { a: BONE.handR, b: null, mass: 0.006 },
  { a: BONE.upLegL, b: BONE.legL, mass: 0.1 },
  { a: BONE.legL, b: BONE.footL, mass: 0.0465 },
  { a: BONE.footL, b: null, mass: 0.0145 },
  { a: BONE.upLegR, b: BONE.legR, mass: 0.1 },
  { a: BONE.legR, b: BONE.footR, mass: 0.0465 },
  { a: BONE.footR, b: null, mass: 0.0145 },
]

/** 贴地容差（米）：最低点以上 2cm 内的顶点算支撑面。 */
const SUPPORT_BAND = 0.02

function auditBalance(fx: RigFixture, posed: Float32Array, extra: THREE.Vector3[]): BalanceAudit {
  const com = new THREE.Vector3()
  let total = 0
  for (const seg of WINTER) {
    const a = pos(fx, seg.a)
    const p = seg.b === null ? a : a.add(pos(fx, seg.b)).multiplyScalar(0.5)
    com.addScaledVector(p, seg.mass)
    total += seg.mass
  }
  com.divideScalar(total)
  let minY = Infinity
  // 只认渲染顶点：helper / joint 立方体没有面，却带着官方权重（joint-ground 挂在 Hips
  // 上、绑定态在髋下 0.95m），混进支撑面会把「最低点」整个拉低 ✗。
  const n = fx.bodyVertexCount
  for (let i = 0; i < n; i++) minY = Math.min(minY, posed[i * 3 + 1])
  const pts: THREE.Vector3[] = [...extra]
  for (let i = 0; i < n; i++) {
    if (posed[i * 3 + 1] <= minY + SUPPORT_BAND) pts.push(new THREE.Vector3(posed[i * 3], minY, posed[i * 3 + 2]))
  }
  const hull = convexHullXZ(pts)
  return { com, support: hull, margin: pointInHullXZ(com, hull) }
}

const TORSO_BONES = [...TORSO_BONE_SET]

/** 一侧下肢的全部带权重骨（大腿 + 小腿 + 足；含扭转骨与趾骨）。 */
function legBones(side: Side): string[] {
  return [...thighBones(side), ...shinBones(side), ...footBones(side)]
}

/** 下肢 vs 躯干与对侧大腿的穿深（与 pose-fuzz 的 runFuzzCase 同口径）。 */
function legPenetration(fx: RigFixture, joints: JointRotations): { maxPen: number; label: string } {
  const setL = new Set(legBones('Left'))
  const setR = new Set(legBones('Right'))
  const left = groupPenetration(
    fx, joints,
    (bone) => setL.has(bone),
    [
      { name: '躯干', a: BONE.hips, b: BONE.spine3, bones: TORSO_BONES },
      { name: '右大腿', a: BONE.upLegR, b: BONE.legR, bones: thighBones('Right') },
    ],
  )
  const right = groupPenetration(
    fx, joints,
    (bone) => setR.has(bone),
    [
      { name: '躯干', a: BONE.hips, b: BONE.spine3, bones: TORSO_BONES },
      { name: '左大腿', a: BONE.upLegL, b: BONE.legL, bones: thighBones('Left') },
    ],
  )
  return left.maxPen >= right.maxPen ? left : right
}

// ── 汇总 ──────────────────────────────────────────────────────────────────

/** 审计一个姿势（关节表 + 骨架当前根位）。 */
export function auditPose(fx: RigFixture, joints: JointRotations, opts: AuditOptions = {}): BiomechReport {
  const apply = opts.applyPose !== false
  const posed = apply ? skinPositions(fx, joints) : skinCurrent(fx)
  const jointAudits = JOINT_NAMES.map((j) => auditJoint(fx, j, opts.rom))
  const hinges = HINGES.map((spec) => auditHinge(fx, spec))
  const noTwist = NO_TWIST.map((spec) => auditNoTwist(fx, spec))
  const compensation = auditCompensation(fx)
  const balance = auditBalance(fx, posed, opts.extraSupport ?? [])
  let penetration: BiomechReport['penetration'] = null
  if (apply) {
    const leg = legPenetration(fx, joints)
    penetration = { arm: poseContactJoints(fx, joints), legPen: leg.maxPen, legLabel: leg.label }
  }

  const violations: Violation[] = []
  for (const j of jointAudits) {
    if (j.swingExcessDeg > AUDIT_TOL.excessDeg) {
      violations.push({
        code: 'swing-over', severity: 'violation', joint: j.joint,
        value: j.swingExcessDeg, limit: 0, unit: 'deg',
        message: `${j.joint} 摆角 ${j.swingDeg.toFixed(1)}° 超解剖限位 ${j.swingExcessDeg.toFixed(1)}°`,
      })
    }
    if (j.twistExcessDeg > AUDIT_TOL.excessDeg) {
      violations.push({
        code: 'twist-over', severity: 'violation', joint: j.joint,
        value: j.twistExcessDeg, limit: 0, unit: 'deg',
        message: `${j.joint} 扭转 ${j.twistDeg.toFixed(1)}° 超解剖限位 ${j.twistExcessDeg.toFixed(1)}°`,
      })
    }
  }
  for (const n of noTwist) {
    if (Math.abs(n.twistDeg) > n.tolDeg) {
      violations.push({
        code: 'wrist-twist', severity: 'violation', joint: n.joint,
        value: Math.abs(n.twistDeg), limit: n.tolDeg, unit: 'deg',
        message: `${n.joint} 绕前臂轴滚转 ${n.twistDeg.toFixed(1)}°（人腕没有这个自由度）`,
      })
    }
  }
  for (const h of hinges) {
    const spec = hingeSpec(h.joint)
    if (h.flexionDeg < -spec.antiMaxDeg) {
      violations.push({
        code: 'hyperextension', severity: 'violation', joint: h.joint,
        value: h.flexionDeg, limit: -spec.antiMaxDeg, unit: 'deg',
        message: `${h.joint} 过伸 ${(-h.flexionDeg).toFixed(1)}°（解剖上限 ${spec.antiMaxDeg}°）`,
      })
    }
    if (h.outOfPlaneDeg > AUDIT_TOL.hingeOutOfPlaneDeg) {
      violations.push({
        code: 'hinge-out-of-plane', severity: 'violation', joint: h.joint,
        value: h.outOfPlaneDeg, limit: AUDIT_TOL.hingeOutOfPlaneDeg, unit: 'deg',
        message: `${h.joint} 折叠平面偏离解剖轴 ${h.outOfPlaneDeg.toFixed(1)}°（铰链应 ≈ 0）`,
      })
    }
    if (Math.abs(h.distalTwistDeg) > spec.distalTwistTolDeg) {
      violations.push({
        code: 'distal-twist', severity: 'violation', joint: h.joint,
        value: Math.abs(h.distalTwistDeg), limit: spec.distalTwistTolDeg, unit: 'deg',
        message: `${h.joint} 远端骨绕自身轴扭转 ${h.distalTwistDeg.toFixed(1)}°（容差 ${spec.distalTwistTolDeg}°）`,
      })
    }
    if (Math.abs(h.requiredProximalTwistDeg) > spec.proximalTwistMaxDeg) {
      violations.push({
        code: 'proximal-twist-over', severity: 'violation', joint: h.joint,
        value: Math.abs(h.requiredProximalTwistDeg), limit: spec.proximalTwistMaxDeg, unit: 'deg',
        message: `${h.joint} 需要近端骨轴向旋转 ${h.requiredProximalTwistDeg.toFixed(1)}°（解剖上限 ±${spec.proximalTwistMaxDeg}°）`,
      })
    }
  }
  // 质心只有在**声明了静态平衡**的姿势里才该落在支撑多边形内：fuzz 的随机意图不带
  // 平衡声明（`targets.balance` 缺省 = 'off'，求解器不做平衡投影），拿它当违规等于
  // 要求求解器做它没被要求做的事。声明了才查（opts.requireBalance）。
  if (opts.requireBalance === true && balance.margin < AUDIT_TOL.balanceMarginCm / 100) {
    violations.push({
      code: 'balance', severity: 'violation',
      value: balance.margin * 100, limit: AUDIT_TOL.balanceMarginCm, unit: 'cm',
      message: `质心落在支撑多边形外 ${(-balance.margin * 100).toFixed(1)}cm`,
    })
  }
  if (penetration !== null) {
    if (penetration.arm.maxPen > AUDIT_TOL.armPenMm / 1000) {
      violations.push({
        code: 'penetration-arm', severity: 'violation',
        value: penetration.arm.maxPen * 1000, limit: AUDIT_TOL.armPenMm, unit: 'mm',
        message: `手臂穿深 ${(penetration.arm.maxPen * 1000).toFixed(1)}mm（${penetration.arm.label}）`,
      })
    }
    if (penetration.legPen > AUDIT_TOL.legPenMm / 1000) {
      violations.push({
        code: 'penetration-leg', severity: 'violation',
        value: penetration.legPen * 1000, limit: AUDIT_TOL.legPenMm, unit: 'mm',
        message: `下肢穿深 ${(penetration.legPen * 1000).toFixed(1)}mm（${penetration.legLabel}）`,
      })
    }
  }
  // 结构缺口（gap）：骨架缺自由度，Phase 2 补齐后应升级为 violation。
  for (const side of ['L', 'R'] as const) {
    const elev = compensation.armElevationDeg[side]
    const clav = compensation.clavicleRotDeg[side]
    if (elev > AUDIT_TOL.scapularElevationDeg && clav < AUDIT_TOL.segmentStaticDeg) {
      violations.push({
        code: 'scapular-static', severity: 'gap', joint: `shoulder${side}`,
        value: elev, limit: AUDIT_TOL.scapularElevationDeg, unit: 'deg',
        message: `上臂抬升 ${elev.toFixed(1)}° 而锁骨未动（缺肩肱节律）`,
      })
    }
  }
  if (
    compensation.hipFlexDeg.asymmetry > AUDIT_TOL.pelvisAsymmetryDeg
    && compensation.pelvisRotDeg < AUDIT_TOL.segmentStaticDeg
  ) {
    violations.push({
      code: 'pelvis-static', severity: 'gap',
      value: compensation.hipFlexDeg.asymmetry, limit: AUDIT_TOL.pelvisAsymmetryDeg, unit: 'deg',
      message: `两髋屈曲差 ${compensation.hipFlexDeg.asymmetry.toFixed(1)}° 而骨盆未转（步态缺骨盆旋转）`,
    })
  }
  if (
    compensation.spineLocalRotDeg.spine1 > AUDIT_TOL.segmentStaticDeg
    && compensation.spineLocalRotDeg.spine2 < AUDIT_TOL.segmentStaticDeg
  ) {
    violations.push({
      code: 'spine-static', severity: 'gap',
      value: compensation.spineLocalRotDeg.spine1, limit: AUDIT_TOL.segmentStaticDeg, unit: 'deg',
      message: `脊柱弯曲集中在 spine1（${compensation.spineLocalRotDeg.spine1.toFixed(1)}°）而 spine2 未动（脊柱自由度缺位）`,
    })
  }
  return { joints: jointAudits, hinges, noTwist, compensation, balance, penetration, violations }
}

/** 违规统计（按码计数；gap 单列）。 */
export function countByCode(reports: BiomechReport[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const r of reports) {
    for (const v of r.violations) {
      const key = `${v.severity}:${v.code}`
      out[key] = (out[key] ?? 0) + 1
    }
  }
  return out
}

const f1 = (v: number): string => v.toFixed(1)

/** 可归档的报告文本（基线 / 回归对比用；同输入逐字一致）。 */
export function formatReport(label: string, r: BiomechReport): string {
  const lines: string[] = [`[biomech] ${label}`]
  const worstSwing = [...r.joints].sort((a, b) => b.swingUtil - a.swingUtil)[0]
  const worstTwist = [...r.joints].sort((a, b) => b.twistUtil - a.twistUtil)[0]
  lines.push(
    `  关节限位: swing 利用率 ${worstSwing.swingUtil.toFixed(3)}（${worstSwing.joint} ${f1(worstSwing.swingDeg)}°）`
    + ` / twist ${worstTwist.twistUtil.toFixed(3)}（${worstTwist.joint} ${f1(worstTwist.twistDeg)}°）`
    + ` / 超限关节: ${r.joints.filter((j) => j.swingExcessDeg > AUDIT_TOL.excessDeg || j.twistExcessDeg > AUDIT_TOL.excessDeg).map((j) => j.joint).join(',') || '无'}`
    + ` / 未被夹取: ${r.joints.filter((j) => !j.clampedBySolver).map((j) => j.joint).join(',') || '无'}`,
  )
  for (const h of r.hinges) {
    lines.push(
      `  ${h.joint}: 折叠 ${f1(h.foldDeg)}° 屈曲 ${f1(h.flexionDeg)}°（绑定 ${f1(h.bindFoldDeg)}°）`
      + ` 平面偏离 ${f1(h.outOfPlaneDeg)}° 远端扭转 ${f1(h.distalTwistDeg)}° 需近端扭转 ${f1(h.requiredProximalTwistDeg)}°`
      + (h.axisDeviationDeg === null ? '' : ` 声明轴偏离绑定平面 ${f1(h.axisDeviationDeg)}°`),
    )
  }
  lines.push(`  无滚转: ${r.noTwist.map((n) => `${n.joint} ${f1(n.twistDeg)}°`).join(' / ')}`)
  const c = r.compensation
  lines.push(
    `  代偿: 上臂抬升 L ${f1(c.armElevationDeg.L)}° R ${f1(c.armElevationDeg.R)}° / 锁骨局部 ${f1(c.clavicleRotDeg.L)}° ${f1(c.clavicleRotDeg.R)}°`
    + ` / 骨盆 ${f1(c.pelvisRotDeg)}° / 脊柱局部 ${f1(c.spineLocalRotDeg.spine)}° ${f1(c.spineLocalRotDeg.spine1)}° ${f1(c.spineLocalRotDeg.spine2)}° ${f1(c.spineLocalRotDeg.spine3)}°`
    + ` / 髋屈曲 L ${f1(c.hipFlexDeg.L)}° R ${f1(c.hipFlexDeg.R)}°（差 ${f1(c.hipFlexDeg.asymmetry)}°）`,
  )
  lines.push(
    `  物理: 质心裕度 ${(r.balance.margin * 100).toFixed(1)}cm（支撑点 ${r.balance.support.length}）`
    + (r.penetration === null
      ? ' / 穿深未审（applyPose=false）'
      : ` / 手臂穿深 ${(r.penetration.arm.maxPen * 1000).toFixed(1)}mm / 下肢穿深 ${(r.penetration.legPen * 1000).toFixed(1)}mm`),
  )
  if (r.violations.length === 0) {
    lines.push('  违规: 无')
  } else {
    lines.push(`  违规 ${r.violations.length} 项:`)
    for (const v of r.violations) lines.push(`    [${v.severity}] ${v.code} ${v.message}`)
  }
  return lines.join('\n')
}

/** 某铰链关节的解剖屈曲轴（绑定姿态，近端骨局部系）。正向对照里直接写骨四元数用。 */
export function hingeAxisOf(fx: RigFixture, joint: HingeAudit['joint']): THREE.Vector3 {
  return bindHingeAxis(fx, hingeSpec(joint)).axis
}

/** 绑定姿态下近端骨的轴向（肩→肘 / 髋→膝；近端骨局部系）。 */
export function proximalAxisOf(fx: RigFixture, joint: HingeAudit['joint']): THREE.Vector3 {
  const spec = hingeSpec(joint)
  return bindPos(fx, spec.center).sub(bindPos(fx, spec.proximal)).normalize()
}

/** 绑定姿态下远端骨的轴向（肘→腕 / 膝→踝；近端骨局部系）。 */
export function distalAxisOf(fx: RigFixture, joint: HingeAudit['joint']): THREE.Vector3 {
  const spec = hingeSpec(joint)
  return bindPos(fx, spec.distal).sub(bindPos(fx, spec.center)).normalize()
}

/** 骨链里某个骨的局部轴（指向子骨；用于正向对照里直接写骨四元数）。 */
export function childAxisOf(fx: RigFixture, bone: string, child: string): THREE.Vector3 {
  return boneOf(fx, child).position.clone().normalize()
}

/** 主导骨名（与 pose-contact 同口径；正向对照里挑顶点用）。 */
export { dominantBone }
