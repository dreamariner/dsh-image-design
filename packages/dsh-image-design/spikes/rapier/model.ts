// issue 011 M0：rapier 对照 spike（只用于选型，不进产物）。
//
// 量什么：rapier 在基准用例上的 穿深 / 落定 / 平衡 / 确定性 / 包体积 / 接入成本。
// 模型按 011 的方案搭：每体段一个刚体（质量与惯量取 mass.ts）、关节 = 球窝 + 铰链、
// 接触 = 胶囊 / 凸包、意图 = 关节空间 PD 跟踪当前求解器解出的参考姿势、
// 解剖限位 = 铰链原生 limits + 球窝自写惩罚力矩、平衡 = 踝策略比例反馈。
//
// 跑法（仓根）：npx vitest run --config packages/dsh-image-design/spikes/rapier/vitest.config.ts
// 环境变量：SPIKE_NO_PD / SPIKE_NO_BALANCE（布娃娃本底用例用）、
//           SPIKE_KP_SCALE / SPIKE_TAU_SCALE（整体缩放关节刚度与力矩上限）。
//
// 读数只进 console，不设硬断言：spike 的产出是「六项打分」的依据，不是门禁。
// 结论与实测表在 docs/issues/011-feat-全身物理引擎.md 的 M0 段。
// 本文件是模型与量测；用例在 spike.spec.ts。

import RAPIER from '@dimforge/rapier3d-compat'
import * as THREE from 'three'
import { ANATOMY_LIMITS, clampJointAnatomy, type JointAnatomy } from '../../src/client/mannequin/anatomy.ts'
import { signedAngleAbout } from '../../src/client/mannequin/anatomy/frames.ts'
import { BONE } from '../../src/client/mannequin/body.ts'
import { convexHullXZ, pointInHullXZ, type ExternalBox } from '../../src/client/mannequin/external.ts'
import { computeBodyMass, MASS_SEGMENTS, type BodyMass } from '../../src/client/mannequin/mass.ts'
import type { JointRotations } from '../../src/client/mannequin/poses.ts'
import { applyRigPose, type RigBinding } from '../../src/client/mannequin/rig.ts'
import { PoseSolver, type PoseTargets } from '../../src/client/mannequin/solver.ts'
import { chairBoxes, chairSeatHalf, poseTargets } from '../../src/client/mannequin/targets.ts'
import { auditPose } from '../../tests/helpers/biomech.ts'
import { skinPositions } from '../../tests/helpers/pose-contact.ts'
import { fixtureMetrics, loadRigFixture, resetFixturePose } from '../../tests/helpers/rig-fixture.ts'
import { createSolverHostFixture, hostDominant } from '../../tests/helpers/solver-host.ts'

export const DT = 1 / 960
const MU = 0.9
/**
 * 意图 PD（关节空间）。rapier 0.21 的球窝关节在 JS 绑定里**既没有限位也没有马达**
 * （`createImpulseJoint` 返回的是基类对象，`configureMotorPosition` / `setLimits` 都是
 * undefined），所以意图与限位都得自己写力矩。阻尼按隐式积分（除以 1 + kd·dt/I），
 * 刚度受「ω_n·dt < 2」约束：脚这类小惯量体段要 1/960s 的步长才撑得住站姿需要的踝刚度。
 */
const WN = 40
const KP_MIN: Record<string, number> = {
  hip: 400, knee: 300, ankle: 500, spine: 400, chest: 400, neck: 100, shoulder: 150, elbow: 80, wrist: 20,
}
const TAU_MAX: Record<string, number> = {
  hip: 250, knee: 250, ankle: 150, spine: 150, chest: 150, neck: 100, shoulder: 80, elbow: 60, wrist: 30,
}
/** 球窝限位的惩罚力矩倍数（相对意图刚度）。 */
const KLIM = 1.5
const DEG = Math.PI / 180
const KP_SCALE = Number(process.env.SPIKE_KP_SCALE ?? 1)
const TAU_SCALE = Number(process.env.SPIKE_TAU_SCALE ?? 1)
export const SECONDS = 4

export const fx = loadRigFixture()
export const metrics = fixtureMetrics(fx)
const { host } = createSolverHostFixture(fx)
const binding = { bones: fx.bones, zSign: fx.zSign, byName: fx.byName } as unknown as RigBinding
const Y = new THREE.Vector3(0, 1, 0)
const ID = new THREE.Quaternion()

const bind = (name: string): THREE.Vector3 => {
  const v = fx.bindWorld.get(name)
  if (v === undefined) throw new Error(`夹具缺骨 ${name}`)
  return v.clone()
}
const toQ = (r: { x: number; y: number; z: number; w: number }): THREE.Quaternion => new THREE.Quaternion(r.x, r.y, r.z, r.w)
const toV = (v: { x: number; y: number; z: number }): THREE.Vector3 => new THREE.Vector3(v.x, v.y, v.z)

/** 四元数 → 旋转向量（轴 × 角）。 */
function rotvec(q: THREE.Quaternion): THREE.Vector3 {
  const qq = q.clone()
  if (qq.w < 0) qq.set(-qq.x, -qq.y, -qq.z, -qq.w)
  const s = Math.sqrt(Math.max(0, 1 - qq.w * qq.w))
  if (s < 1e-9) return new THREE.Vector3(2 * qq.x, 2 * qq.y, 2 * qq.z)
  return new THREE.Vector3(qq.x, qq.y, qq.z).multiplyScalar((2 * Math.atan2(s, qq.w)) / s)
}

// ── 模型：体段树 ──────────────────────────────────────────────────────────

interface Node { name: string; parent: string | null; bone: string; child: string; joint: string | null }

export const NODES: Node[] = [
  { name: 'pelvis', parent: null, bone: BONE.hips, child: BONE.spine, joint: null },
  { name: 'abdomen', parent: 'pelvis', bone: BONE.spine, child: BONE.spine2, joint: 'spine' },
  { name: 'chest', parent: 'abdomen', bone: BONE.spine2, child: BONE.neck, joint: 'chest' },
  { name: 'head', parent: 'chest', bone: BONE.neck, child: BONE.head, joint: 'neck' },
  ...(['L', 'R'] as const).flatMap((s): Node[] => [
    { name: `upperArm${s}`, parent: 'chest', bone: BONE[`arm${s}`], child: BONE[`foreArm${s}`], joint: `shoulder${s}` },
    { name: `foreArm${s}`, parent: `upperArm${s}`, bone: BONE[`foreArm${s}`], child: BONE[`hand${s}`], joint: `elbow${s}` },
    { name: `hand${s}`, parent: `foreArm${s}`, bone: BONE[`hand${s}`], child: BONE[`handEnd${s}`], joint: `wrist${s}` },
    { name: `thigh${s}`, parent: 'pelvis', bone: BONE[`upLeg${s}`], child: BONE[`leg${s}`], joint: `hip${s}` },
    { name: `shin${s}`, parent: `thigh${s}`, bone: BONE[`leg${s}`], child: BONE[`foot${s}`], joint: `knee${s}` },
    { name: `foot${s}`, parent: `shin${s}`, bone: BONE[`foot${s}`], child: BONE[`toe${s}`], joint: `ankle${s}` },
  ]),
]
/** 用凸包（贴合网格）的体段：躯干、头、手、脚；四肢用胶囊。 */
const HULL = new Set(['pelvis', 'abdomen', 'chest', 'head', 'handL', 'handR', 'footL', 'footR'])

const dominant: string[] = []
for (let i = 0; i < fx.bodyVertexCount; i++) dominant.push(hostDominant(fx, i))
const bindPositions = new Float32Array(fx.position.count * 3)
for (let i = 0; i < fx.position.count; i++) {
  bindPositions[i * 3] = fx.position.getX(i)
  bindPositions[i * 3 + 1] = fx.position.getY(i)
  bindPositions[i * 3 + 2] = fx.position.getZ(i)
}

export function bodyMass(muscle: number, weight: number): BodyMass {
  return computeBodyMass({
    positions: bindPositions,
    index: fx.index,
    bodyVertexCount: fx.bodyVertexCount,
    dominantBone: (i) => dominant[i] ?? '',
    bonePos: bind,
    muscle,
    weight,
    heightM: 1.7,
  })
}

// ── 参考姿势：当前求解器解出的姿势（spike 里的「意图」）──────────────────────

interface RefPose {
  table: JointRotations
  settled: boolean
  q: Map<string, THREE.Quaternion>
  p: Map<string, THREE.Vector3>
}

export function solveReference(targets: PoseTargets): RefPose {
  resetFixturePose(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(targets)
  const { joints, settled } = solver.settle()
  const r = solver.effectiveRoot()
  const hips = fx.byName.get(BONE.hips)!
  hips.position.set(r.x, r.y, r.z)
  applyRigPose(binding, joints)
  fx.root.updateMatrixWorld(true)
  const q = new Map<string, THREE.Quaternion>()
  const p = new Map<string, THREE.Vector3>()
  for (const n of NODES) {
    const b = fx.byName.get(n.bone)!
    q.set(n.name, b.getWorldQuaternion(new THREE.Quaternion()))
    p.set(n.name, b.getWorldPosition(new THREE.Vector3()))
  }
  return { table: joints, settled, q, p }
}

/** 座面落差（与 tests/chair-sit.spec.ts 同口径）：坐姿臀最低点相对髋骨。 */
export function seatDrop(): number {
  resetFixturePose(fx)
  const solver = new PoseSolver(host, { groundY: metrics.groundY })
  solver.setTargets(poseTargets('sit', metrics)!)
  const { joints } = solver.settle()
  const posed = skinPositions(fx, joints)
  const sitHipsY = metrics.groundY + metrics.shinLen + metrics.ankleHeight
  const half = chairSeatHalf(metrics)
  let min = Infinity
  for (let i = 0; i < fx.bodyVertexCount; i++) {
    const x = posed[i * 3]!, z = posed[i * 3 + 2]!
    if (Math.abs(x) > half.x || z < -half.z * 0.9 || z > half.z * 1.1 - 0.02) continue
    min = Math.min(min, posed[i * 3 + 1]!)
  }
  return min - sitHipsY
}

// ── rapier 世界 ───────────────────────────────────────────────────────────

interface Body {
  node: Node
  body: RAPIER.RigidBody
  mass: number
  /** 体段惯量（取轴向 / 横向里大的那个），意图刚度用。 */
  inertia: number
  /** 主惯量（体段局部系）与主轴系（局部系 → 主轴系），张量阻尼用。 */
  principal: { x: number; y: number; z: number }
  frame: THREE.Quaternion
  hull: Float32Array | null
  capA: THREE.Vector3
  capB: THREE.Vector3
  capR: number
}

interface Joint {
  node: Node
  parent: Body
  child: Body
  qRef: THREE.Quaternion
  childAxis: THREE.Vector3
  anatomy: JointAnatomy | null
  kpMin: number
  tauMax: number
}

interface Sim { world: RAPIER.World; bodies: Body[]; joints: Joint[]; chair: ExternalBox[]; rootQ: THREE.Quaternion }

export function buildWorld(ref: RefPose, mass: BodyMass, chair: ExternalBox[]): Sim {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 })
  world.timestep = DT
  // 地面与道具：membership 全置位（任何体段的 filter 都含非零位 ⇒ 一定碰得上）
  const WORLD_GROUP = 0xffff_ffff >>> 0
  world.createCollider(
    RAPIER.ColliderDesc.cuboid(5, 0.5, 5).setTranslation(0, metrics.groundY - 0.5, 0).setFriction(MU).setCollisionGroups(WORLD_GROUP),
  )
  for (const c of chair) {
    world.createCollider(
      RAPIER.ColliderDesc.cuboid(c.halfExtents.x, c.halfExtents.y, c.halfExtents.z)
        .setTranslation(c.center.x, c.center.y, c.center.z).setFriction(MU).setCollisionGroups(WORLD_GROUP),
    )
  }

  const index = new Map(NODES.map((n, i) => [n.name, i]))
  const bodies: Body[] = NODES.map((node, i) => {
    const seg = mass.segments.find((s) => s.name === node.name)
    const spec = MASS_SEGMENTS.find((s) => s.name === node.name)
    if (seg === undefined || spec === undefined) throw new Error(`质量模型缺体段 ${node.name}`)
    const origin = bind(node.bone)
    const p = ref.p.get(node.name)!
    const q = ref.q.get(node.name)!
    const frame = new THREE.Quaternion().setFromUnitVectors(Y, seg.axis)
    const body = world.createRigidBody(
      RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(p.x, p.y, p.z)
        .setRotation(q)
        .setAdditionalMassProperties(
          seg.mass,
          seg.com.clone().sub(origin),
          { x: seg.inertiaTransverse, y: seg.inertiaAxial, z: seg.inertiaTransverse },
          frame,
        )
        .setCanSleep(false)
        .setGravityScale(1),
    )
    let hull: Float32Array | null = null
    let capA = new THREE.Vector3()
    let capB = new THREE.Vector3()
    let capR = 0
    let cd: RAPIER.ColliderDesc
    if (HULL.has(node.name)) {
      const pts: number[] = []
      for (let v = 0; v < fx.bodyVertexCount; v += 2) {
        if (!spec.bones.includes(dominant[v] ?? '')) continue
        pts.push(bindPositions[v * 3]! - origin.x, bindPositions[v * 3 + 1]! - origin.y, bindPositions[v * 3 + 2]! - origin.z)
      }
      hull = new Float32Array(pts)
      const d = RAPIER.ColliderDesc.convexHull(hull)
      if (d === null) throw new Error(`凸包生成失败：${node.name}`)
      cd = d
    } else {
      const a = bind(spec.aBone)
      const b = bind(spec.bBone)
      const axis = b.clone().sub(a)
      const len = axis.length()
      axis.divideScalar(len)
      capR = Math.sqrt(seg.volume / (Math.PI * len))
      capA = a.clone().addScaledVector(axis, capR).sub(origin)
      capB = b.clone().addScaledVector(axis, -capR).sub(origin)
      const center = a.clone().add(b).multiplyScalar(0.5).sub(origin)
      cd = RAPIER.ColliderDesc.capsule(Math.max(0.005, len / 2 - capR), capR)
        .setTranslation(center.x, center.y, center.z)
        .setRotation(new THREE.Quaternion().setFromUnitVectors(Y, axis))
    }
    // 相邻体段（父子）不互碰：关节处胶囊 / 凸包必然重叠
    const excluded = new Set<number>([i])
    if (node.parent !== null) excluded.add(index.get(node.parent)!)
    for (const c of NODES) if (c.parent === node.name) excluded.add(index.get(c.name)!)
    let filter = 0
    for (let k = 0; k < 16; k++) if (!excluded.has(k)) filter |= 1 << k
    cd.setDensity(0).setFriction(MU).setCollisionGroups((((1 << i) << 16) | filter) >>> 0)
    world.createCollider(cd, body)
    return {
      node, body, mass: seg.mass, hull, capA, capB, capR,
      inertia: Math.max(seg.inertiaAxial, seg.inertiaTransverse),
      principal: { x: seg.inertiaTransverse, y: seg.inertiaAxial, z: seg.inertiaTransverse },
      frame,
    }
  })

  const joints: Joint[] = []
  for (const node of NODES) {
    if (node.parent === null || node.joint === null) continue
    const P = bodies[index.get(node.parent)!]!
    const C = bodies[index.get(node.name)!]!
    const anchor1 = ref.p.get(node.name)!.clone().sub(ref.p.get(node.parent)!).applyQuaternion(ref.q.get(node.parent)!.clone().invert())
    const anatomy = ANATOMY_LIMITS[node.joint] ?? null
    const childAxis = bind(node.child).sub(bind(node.bone)).normalize()
    const qRef = ref.q.get(node.parent)!.clone().invert().multiply(ref.q.get(node.name)!)
    const hinge = anatomy?.hinge
    if (anatomy !== null && hinge !== undefined) {
      // 铰链轴 = 子骨方向 × 屈曲方向（绕它正转 = 屈曲）；量程相对绑定姿态
      const axis = new THREE.Vector3().crossVectors(childAxis, hinge.dir.clone().normalize()).normalize()
      // 解剖表的铰链量程是「子骨偏离 bind 方向的角度」，而 rapier 的铰链角以 bind 为零：
      // 绑定姿态自带折叠角 θs（肘 46.9° / 膝 7.6° 的放松弯），伸直 = 绕轴转 −θs。
      // 不扣这一项，参考姿势里伸直的手臂会被当成「过伸 47°」硬拉回限位（第一版就栽在这）。
      const parentDir = bind(node.bone).sub(bind(P.node.bone)).normalize()
      const thetaS = signedAngleAbout(parentDir, childAxis, axis)
      const j = world.createImpulseJoint(
        RAPIER.JointData.revolute(anchor1, { x: 0, y: 0, z: 0 }, axis), P.body, C.body, true,
      ) as RAPIER.RevoluteImpulseJoint
      j.setLimits(-thetaS - hinge.antiMaxDeg * DEG, hinge.maxDeg * DEG - thetaS)
    } else {
      world.createImpulseJoint(RAPIER.JointData.spherical(anchor1, { x: 0, y: 0, z: 0 }), P.body, C.body, true)
    }
    joints.push({
      node, parent: P, child: C, qRef, childAxis,
      anatomy: hinge !== undefined ? null : anatomy,
      kpMin: (KP_MIN[node.joint.replace(/[LR]$/, '')] ?? 100) * KP_SCALE,
      tauMax: (TAU_MAX[node.joint.replace(/[LR]$/, '')] ?? 100) * TAU_SCALE,
    })
  }
  return { world, bodies, joints, chair, rootQ: ref.q.get('pelvis')!.clone() }
}

/**
 * 世界系惯量张量作用在向量上：I·v = q ∘ (D ⊙ (q⁻¹ ∘ v))，q = 刚体朝向 × 主轴系。
 * 扭转方向的轴向惯量比横向小一个量级，标量增益撑不住，所以增益必须按张量算。
 */
function inertiaTimes(b: Body, v: THREE.Vector3): THREE.Vector3 {
  const q = toQ(b.body.rotation()).multiply(b.frame)
  const local = v.clone().applyQuaternion(q.clone().invert())
  local.set(local.x * b.principal.x, local.y * b.principal.y, local.z * b.principal.z)
  return local.applyQuaternion(q)
}

/** 阻尼按加速度空间给：单关节每步把相对角速度压掉 C·dt，链上叠加后最刚模态约 1.7 倍。 */
const C_DAMP = 0.3 / DT
/** 刚度上限（加速度空间）：ω·dt = 0.4，配合 C·dt = 0.3 满足显式积分的 ω²dt² ≤ C·dt。 */
const W_MAX = 0.4 / DT
const AXES = [new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1)]
/**
 * 最小平衡反馈（踝策略）：按骨盆相对参考的俯仰 / 侧倾给踝力矩（每只脚 K_BALANCE / 2），
 * 反作用力落在脚上、靠地面反力吃掉。它只是把腿肌的净效果抽象成一个比例反馈，
 * 没有质心速度项也没有压力中心约束，所以只够看引擎的接触行为，不构成可用的平衡控制
 * （平衡是 011 M3 的事）。
 */
const K_BALANCE = 600
/** 相对角速度超过它就按比例削弱关节力矩：防止大误差下轻体段在力矩封顶处来回抖。 */
const W_REL_CAP = 30

/**
 * 一步控制：意图 PD + 球窝限位惩罚力矩 + 踝策略（世界系力矩，作用在子体段上，父体段取反）。
 *
 * 增益逐主轴算，且用「关节对的约化惯量」I_red = I_c·I_p/(I_c+I_p)：
 * 相对运动的等效惯量是两个体的折合值，只按子体段惯量给增益会在轻父体段上失稳
 * （骨盆 2.3kg 对大腿 7.4kg，阻尼反作用力矩直接按大腿惯量给，骨盆每步放大 2.5 倍）。
 * 扭转方向的轴向惯量比横向小一个量级，所以刚度与阻尼都按主轴分量算，不取标量。
 */
export function control(sim: Sim): void {
  for (const b of sim.bodies) {
    b.body.resetForces(false)
    b.body.resetTorques(false)
  }
  const pd = process.env.SPIKE_NO_PD !== '1'
  const balance = process.env.SPIKE_NO_BALANCE !== '1'
  const tilt = rotvec(sim.rootQ.clone().multiply(toQ(sim.bodies[0]!.body.rotation()).invert()))
  tilt.y = 0
  for (const j of sim.joints) {
    const qp = toQ(j.parent.body.rotation())
    const qc = toQ(j.child.body.rotation())
    const qRel = qp.clone().invert().multiply(qc)
    const e = rotvec(j.qRef.clone().multiply(qRel.clone().invert())).applyQuaternion(qp)
    const wRel = toV(j.child.body.angvel()).sub(toV(j.parent.body.angvel()))
    const qcPrincipal = qc.clone().multiply(j.child.frame)
    let eLim: THREE.Vector3 | null = null
    if (j.anatomy !== null) {
      const qClamped = clampJointAnatomy(qRel.clone(), j.childAxis, j.anatomy)
      eLim = rotvec(qClamped.multiply(qRel.clone().invert())).applyQuaternion(qp)
      if (eLim.length() <= 1e-4) eLim = null
    }
    const tau = new THREE.Vector3()
    if (pd) {
      const ic = [j.child.principal.x, j.child.principal.y, j.child.principal.z]
      for (let i = 0; i < 3; i++) {
        const a = AXES[i]!.clone().applyQuaternion(qcPrincipal)
        const ip = Math.max(a.dot(inertiaTimes(j.parent, a)), 1e-9)
        const ired = (ic[i]! * ip) / (ic[i]! + ip)
        const k = Math.min(Math.max(WN * WN, j.kpMin / ired), W_MAX * W_MAX)
        let acc = k * e.dot(a) - C_DAMP * wRel.dot(a)
        if (eLim !== null) acc += KLIM * k * eLim.dot(a)
        tau.addScaledVector(a, ired * acc)
      }
      if (balance && j.node.joint?.startsWith('ankle') === true) tau.addScaledVector(tilt, -K_BALANCE / 2)
    }
    if (tau.length() > j.tauMax) tau.setLength(j.tauMax)
    const wAbs = wRel.length()
    if (wAbs > W_REL_CAP) tau.multiplyScalar(W_REL_CAP / wAbs)
    j.child.body.addTorque(tau, true)
    j.parent.body.addTorque(tau.clone().negate(), true)
  }
}

export function maxMotion(sim: Sim): { v: number; w: number } {
  let v = 0
  let w = 0
  for (const b of sim.bodies) {
    v = Math.max(v, toV(b.body.linvel()).length())
    w = Math.max(w, toV(b.body.angvel()).length())
  }
  return { v, w }
}

export function run(sim: Sim, seconds: number): { ms: number; steps: number; settledAt: number | null } {
  const n = Math.round(seconds / DT)
  let settledAt: number | null = null
  const t0 = performance.now()
  for (let i = 0; i < n; i++) {
    control(sim)
    sim.world.step()
    if (i % 24 === 23) {
      const m = maxMotion(sim)
      settledAt = m.v < 2e-3 && m.w < 2e-2 ? (settledAt ?? (i + 1) * DT) : null
    }
  }
  return { ms: performance.now() - t0, steps: n, settledAt }
}

/** 刚体朝向 → 21 关节表（躯干三段按 applyRigPose 的分摊份额反算）。 */
export function tableFromBodies(sim: Sim): JointRotations {
  const q = (name: string): THREE.Quaternion => toQ(sim.bodies.find((b) => b.node.name === name)!.body.rotation())
  const rel = (child: string, parent: string): THREE.Quaternion => q(parent).clone().invert().multiply(q(child))
  const pow = (r: THREE.Quaternion, k: number): THREE.Quaternion => new THREE.Quaternion().slerpQuaternions(ID, r, k)
  const euler = (r: THREE.Quaternion): { x: number; y: number; z: number } => {
    const e = new THREE.Euler().setFromQuaternion(r, 'XYZ')
    return { x: e.x, y: e.y, z: e.z * fx.zSign }
  }
  const zero = { x: 0, y: 0, z: 0 }
  const t: JointRotations = {
    pelvis: euler(q('pelvis')),
    spine: euler(pow(rel('abdomen', 'pelvis'), 2)),
    chest: euler(pow(rel('chest', 'abdomen'), 2)),
    neck: euler(pow(rel('head', 'chest'), 1 / 0.4)),
    head: zero,
  }
  for (const s of ['L', 'R'] as const) {
    t[`clavicle${s}`] = zero
    t[`shoulder${s}`] = euler(rel(`upperArm${s}`, 'chest'))
    t[`elbow${s}`] = euler(rel(`foreArm${s}`, `upperArm${s}`))
    t[`wrist${s}`] = euler(rel(`hand${s}`, `foreArm${s}`))
    t[`hip${s}`] = euler(rel(`thigh${s}`, 'pelvis'))
    t[`knee${s}`] = euler(rel(`shin${s}`, `thigh${s}`))
    t[`ankle${s}`] = euler(rel(`foot${s}`, `shin${s}`))
    t[`toes${s}`] = zero
  }
  return t
}

interface Reading {
  fell: boolean
  drift: number
  drop: number
  v: number
  w: number
  colliderGroundPen: number
  meshGroundPen: number
  armPen: number
  legPen: number
  violations: number
  margin: number
}

export function measure(sim: Sim, ref: RefPose): Reading {
  const pel = sim.bodies[0]!.body.translation()
  const refPel = ref.p.get('pelvis')!
  const drift = Math.hypot(pel.x - refPel.x, pel.z - refPel.z)
  const drop = refPel.y - pel.y
  const com = new THREE.Vector3()
  let m = 0
  for (const b of sim.bodies) {
    com.addScaledVector(toV(b.body.worldCom()), b.mass)
    m += b.mass
  }
  com.divideScalar(m)
  // 支撑多边形：贴地的凸包顶点（+ 椅面四角）
  const support: THREE.Vector3[] = []
  let low = Infinity
  for (const b of sim.bodies) {
    const t = b.body.translation()
    const r = toQ(b.body.rotation())
    if (b.hull !== null) {
      for (let k = 0; k < b.hull.length; k += 3) {
        const v = new THREE.Vector3(b.hull[k]!, b.hull[k + 1]!, b.hull[k + 2]!).applyQuaternion(r)
        v.x += t.x; v.y += t.y; v.z += t.z
        low = Math.min(low, v.y)
        if (v.y < metrics.groundY + 0.03) support.push(v)
      }
    } else {
      for (const e of [b.capA, b.capB]) {
        const v = e.clone().applyQuaternion(r)
        low = Math.min(low, v.y + t.y - b.capR)
      }
    }
  }
  for (const c of sim.chair) {
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      support.push(new THREE.Vector3(c.center.x + sx * c.halfExtents.x, c.center.y + c.halfExtents.y, c.center.z + sz * c.halfExtents.z))
    }
  }
  const margin = support.length >= 3 ? pointInHullXZ(com, convexHullXZ(support)) : NaN
  const motion = maxMotion(sim)
  // 网格级：把刚体朝向摆回骨架，量入地与自穿深
  const table = tableFromBodies(sim)
  const hips = fx.byName.get(BONE.hips)!
  hips.position.set(pel.x, pel.y, pel.z)
  const posed = skinPositions(fx, table)
  let meshLow = Infinity
  for (let i = 0; i < fx.bodyVertexCount; i++) meshLow = Math.min(meshLow, posed[i * 3 + 1]!)
  const rep = auditPose(fx, table)
  return {
    fell: drop > 0.12 || drift > 0.25,
    drift, drop,
    v: motion.v, w: motion.w,
    colliderGroundPen: Math.max(0, metrics.groundY - low),
    meshGroundPen: Math.max(0, metrics.groundY - meshLow),
    armPen: rep.penetration?.arm.maxPen ?? NaN,
    legPen: rep.penetration?.legPen ?? NaN,
    violations: rep.violations.filter((x) => x.severity === 'violation').length,
    margin,
  }
}

export const mm = (v: number): string => (Number.isFinite(v) ? (v * 1000).toFixed(1) : 'n/a')
export const row = (label: string, refSettled: boolean, r: ReturnType<typeof run>, m: Reading): string =>
  `${label.padEnd(18)} 参考落定 ${refSettled ? '是' : '否'} | 倒 ${m.fell ? '是' : '否'}（根漂 ${(m.drift * 100).toFixed(1)}cm 降 ${(m.drop * 100).toFixed(1)}cm）`
  + ` | 末速 ${(m.v * 1000).toFixed(1)}mm/s ${(m.w * 57.3).toFixed(2)}°/s | 落定 ${r.settledAt === null ? '未' : r.settledAt.toFixed(2) + 's'}`
  + ` | 入地 碰撞体 ${mm(m.colliderGroundPen)} 网格 ${mm(m.meshGroundPen)} | 自穿 手臂 ${mm(m.armPen)} 下肢 ${mm(m.legPen)}`
  + ` | 违规 ${m.violations} | 裕度 ${(m.margin * 100).toFixed(1)}cm | ${(r.ms / r.steps).toFixed(3)}ms/步`

