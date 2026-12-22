// issue 011 M4：意图软约束、力矩上限与舒适度场门禁。
//
// 三样东西：
//   · 意图柔度：JointDrive.compliance 与 kp 串成串联柔度，被接触顶住时按柔度让位（输出力矩变小）；
//   · 力矩上限：JointDrive.maxTorque，超限的驱动主动器饱和（撤行，改施加恒定上限冲量）；
//   · 舒适度场（009 的舒适度进求解）：限位利用率超过 start 后给一个朝限位内侧的临界阻尼恢复行。
import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { Engine, buildEngineModel, readJoint, type JointDrive } from '../src/client/mannequin/engine/index.ts'
import { computeBodyMass } from '../src/client/mannequin/mass.ts'
import { loadRigFixture } from './helpers/rig-fixture.ts'
import { hostDominant } from './helpers/solver-host.ts'

const fx = loadRigFixture()
const model = (() => {
  const positions = new Float32Array(fx.position.count * 3)
  for (let i = 0; i < fx.position.count; i++) {
    positions[i * 3] = fx.position.getX(i)
    positions[i * 3 + 1] = fx.position.getY(i)
    positions[i * 3 + 2] = fx.position.getZ(i)
  }
  const mass = computeBodyMass({
    positions,
    index: fx.index,
    bodyVertexCount: fx.bodyVertexCount,
    dominantBone: (i) => hostDominant(fx, i),
    bonePos: (n) => fx.bindWorld.get(n)!,
    muscle: 0.5,
    weight: 0.5,
    heightM: 1.7,
  })
  return buildEngineModel({ segments: mass.segments, bonePos: (n) => fx.bindWorld.get(n)! })
})()

const DEG = Math.PI / 180
const DT = 1 / 60
const SUB = 16
const ARM = ['upperArmL', 'foreArmL', 'handL']

function meanInertia(i: number): number {
  const p = model.bodies[i]!.principal
  return (p.x + p.y + p.z) / 3
}

/** 关节的临界阻尼系数：kd = 2√(kp·I_red)，I_red 由父子体段的平均惯量约化而来。 */
function critical(kp: number, joint: number): number {
  const j = model.joints[joint]!
  const ir = 1 / (1 / meanInertia(j.child) + 1 / meanInertia(j.parent))
  return 2 * Math.sqrt(kp * ir)
}

/** 只有左臂三个体段自由，其余钉在绑定位置；这一组不测自碰撞。 */
function armEngine(): Engine {
  const e = new Engine(model)
  for (const b of e.bodies) b.pinned = !ARM.includes(b.spec.name)
  e.selfCollision = false
  return e
}

const jIndex = (name: string): number => model.joints.findIndex((j) => j.name === name)

/** 把左臂摆成水平（肩把上臂转到世界 +x），肘、腕伸直。 */
function straightArmDrives(maxTorque?: number): (JointDrive | null)[] {
  const sh = model.joints[jIndex('shoulderL')]!
  const el = model.joints[jIndex('elbowL')]!
  const wr = model.joints[jIndex('wristL')]!
  const targets: Record<string, THREE.Quaternion> = {
    shoulderL: new THREE.Quaternion().setFromUnitVectors(sh.childAxis.clone(), new THREE.Vector3(1, 0, 0)),
    elbowL: new THREE.Quaternion().setFromUnitVectors(el.childAxis.clone(), el.parentDir.clone()),
    wristL: new THREE.Quaternion().setFromUnitVectors(wr.childAxis.clone(), wr.parentDir.clone()),
  }
  const kp: Record<string, number> = { shoulderL: 2000, elbowL: 2400, wristL: 800 }
  const drives: (JointDrive | null)[] = model.joints.map(() => null)
  for (const name of ['shoulderL', 'elbowL', 'wristL']) {
    const j = jIndex(name)
    drives[j] = {
      target: targets[name]!,
      kp: kp[name]!,
      kd: critical(kp[name]!, j),
      maxTorque: name === 'shoulderL' ? maxTorque : undefined,
    }
  }
  return drives
}

/** 肘绕 childAxis 的垂直轴摆 deg 度的目标四元数（纯 swing）。 */
function swingTarget(deg: number): THREE.Quaternion {
  const el = model.joints[jIndex('elbowL')]!
  const axis = new THREE.Vector3().crossVectors(el.childAxis.clone(), new THREE.Vector3(0, 1, 0)).normalize()
  return new THREE.Quaternion().setFromAxisAngle(axis, deg * DEG)
}

/** 前臂加手自由、上臂钉住；肘驱动给 target，腕驱动给单位四元数（手跟着前臂走）。 */
function elbowRig(target: THREE.Quaternion, compliance = 0): Engine {
  const e = new Engine(model)
  for (const b of e.bodies) b.pinned = !['foreArmL', 'handL'].includes(b.spec.name)
  e.selfCollision = false
  e.gravity.set(0, 0, 0)
  const drives: (JointDrive | null)[] = model.joints.map(() => null)
  const jEl = jIndex('elbowL')
  const jWr = jIndex('wristL')
  drives[jEl] = { target, kp: 640, kd: critical(640, jEl), compliance }
  drives[jWr] = { target: new THREE.Quaternion(), kp: 800, kd: critical(800, jWr) }
  e.setDrive(drives, null)
  return e
}

function handCenter(e: Engine): THREE.Vector3 {
  const hb = e.body('handL')
  return hb.spec.spheres[0]!.center.clone().applyQuaternion(hb.d).add(hb.x)
}

describe('011 M4 · 意图柔度', () => {
  it('意图与接触冲突时按 compliance 让位：接触照样不穿，输出力矩随柔度变小', () => {
    // 先在没有障碍的情况下量出 130° 时手球的位置，把盒子的面摆在那里（手球往前滑 1cm 就撞上）。
    const freeRig = elbowRig(swingTarget(130))
    for (let f = 0; f < 120; f++) freeRig.step(DT, SUB)
    const blocked = handCenter(freeRig)
    const rad = model.bodies.find((b) => b.name === 'handL')!.spheres[0]!.radius
    const boxCenter = new THREE.Vector3(blocked.x, blocked.y, blocked.z - rad - 0.06)
    const faceZ = boxCenter.z + 0.06

    const press = (compliance: number): { swing: number; load: number; handZ: number; maxPen: number } => {
      const e = elbowRig(swingTarget(140), compliance)
      e.colliders.push({ kind: 'box', center: boxCenter.clone(), half: new THREE.Vector3(0.08, 0.08, 0.06), yaw: 0 })
      let maxPen = 0
      for (let f = 0; f < 180; f++) {
        e.step(DT, SUB)
        maxPen = Math.max(maxPen, e.stats.maxPenetration)
      }
      const r = readJoint(e.joint('elbowL'))
      expect(e.stats.failures).toBe(0)
      return { swing: r.swing / DEG, load: e.driveLoads().elbowL ?? 0, handZ: handCenter(e).z, maxPen }
    }

    // 无接触时 0.01 的柔度不影响稳态精度：照样到 140°。
    const free = elbowRig(swingTarget(140), 0.01)
    for (let f = 0; f < 180; f++) free.step(DT, SUB)
    expect(Math.abs(readJoint(free.joint('elbowL')).swing / DEG - 140)).toBeLessThan(0.5)

    const stiff = press(0)
    const soft = press(0.01)
    // 两种都停在盒子外面（球心 z 不低于盒面 + 半径 1mm），被挡在目标角之前
    expect(stiff.handZ).toBeGreaterThan(faceZ + rad - 1e-3)
    expect(soft.handZ).toBeGreaterThan(faceZ + rad - 1e-3)
    expect(stiff.swing).toBeGreaterThan(130)
    expect(stiff.swing).toBeLessThan(138)
    expect(soft.swing).toBeGreaterThan(130)
    expect(soft.swing).toBeLessThan(138)
    // 刚性意图顶着接触输出 70 N·m 以上；柔度 0.01 (等效刚度 640/(1+6.4) ≈ 86 N·m/rad) 只剩不到三成
    expect(stiff.load).toBeGreaterThan(50)
    expect(soft.load).toBeLessThan(stiff.load * 0.3)
    expect(soft.load).toBeGreaterThan(0)
  })
})

describe('011 M4 · 力矩上限', () => {
  it('把上限压到标准值的 5%~7% 时，撑不住的手臂塌下来；标准上限撑得住', () => {
    const run = (maxTorque: number): { yEnd: number; maxLoad: number; fail: number } => {
      const e = armEngine()
      e.setDrive(straightArmDrives(maxTorque), null)
      let maxLoad = 0
      for (let f = 0; f < 120; f++) {
        e.step(DT, SUB)
        maxLoad = Math.max(maxLoad, e.driveLoads().shoulderL ?? 0)
      }
      return { yEnd: e.body('handL').x.y, maxLoad, fail: e.stats.failures }
    }
    const standard = 70
    const hold = run(standard)
    expect(hold.fail).toBe(0)
    expect(hold.yEnd).toBeGreaterThan(1.3) // 水平伸出去时手球在 1.37m 附近
    expect(hold.maxLoad).toBeLessThanOrEqual(standard * 1.001)
    for (const ratio of [0.05, 0.07]) {
      const limit = standard * ratio
      const r = run(limit)
      expect(r.fail).toBe(0)
      // 重力对肩的力矩约 5 N·m：3.5 N·m（5%）几乎撑不住，手掉到 1.0m 附近；
      // 4.9 N·m（7%）接近静力平衡，下垂幅度小，手停在 1.17m 附近（仍明显低于 1.37m 的水平保持）
      expect(r.yEnd).toBeLessThan(ratio < 0.06 ? 1.1 : 1.2)
      // 输出力矩确实被压在限制上（主动器饱和过，且没有超限）
      expect(r.maxLoad).toBeLessThanOrEqual(limit * 1.001)
      expect(r.maxLoad).toBeGreaterThan(limit * 0.99)
    }
  })
})

describe('011 M4 · 舒适度场', () => {
  it('超过起步利用率才起恢复力矩：摆动与扭转都被拉回舒适区，未超过时不动', () => {
    const settle = (target: THREE.Quaternion, comfort: { start: number; kp: number } | null): { swing: number; twist: number; load: number } => {
      const e = elbowRig(target)
      e.comfort = comfort
      for (let f = 0; f < 180; f++) e.step(DT, SUB)
      expect(e.stats.failures).toBe(0)
      const r = readJoint(e.joint('elbowL'))
      return { swing: r.swing / DEG, twist: r.twist / DEG, load: e.driveLoads().elbowL ?? 0 }
    }
    const field = { start: 0.85, kp: 300 }
    // 摆动：目标 140°（肘限位 150°，起步 127.5°）
    const swingOff = settle(swingTarget(140), null)
    const swingOn = settle(swingTarget(140), field)
    expect(swingOff.swing).toBeGreaterThan(139.5)
    expect(swingOn.swing).toBeLessThan(swingOff.swing - 2)
    expect(swingOn.swing).toBeGreaterThan(127.5)
    // 平衡点：640·(140 − θ) = 300·(θ − 127.5) → θ ≈ 136°
    expect(swingOn.swing).toBeGreaterThan(133)
    expect(swingOn.swing).toBeLessThan(138)
    expect(swingOn.load).toBeGreaterThan(30)
    expect(swingOn.load).toBeLessThan(60)
    // 未超过起步利用率（100° / 150° = 0.667）时舒适度场不参与：开与关结果一致
    const restOff = settle(swingTarget(100), null)
    const restOn = settle(swingTarget(100), field)
    expect(restOn.swing).toBeCloseTo(restOff.swing, 2)
    expect(restOn.load).toBeLessThan(1e-4)
    // 扭转：目标 85°（肘 twist 限位 ±90°，起步 76.5°）
    const el = model.joints[jIndex('elbowL')]!
    const twistTarget = new THREE.Quaternion().setFromAxisAngle(el.childAxis.clone().normalize(), 85 * DEG)
    const twistOff = settle(twistTarget, null)
    const twistOn = settle(twistTarget, field)
    expect(twistOff.twist).toBeGreaterThan(84.5)
    expect(twistOn.twist).toBeLessThan(twistOff.twist - 1.5)
    expect(twistOn.twist).toBeGreaterThan(76.5)
  })
})

describe('011 M4 · 确定性', () => {
  it('同初态两次带柔度与力矩上限的求解逐位一致', () => {
    const run = (): number[] => {
      const e = armEngine()
      const drives = straightArmDrives(3.5)
      e.setDrive(
        drives.map((d) => (d === null ? null : { ...d, compliance: d === drives[jIndex('shoulderL')] ? 0.002 : 0 })),
        null,
      )
      for (let f = 0; f < 60; f++) e.step(DT, SUB)
      return e.snapshot()
    }
    expect(run()).toEqual(run())
  })
})
